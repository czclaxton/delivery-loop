import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {temp} from './replay.mjs';

async function hostFixture(t) {
  const local=temp(t),base=path.join(local,'data'),resources=path.join(local,'resources');
  fs.mkdirSync(path.join(resources,'helper/helper'),{recursive:true});
  fs.copyFileSync(new URL('../../helper/witness.mjs',import.meta.url),path.join(resources,'helper/helper/witness.mjs'));
  const prev=process.env.LOCALAPPDATA,desc=Object.getOwnPropertyDescriptor(process,'resourcesPath');
  process.env.LOCALAPPDATA=local;
  Object.defineProperty(process,'resourcesPath',{configurable:true,value:resources});
  t.after(()=>{
    if(prev===undefined) delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=prev;
    if(desc) Object.defineProperty(process,'resourcesPath',desc);else delete process.resourcesPath;
  });
  const built=await build({entryPoints:[fileURLToPath(new URL('../../src/main/helper-host.ts',import.meta.url))],
    platform:'node',format:'cjs',bundle:true,write:false,packages:'external',plugins:[{name:'fake-launch',setup(b){
      b.onResolve({filter:/^\.\/(job|manifest.mjs)$/},args=>({path:args.path,namespace:'fake'}));
      b.onLoad({filter:/.*/,namespace:'fake'},args=>({contents:args.path==='./job'
        ? "export class Job {assign(pid){return {pid,createdAt:'1'}} terminate(){} active(){return 0} close(){} }"
        : 'export async function verifyManifest() {}'}));
    }}]});
  const localRequire=createRequire(import.meta.url),port=new EventEmitter(),sent=[],errors=[],deltas=[];
  const mod={exports:{}};
  new Function('module','require','__dirname',built.outputFiles[0].text)(mod,name=>{
    if(name==='electron') return {utilityProcess:{fork(){queueMicrotask(()=>port.emit('spawn'));return port;}}};
    if(name==='node:os') return {...localRequire(name),tmpdir:()=>local};
    return localRequire(name);
  },resources);
  const host=new mod.exports.HelperHost(base,false,()=>{},m=>errors.push(m),false,()=>0,f=>deltas.push(f));
  const emit=(type,fields={})=>port.emit('message',{v:1,type,epoch:host.epoch,...fields});
  port.pid=101;
  port.kill=()=>{};
  port.postMessage=f=>{sent.push(f);if(f.type==='shutdown') emit('shutdown.done',{pendingCount:0});};
  const drain=()=>host.decide('irrelevant','reject_once');
  await host.start();
  emit('helper.ready',{runtime:'electron-utility',nodeVersion:'fake',versions:{sdk:'0.3.337',claude:'2.1.337',codex:'1'},
    paths:{claude:'fake',codex:'fake'}});
  await drain();
  const init=(s,sessionId)=>emit('session.started',{sessionRef:s.sessionRef,profile:s.profile,sessionId,
    engine:s.engine,mode:s.engine==='claude'?'default':null,tools:s.profile==='talk'?[]:['Bash'],mcpServers:[],plugins:['plugin'],
    policy:s.engine==='codex'?'on-request':null,sandbox:s.engine==='codex'?'readOnly':null,reviewer:s.engine==='codex'?'user':null,
    readiness:null,...(s.engine==='codex' && {notify:'off',mcpToolCount:0})});
  const last=type=>sent.findLast(f=>f.type===type);
  return {host,emit,init,drain,last,sent,errors,base,deltas};
}
test('main serializes talk turns, projects incremental text, stops talk alone, and keeps text out of records',async t=>{
  const {host,emit,init,drain,last,sent,errors,base,deltas}=await hostFixture(t);
  try {
    assert.equal(host.run('codex'),'accepted');
    assert.equal(host.talkSend('private synthetic question'),'accepted');
    assert.equal(host.talkSend('second'),'busy');
    const s=last('session.start'),turn=last('turn.start');
    const binding={sessionRef:s.sessionRef,turnId:turn.turnId};
    init(s,'assistant');
    for (const [seq,text] of [[1,'private '],[1,'duplicate'],[2,'synthetic answer']]) emit('talk.delta',{...binding,seq,text});
    emit('request.opened',{...binding,key:{epoch:host.epoch,engine:'claude',sessionId:'assistant',requestId:'fake'},
      itemId:'tool',kind:'Bash',command:'untrusted',cwd:s.caseDir,options:['reject_once'],seq:1});
    await drain();
    assert.deepEqual(host.snapshot().pending,[]);
    assert.deepEqual(host.snapshot().talk,{messages:[
      {role:'user',text:'private synthetic question',turnId:turn.turnId},
      {role:'assistant',text:'private synthetic answer',turnId:turn.turnId}],activeTurnId:turn.turnId,lastSeq:2});
    assert.deepEqual(deltas.map(f=>f.seq),[1,2]);
    assert.equal(host.snapshot().engines.find(e=>e.name==='claude').pluginCount,1);
    emit('turn.ended',{...binding,status:'completed'});
    await drain();assert.equal(host.snapshot().talk.activeTurnId,null);
    assert.equal(host.talkSend('another turn'),'accepted');
    assert.equal(last('turn.start').sessionRef,s.sessionRef);
    assert.equal(host.talkStop(),'accepted');assert.equal(host.talkSend('late'),'busy');
    assert.deepEqual(sent.filter(f=>f.type==='session.stop').map(f=>f.sessionRef),[s.sessionRef]);
    emit('session.ended',{sessionRef:s.sessionRef,reason:'stopped'});
    await drain();
    assert.equal(host.busy(),true);
    assert.equal(host.snapshot().talk.messages.length,3);
    assert.deepEqual(errors,[]);
    const records=await host.requests.journal.readAll();
    assert.equal(records.find(r=>r.type==='session.started' && r.profile==='talk').pluginCount,1);
  } finally { await host.quit(); }
  assert.deepEqual(host.snapshot().talk,{messages:[],activeTurnId:null,lastSeq:0});
  for (const file of fs.readdirSync(base,{recursive:true})) {
    const full=path.join(base,file);
    if (fs.statSync(full).isFile()) assert.doesNotMatch(fs.readFileSync(full,'utf8'),/private synthetic|another turn|synthetic answer/);
  }
});
test('main starts C0 separately, retries drift once with a fresh ID and sends a delivered Deny follow-up to its owner',async t=>{
  const {host,emit,init,drain,last,sent}=await hostFixture(t);
  const binding=()=>{const {sessionRef,turnId}=last('turn.start');return {sessionRef,turnId};};
  const end=()=>emit('turn.ended',{...binding(),status:'completed'});
  try {
    assert.equal(host.run('codex'),'accepted');
    const control=last('session.start');
    init(control,'c0');
    const firstControl=binding();
    end(); await drain();
    const engine=host.snapshot().engines.find(e=>e.name==='codex');
    assert.equal(engine.mcpToolCount,0);assert.equal(engine.notify,'off');
    const started=(await host.requests.journal.readAll()).find(r=>r.type==='session.started' && r.engine==='codex');
    assert.equal(started.mcpToolCount,0);assert.equal(started.notify,'off');
    assert.equal(last('turn.start').purpose,'control');
    assert.equal(binding().sessionRef,firstControl.sessionRef);
    assert.notEqual(binding().turnId,firstControl.turnId);
    emit('unasked',{...binding(),itemId:'echo',class:'control',status:'completed'});
    end(); await drain();
    emit('session.ended',{sessionRef:control.sessionRef,reason:'stopped'});await drain();
    const fixture=last('session.start'),first=last('turn.start');
    assert.notEqual(control.caseDir,fixture.caseDir);
    init(fixture,'thread');
    emit('unasked',{...binding(),itemId:'off',class:'other',status:'auto-declined'});
    end();await drain();
    assert.equal(last('turn.start').purpose,'fixture');
    assert.notEqual(first.witnessId,last('turn.start').witnessId);
    const owner=binding();
    const key={epoch:host.epoch,engine:'codex',sessionId:'thread',requestId:7};
    emit('request.opened',{...owner,key,itemId:'item',kind:'command',command:'node witness.mjs '+last('turn.start').witnessId,
      cwd:fixture.caseDir,options:['allow_once','reject_once'],seq:1});await drain();
    const [card]=host.snapshot().pending;
    assert.equal(host.run('codex'),'accepted');
    assert.equal(await host.decide(card.ticket,'reject_once'),'accepted');
    emit('decision.applied',{key,decisionId:last('decision').decisionId,result:'deny',wrote:true});
    emit('turn.ended',{...owner,status:'completed'});await drain();
    assert.equal(last('turn.start').purpose,'followup');
    assert.equal(last('turn.start').sessionRef,owner.sessionRef);
    assert.equal(sent.filter(f=>f.sessionRef===owner.sessionRef && f.purpose==='fixture').length,2);
  } finally { await host.quit(); }
});

