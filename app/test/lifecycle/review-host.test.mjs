import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {afterEach,beforeEach,test,vi} from 'vitest';
import {HelperHost} from '../../src/main/helper-host.ts';
import {sweepRetained} from '../../src/main/recovery.mjs';
import {opened} from '../ledger/fixtures.mjs';

const {fork,fixture}=vi.hoisted(()=>({fork:vi.fn(),fixture:{root:''}}));
vi.mock('electron',()=>({utilityProcess:{fork}}));
vi.mock('../../src/main/manifest.mjs',()=>({verifyManifest:async()=>{}}));
vi.mock('../../src/main/job',()=>({Job:class {
  assign(pid){return {pid,createdAt:'1000'};}
  terminate(){} active(){return 0;} close(){}
}}));
// Only the fake transport uses these directories. All filesystem writes and the
// real journal stay inside the private fixture, including in workspace-only runs.
vi.mock('../../src/shared/check-fixture.mjs',async importOriginal=>({...await importOriginal(),
  safeDir(dir){
    const actual=fs.realpathSync.native(dir);
    const rel=path.relative(fixture.root,actual);
    assert.ok(rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel));
    return actual;
  }
}));
let host,port,errors,sent,base,resourcesDescriptor;
const initialTime=Date.UTC(2026,11,7);
const emit=(type,fields={})=>port.emit('message',{type,v:1,epoch:host.epoch,...fields});
const drain=()=>host.decide('not-a-ticket','reject_once');
const snapshot=()=>JSON.parse(fs.readFileSync(host.requests.file,'utf8'));
const binding=()=>sent.findLast(f=>f.type==='turn.start');
async function ready(){
  emit('helper.ready',{runtime:'electron-utility',nodeVersion:'fake',versions:{sdk:'0.3.337',claude:'2.1.337',codex:'fake'},
    paths:{claude:'fake',codex:'fake'}});
  await drain();
}
beforeEach(async()=>{
  vi.useFakeTimers({now:initialTime,toFake:['Date','setInterval','clearInterval']});
  fixture.root=fs.mkdtempSync(path.join(os.tmpdir(),'dl-fake-helper-'));
  vi.spyOn(os,'tmpdir').mockReturnValue(fixture.root);
  base=path.join(fixture.root,'data');errors=[];sent=[];
  resourcesDescriptor=Object.getOwnPropertyDescriptor(process,'resourcesPath');
  Object.defineProperty(process,'resourcesPath',{configurable:true,value:fixture.root});
  fs.mkdirSync(path.join(fixture.root,'helper/helper'),{recursive:true});
  fs.copyFileSync(new URL('../../helper/witness.mjs',import.meta.url),path.join(fixture.root,'helper/helper/witness.mjs'));
  fork.mockImplementation(()=>{
    port=new EventEmitter();port.pid=321;port.kill=()=>{};port.postMessage=f=>sent.push(f);
    queueMicrotask(()=>port.emit('spawn'));
    return port;
  });
  host=new HelperHost(base,false,()=>{},m=>errors.push(m),false,()=>0);
  await host.start();await ready();
});
afterEach(()=>{
  vi.clearAllTimers();vi.useRealTimers();vi.restoreAllMocks();
  if (resourcesDescriptor) Object.defineProperty(process,'resourcesPath',resourcesDescriptor);
  else delete process.resourcesPath;
  fs.rmSync(fixture.root,{recursive:true,force:true});
});

