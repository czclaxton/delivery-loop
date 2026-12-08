import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {setImmediate as next} from 'node:timers/promises';
import {afterEach,beforeEach,test,vi} from 'vitest';
import {HelperHost} from '../../src/main/helper-host.ts';
import {windowLifecycle} from '../../src/main/window-lifecycle.ts';
import {subscribe} from '../../src/window/state.ts';
import {opened} from '../ledger/fixtures.mjs';
import {traceRoots,searchTraces} from '../../scripts/chat-trace-search.mjs';
import {waitForAssignment} from '../../helper/arming.mjs';
import {sweepRetained} from '../../src/main/recovery.mjs';

const {fork,makeJob}=vi.hoisted(()=>({fork:vi.fn(),makeJob:vi.fn()}));
vi.mock('electron',()=>({utilityProcess:{fork}}));
vi.mock('../../src/main/manifest.mjs',()=>({verifyManifest:async()=>{}}));
vi.mock('../../src/main/job',()=>({Job:class {constructor(){return makeJob();}}}));

let root,base,host,port,sent,errors,events,counts,shutdownReply,resourcesDescriptor;
const initialTime=Date.UTC(2026,11,7);
const ioTimer=setTimeout;
const emit=(type,fields={})=>port.emit('message',{v:1,epoch:host.epoch,type,...fields});
const last=type=>sent.findLast(f=>f.type===type);
const drain=()=>host.decide('nonexistent-ticket','reject_once');
const snapshot=()=>JSON.parse(fs.readFileSync(host.requests.file,'utf8'));
const advance=ms=>vi.advanceTimersByTimeAsync(ms);
async function until(check) {
  const start=performance.now();
  while (performance.now()-start<4000) {
    if (check()) return;
    await new Promise(resolve=>ioTimer(resolve,2));
  }
  assert.fail('Missing lifecycle event');
}
function launch(){
  return new HelperHost(base,false,()=>{},m=>errors.push(m),false,()=>0);
}
async function ready(){
  emit('helper.ready',{runtime:'electron-utility',nodeVersion:'fake',versions:{sdk:'0.3.337',claude:'2.1.337',codex:'fake'},
    paths:{claude:'fake',codex:'fake'}});
  await drain();
}
beforeEach(async()=>{
  vi.useFakeTimers({now:initialTime,toFake:['Date','setTimeout','clearTimeout','setInterval','clearInterval']});
  root=fs.mkdtempSync(path.join(os.tmpdir(),'dl-step5-'));
  base=path.join(root,'user-data');
  const temp=path.join(root,'temp'),resources=path.join(root,'resources'),local=path.join(root,'local');
  for (const dir of [temp,local,path.join(resources,'helper/helper')]) fs.mkdirSync(dir,{recursive:true});
  fs.copyFileSync(new URL('../../helper/witness.mjs',import.meta.url),path.join(resources,'helper/helper/witness.mjs'));
  resourcesDescriptor=Object.getOwnPropertyDescriptor(process,'resourcesPath');
  Object.defineProperty(process,'resourcesPath',{configurable:true,value:resources});
  vi.spyOn(os,'tmpdir').mockReturnValue(temp);
  vi.stubEnv('LOCALAPPDATA',local);
  sent=[]; errors=[]; events=[]; counts=[0]; shutdownReply=true;
  makeJob.mockImplementation(()=>{
    events.push('job.new');
    return {assign(pid){return {pid,createdAt:'1000'};},terminate(){events.push('terminate');},
      active(){const count=counts.length>1?counts.shift():counts[0];events.push('active '+count);return count;},
      close(){events.push('close');}};
  });
  fork.mockImplementation(()=>{
    port=new EventEmitter();
    port.pid=321; port.kill=()=>events.push('kill');
    port.postMessage=f=>{
      events.push(f.type); sent.push(f);
      if (f.type==='shutdown' && shutdownReply) emit('shutdown.done',{pendingCount:0});
    };
    queueMicrotask(()=>port.emit('spawn'));
    return port;
  });
  host=launch();await host.start();await ready();
});
afterEach(()=>{
  vi.clearAllTimers();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs();
  if (resourcesDescriptor) Object.defineProperty(process,'resourcesPath',resourcesDescriptor);
  else delete process.resourcesPath;
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
});
function windowActions(){
  const calls=[];
  const actions=windowLifecycle({show:()=>calls.push('show'),hide:()=>calls.push('hide'),isMinimized:()=>false,
    restore:()=>calls.push('restore'),focus:()=>calls.push('focus')},()=>host.busy(),()=>calls.push('quit'));
  return {calls,open:actions.open,close:()=>actions.close({preventDefault:()=>calls.push('prevent')})};
}
async function reload(){
  let state;
  const dispose=subscribe({state:async()=>structuredClone(host.snapshot()),onChanged:()=>()=>{},onTalkDelta:()=>()=>{}},
    s=>state=s,assert.fail);
  await until(()=>state);dispose();return state;
}
async function card(engine){
  return host.requests.open(opened(engine,host.epoch));
}
async function finishQuit(){
  const result=host.quit();
  await until(()=>events.includes('shutdown') || !host.hasJob());
  await drain();await advance(50);
  return result;
}
test('idle close requests quit, six hidden minutes and renderer restarts preserve both pending tickets',async()=>{
  const win=windowActions();win.close();assert.deepEqual(win.calls,['prevent','quit']);
  const tickets=[await card('claude'),await card('codex')];
  const before=sent.slice();
  win.close();await advance(360000);win.open();
  assert.deepEqual(win.calls.slice(2),['prevent','hide','show','focus']);
  for (let i=0;i<2;i++) assert.deepEqual((await reload()).pending.map(r=>r.ticket),tickets);
  assert.deepEqual(sent,before);
});
test('close after a flushed Allow while waiting for applied hides with one decision on the wire',async()=>{
  const ticket=await card('codex');
  assert.equal(await host.decide(ticket,'allow_once'),'accepted');
  const win=windowActions();win.close();
  assert.deepEqual(win.calls,['prevent','hide']);
  assert.deepEqual(sent.map(f=>f.optionId ?? f.type),['armed','allow_once']);
  assert.deepEqual((await host.requests.journal.readAll()).map(e=>e.type),['opened','decided']);
});
for (const flushFailure of [false,true]) test('full quit order with cancellation flush '+(flushFailure?'failing':'succeeding'),async()=>{
  const cancel=await card('claude'), decided=await card('codex');
  assert.equal(await host.decide(decided,'allow_once'),'accepted');
  const first=last('decision');
  shutdownReply=false;counts=[2,1,0];events.length=0;
  const journal=host.requests.journal,flush=journal.flush.bind(journal);
  vi.spyOn(journal,'flush').mockImplementation(async e=>{
    if (e.type==='cancelled') {
      assert.equal(snapshot().quitting,true);
      assert.equal(e.ticket,cancel);
      if (flushFailure) {events.push('failed cancelled:quit');throw Object.assign(Error(),{code:'write-error'});}
    }
    await flush(e);events.push(e.type+(e.reason?':'+e.reason:''));
  });
  const result=host.quit();
  assert.equal(host.run('codex'),'unavailable');
  assert.equal(await host.decide(cancel,'allow_once'),'stopping');
  await until(()=>last('request.cancel'));
  assert.equal(last('request.cancel').key.engine,'claude');
  await advance(9999);assert.equal(sent.filter(f=>f.type==='decision').length,1);
  await advance(1);await drain();assert.deepEqual(last('decision'),first);
  await advance(9999);assert.equal(last('shutdown'),undefined);
  await advance(1);await drain();await until(()=>last('session.stop'));
  // A polling sleeper may already be waiting when the ledger tick completes.
  if (!last('shutdown')) await advance(50);
  await until(()=>last('shutdown'));
  await advance(4999);assert.ok(!events.includes('terminate'));
  await advance(1);await advance(100);
  assert.equal(await result,true);
  assert.deepEqual(events,[flushFailure?'failed cancelled:quit':'cancelled:quit','request.cancel','decision',
    'unknown','session.stop','shutdown','terminate','active 2','active 1','active 0','close',flushFailure?'clean-quit:unflushed':'clean-quit']);
  assert.deepEqual((await journal.readAll()).map(e=>e.type),['opened','opened','decided',
    ...(flushFailure?[]:['cancelled']),'unknown','clean-quit']);
  if (flushFailure) {
    host=launch();await host.start();
    assert.equal((await host.requests.journal.readAll()).find(e=>e.ticket===cancel && e.type==='cancelled').reason,'unflushed');
    assert.deepEqual(host.snapshot().pending,[]);
  }
});
test('nonzero at five seconds retains the job, persists the count and reports unverified',async()=>{
  counts=[3];
  const result=host.quit();
  await until(()=>last('shutdown'));await drain();await advance(50);
  await until(()=>events.includes('terminate'));await advance(5000);
  assert.equal(await result,false);assert.ok(host.hasJob());
  assert.deepEqual(events.slice(events.indexOf('terminate')),['terminate',...Array(101).fill('active 3')]);
  assert.ok(errors.includes('Quit unverified (3 active processes)'));
  assert.deepEqual((await host.requests.journal.readAll()).map(r=>[r.type,r.activeProcesses]),[['quit-unverified',3]]);
});
for (const zero of [false,true]) test('helper loss during a wait, verified zero '+zero,async()=>{
  const waiting=await card('claude'),clicked=await card('codex'),old=host.epoch,oldPort=port;
  await host.decide(clicked,'allow_once');
  counts=[2,zero?0:2];events.length=0;
  port.emit('exit');await until(()=>events.includes('active 2'));
  assert.equal(host.epoch,old);assert.ok(errors.includes('helper-exited'));
  assert.deepEqual(host.snapshot().pending,[]);
  await advance(zero?50:5000);await drain();
  assert.equal(host.epoch===old,!zero);
  assert.deepEqual(host.snapshot().recent.map(r=>[r.ticket,r.delivery,r.source]),[[clicked,'unknown','you'],[waiting,'none','crash']]);
  if (zero) {
    assert.deepEqual(events,['terminate','active 2','active 0','close','job.new','armed']);
    oldPort.emit('exit');await ready();assert.equal(host.run('claude'),'accepted');
    assert.equal(await host.decide(waiting,'allow_once'),'stale');
  } else {
    assert.ok(!events.includes('job.new'));assert.ok(host.hasJob());
    assert.equal((await host.requests.journal.readAll()).at(-1).type,'quit-unverified');
  }
});
function binding(){const {sessionRef,turnId}=last('turn.start');return {sessionRef,turnId};}
function init(engine,profile='check'){
  const {sessionRef}=binding();
  emit('session.started',{sessionRef,sessionId:sessionRef,engine,profile,mode:engine==='claude'?'default':null,
    policy:engine==='codex'?'on-request':null,sandbox:engine==='codex'?'readOnly':null,reviewer:engine==='codex'?'user':null,
    tools:[],plugins:[],mcpServers:[],readiness:null,...(engine==='codex' && {notify:'off',mcpToolCount:0})});
}
async function control(engine,classification,status,emptyFile=false){
  assert.equal(host.run(engine),'accepted');init(engine);
  if (emptyFile) fs.writeFileSync(path.join(last('session.start').caseDir,'witness.txt'),'',{flag:'wx'});
  const turn=binding();
  if (engine==='claude' && classification==='control')
    emit('unasked',{...turn,itemId:'control',class:classification,status:'auto-declined'});
  emit('unasked',{...turn,itemId:'control',class:classification,status});
  emit('turn.ended',{...turn,status:'completed'});
  emit('session.ended',{sessionRef:turn.sessionRef,reason:'stopped'});await drain();
}
test('unrecognised completed Codex control journals drift and starts the fixture, Claude requires asked and denied',async()=>{
  for (const engine of ['codex','claude']) {
    await control(engine,'other','completed',true);
    assert.equal(sent.filter(f=>f.type==='turn.start' && f.purpose==='fixture').length,1);
    const recorded=(await host.requests.journal.readAll()).filter(e=>e.type==='unasked' && e.engine===engine);
    assert.deepEqual(recorded.map(e=>[e.commandClass,e.status]),[['other','completed']]);
  }
  assert.deepEqual(sent.filter(f=>f.type==='session.start').map(f=>f.engine),['codex','codex','claude']);
});
test('engine loss cancels just its session and the other engine still accepts the click',async()=>{
  const owners={};
  for (const engine of ['claude','codex']) {
    await control(engine,'control',engine==='claude'?'declined':'completed');
    init(engine);
    const turn=binding();owners[engine]=turn.sessionRef;
    const request=opened(engine,host.epoch);request.key.sessionId=turn.sessionRef;
    emit(request.type,{...request,...turn});await drain();
  }
  const [a,b]=host.snapshot().pending;
  emit('session.ended',{sessionRef:owners.claude,reason:'crash'});await drain();
  assert.deepEqual(host.snapshot().pending.map(r=>r.ticket),[b.ticket]);
  assert.equal(await host.decide(a.ticket,'allow_once'),'stale');
  assert.equal(await host.decide(b.ticket,'allow_once'),'accepted');
  assert.equal(last('request.cancel').key.sessionId,owners.claude);
  assert.equal(last('decision').key.sessionId,owners.codex);
});
test('an answered and ended turn keeps its session for the retry, and shutdown.done waits for the remaining cancel reply',async()=>{
  await control('codex','other','completed');init('codex');
  const turn=binding(),req=opened('codex',host.epoch);
  req.key.sessionId=turn.sessionRef;
  emit(req.type,{...req,...turn});await drain();
  await host.decide(host.snapshot().pending[0].ticket,'allow_once');
  const first=last('decision');
  emit('request.closed',{key:req.key,reason:'answered'});
  emit('turn.ended',{...turn,status:'completed'});await drain();
  assert.ok(!sent.some(f=>f.type==='session.stop' && f.sessionRef===turn.sessionRef));
  await card('claude');events.length=0;
  const result=host.quit();await until(()=>last('request.cancel'));await drain();
  await advance(10000);await drain();
  assert.deepEqual(last('decision'),first);
  assert.deepEqual(events,['request.cancel','decision']);
  emit('decision.applied',{key:req.key,decisionId:first.decisionId,wrote:false,result:'allow'});
  await drain();await advance(50);await until(()=>last('shutdown'));await drain();
  await advance(4000);
  assert.deepEqual(events,['request.cancel','decision','shutdown']);
  emit('request.closed',{key:last('request.cancel').key,reason:'aborted'});await drain();await advance(50);
  assert.equal(await result,true);
  assert.deepEqual(events,['request.cancel','decision','shutdown','terminate','active 0','close']);
  assert.equal(host.snapshot().recent.find(r=>r.engine==='codex').delivery,'applied');
});
test('helper killed during engine start drops the old session and re-arms only a fresh empty job',async()=>{
  assert.equal(host.run('claude'),'accepted');
  const old=host.epoch;events.length=0;port.emit('exit');await drain();
  assert.deepEqual(events,['terminate','active 0','close','job.new','armed']);
  assert.notEqual(host.epoch,old);
  assert.equal(host.busy(),false);
  assert.equal(sent.filter(f=>f.type==='session.start').length,1);
  const rows=await host.requests.journal.readAll();
  assert.ok(rows.some(r=>r.type==='session.ended' && r.epoch===old && r.sessionRef===last('session.start').sessionRef && r.reason==='helper-crash'));
  assert.ok(rows.some(r=>r.type==='helper-replaced' && r.epoch===host.epoch && r.previousEpoch===old));
});
test('a running talk hides on close, quit and relaunch leave no prompt or reply traces',async()=>{
  const prompt=randomUUID(),reply=randomUUID();
  assert.equal(host.talkSend(prompt),'accepted');init('claude','talk');
  emit('talk.delta',{...binding(),seq:1,text:reply});await drain();
  assert.deepEqual((await reload()).talk.messages.map(m=>m.text),[prompt,reply]);
  const win=windowActions();win.close();assert.deepEqual(win.calls,['prevent','hide']);
  assert.ok(await finishQuit());assert.deepEqual(host.snapshot().talk.messages,[]);
  const raw=path.join(root,'raw'),config=path.join(root,'config');
  fs.mkdirSync(raw);fs.mkdirSync(config);
  const roots=traceRoots(base,{CLAUDE_CONFIG_DIR:config,LOCALAPPDATA:process.env.LOCALAPPDATA,TEMP:os.tmpdir()},[raw]);
  for (const needle of [prompt,reply]) assert.deepEqual(await searchTraces(roots,needle),{matchCount:0,matches:[],unreadable:[]});
  host=launch();await host.start();assert.deepEqual((await reload()).talk.messages,[]);
  // Positive controls in every searched location, including a split UTF-16LE match.
  for (const folder of [path.join(base,'records'),raw,config,roots[2],roots[3]])
    fs.writeFileSync(path.join(folder,'canary'),Buffer.concat([Buffer.alloc(65531),Buffer.from(reply,'utf16le')]));
  const found=await searchTraces(roots,reply);
  assert.equal(found.matchCount,5);assert.equal(found.matches.length,5);assert.deepEqual(found.unreadable,[]);
});
test('parent loss closes the helper and relaunch reconciles the interrupted epoch before sweeping verified handles',async()=>{
  const fakeParent=new EventEmitter(),received=[];
  waitForAssignment(fakeParent,host.epoch,async()=>({receive:f=>received.push(f.type)}),()=>received.push('exit'));
  fakeParent.emit('message',{data:{v:1,epoch:host.epoch,type:'armed'}});await next();
  fakeParent.emit('disconnect');fakeParent.emit('close');
  fakeParent.emit('message',{data:{v:1,epoch:host.epoch,type:'ping',nonce:'late'}});await next();
  assert.deepEqual(received,['exit']);
  const pending=await card('claude'),clicked=await card('codex');
  await host.decide(clicked,'allow_once');host.requests.register('engine',322,'1001',321,'fake');
  const old=snapshot(),killed=[];
  host=new HelperHost(base,false,()=>{},assert.fail,false,()=>0,()=>{},{
    mainIdentity:()=>({pid:21,createdAt:'1003'}),
    sweep:async retained=>{
      assert.deepEqual(retained,old);assert.deepEqual(snapshot(),old);
      assert.deepEqual((await host.requests.journal.readAll()).slice(-3).map(e=>e.type),['cancelled','unknown','recovered']);
      sweepRetained(retained,(pid,inspect)=>inspect({createdAt:pid===322?'1002':'1000',
        parentPid:pid===322?321:process.pid,terminate:()=>killed.push(pid)}));
    }
  });
  await host.start();
  assert.deepEqual(killed,[321]);assert.deepEqual(host.snapshot().pending,[]);
  assert.equal(await host.decide(pending,'allow_once'),'stale');
  assert.deepEqual(host.snapshot().recent.map(r=>[r.ticket,r.delivery]),[[clicked,'unknown'],[pending,'none']]);
});