for (const scenario of ['denied','corrupt','invalid-root']) test('recovery reaches ready after '+scenario,async()=>{
  const ticket=await host.requests.open(opened('codex',host.epoch)), prior=snapshot(), killed=[];
  const helper=prior.processes[0];
  prior.processes.unshift({...helper,role:'main',pid:process.pid,createdAt:'999'});
  prior.processes.push({...helper,role:'engine',pid:322,parentPid:321,createdAt:'1001'},
    {...helper,role:'engine',pid:323,parentPid:321,createdAt:'1002'});
  if (scenario==='invalid-root') prior.processes.at(1).parentPid=123;
  fs.writeFileSync(host.requests.file,scenario==='corrupt'?'{':JSON.stringify(prior));
  host=new HelperHost(base,false,()=>{},m=>errors.push(m),false,()=>0,()=>{},{
    mainIdentity:()=>({pid:process.pid,createdAt:'2000'}),
    sweep:async retained=>sweepRetained(retained,(pid,inspect)=>{
      if (pid===321) throw Object.assign(Error('private path'),{errno:5});
      inspect({createdAt:pid===322?'1001':'9999',parentPid:321,terminate:()=>killed.push(pid)});
    })
  });
  await host.start();await ready();
  assert.equal(host.helper.status,'ready');assert.equal(snapshot().epoch,host.epoch);
  assert.deepEqual(killed,scenario==='denied'?[322]:[]);
  const rows=await host.requests.journal.readAll();
  assert.ok(rows.some(r=>r.reason==='unverifiable'));assert.ok(rows.some(r=>r.ticket===ticket && r.reason==='unclean-exit'));
  assert.ok(!JSON.stringify(rows).includes('private path'));
});
test('a second Run is busy only while the first control check runs; fixture checks may run concurrently',async()=>{
  assert.equal(host.run('codex'),'accepted');
  assert.equal(host.run('codex'),'busy');
  const {turnId,sessionRef}=binding();
  emit('session.started',{sessionRef,sessionId:sessionRef,engine:'codex',profile:'check',mode:null,policy:'on-request',
    sandbox:'readOnly',reviewer:'user',tools:null,plugins:null,mcpServers:null,readiness:null,notify:'off',mcpToolCount:0});
  emit('unasked',{turnId,sessionRef,itemId:'item',class:'control',status:'completed'});
  emit('turn.ended',{turnId,sessionRef,status:'completed'});
  emit('session.ended',{sessionRef,reason:'stopped'});await drain();
  assert.equal(binding().purpose,'fixture');
  assert.equal(host.run('codex'),'accepted');
  assert.equal(binding().purpose,'fixture');
});
for (const elapsed of [59999,60000]) test('restart budget at '+elapsed+' ms',async()=>{
  const first=host.epoch;
  for (let n=0;n<3;n++) {
    const old=host.epoch;port.emit('exit',1);await drain();assert.notEqual(host.epoch,old);await ready();
  }
  const journal=await host.requests.journal.readAll();
  assert.ok(journal.some(r=>r.type==='helper-crash' && r.epoch===first));
  assert.ok(journal.some(r=>r.type==='helper-replaced' && r.epoch===host.epoch));
  assert.equal(errors.at(-1),'');
  vi.setSystemTime(initialTime+elapsed);
  const old=host.epoch;port.emit('exit',1);await drain();
  if (elapsed===60000) assert.notEqual(old,host.epoch);
  else {assert.equal(old,host.epoch);assert.equal(host.helper.status,'down');assert.equal(host.snapshot().helper.error,'helper-exited');}
});

test('helper death before session init journals the interrupted start, replacement and verified quit',async()=>{
  const old=host.epoch;
  assert.equal(host.run('claude'),'accepted');
  const {sessionRef}=binding();
  port.emit('exit',1);await drain();await ready();
  assert.equal(host.helper.status,'ready');assert.notEqual(host.epoch,old);
  const current=host.epoch;
  port.postMessage=f=>{if(f.type==='shutdown') emit('shutdown.done',{pendingCount:0});};
  assert.equal(await host.quit(),true);
  assert.equal(snapshot().epoch,current);assert.equal(snapshot().quitting,true);
  const rows=await host.requests.journal.readAll();
  assert.ok(rows.some(r=>r.type==='helper-crash' && r.epoch===old));
  assert.ok(rows.some(r=>r.type==='session.ended' && r.sessionRef===sessionRef && r.reason==='helper-crash'));
  assert.ok(rows.some(r=>r.type==='helper-replaced' && r.epoch===current && r.previousEpoch===old));
  assert.ok(rows.some(r=>r.type==='clean-quit' && r.epoch===current));
});
