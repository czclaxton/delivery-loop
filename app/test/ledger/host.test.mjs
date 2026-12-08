import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test,vi} from 'vitest';
import {HelperHost} from '../../src/main/helper-host.ts';
import {opened} from './fixtures.mjs';

const {fork}=vi.hoisted(() => ({fork:vi.fn()}));
vi.mock('electron',() => ({utilityProcess:{fork}}));
vi.mock('../../src/main/manifest.mjs',() => ({verifyManifest:async () => {}}));
vi.mock('../../src/main/job',() => ({Job:class {
  assign(pid) { return {pid,createdAt:'1234'}; }
  terminate() {} active() { return 0; } close() {}
}}));

test('helper ingress and IPC clicks share arrival order at the running host',async () => {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'dl-wire-host-'));
  const descriptor=Object.getOwnPropertyDescriptor(process,'resourcesPath');
  const temp=vi.spyOn(os,'tmpdir').mockReturnValue(base);
  const port=new EventEmitter(), sent=[], errors=[];
  let host;
  try {
    const root=path.join(base,'resources');
    await fs.mkdir(path.join(root,'helper/helper'),{recursive:true});
    await fs.writeFile(path.join(root,'helper/helper/witness.mjs'),'');
    Object.defineProperty(process,'resourcesPath',{configurable:true,value:root});
    port.pid=123;
    port.kill=()=>{};
    const emit=(type,fields={}) => port.emit('message',{v:1,epoch:host.epoch,type,...fields});
    port.postMessage=frame => {
      sent.push(frame);
      if (frame.type==='shutdown') emit('shutdown.done',{pendingCount:0});
    };
    fork.mockImplementation(() => { queueMicrotask(() => port.emit('spawn')); return port; });
    host=new HelperHost(base,false,()=>{},msg=>errors.push(msg),false,()=>0);
    await host.start();
    emit('helper.ready',{runtime:'electron-utility',nodeVersion:'synthetic',versions:{sdk:'0.3.337',claude:null,codex:'v'},
      paths:{claude:null,codex:'synthetic'}});
    // A stale ticket acts as an IPC barrier behind all previously received messages.
    const drain=() => host.decide('unknown','allow_once');
    await drain();
    assert.equal(host.run('codex'),'accepted');
    function turn() {
      const {sessionRef,turnId}=sent.findLast(f => f.type==='turn.start');
      return {sessionRef,turnId};
    }
    const init=() => emit('session.started',{sessionRef:turn().sessionRef,sessionId:turn().sessionRef,
      engine:'codex',profile:'check',mode:null,policy:'on-request',sandbox:'readOnly',reviewer:'user',
      readiness:null,tools:null,plugins:null,mcpServers:null,notify:'off',mcpToolCount:0});
    init();
    emit('unasked',{...turn(),itemId:'i',class:'control',status:'completed'});
    emit('turn.ended',{...turn(),status:'completed'});
    emit('session.ended',{sessionRef:turn().sessionRef,reason:'stopped'});
    await drain();
    assert.equal(sent.at(-1).purpose,'fixture');
    init();
    const req=opened('codex',host.epoch);
    Object.assign(req,turn());
    req.key.sessionId=req.sessionRef;
    emit(req.type,req);
    await drain();
    const [{ticket}]=host.snapshot().pending;
    const before=host.snapshot(), count=sent.length;
    emit('request.closed',{key:req.key,reason:'resolved',extra:true});
    emit('request.closed',{key:req.key,reason:'resolved',epoch:'old'});
    emit('request.cancel',{key:req.key,reason:'quit'});
    emit('state.changed',{rev:42});
    emit('request.opened',{...req,turnId:'wrong'});
    // Yield the event loop without another IPC call that could change the revision.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(host.snapshot(),before);
    assert.equal(sent.length,count);
    assert.equal(host.busy(),true);
    emit('request.closed',{key:req.key,reason:'resolved'});
    assert.equal(await host.decide(ticket,'allow_once'),'stale');
    assert.equal(sent.length,count);

    const second={...req,seq:1,key:{...req.key,requestId:'1'}};
    emit(second.type,second);
    await drain();
    const [card]=host.snapshot().pending;
    assert.equal(await host.decide(card.ticket,'allow_once'),'accepted');
    const decision=sent.at(-1);
    assert.deepEqual(decision.key,second.key);
    emit(second.type,second);
    emit('request.closed',{key:second.key,reason:'answered'});
    emit('decision.applied',{key:second.key,decisionId:decision.decisionId,wrote:true,result:'allow'});
    await drain();
    assert.equal(host.snapshot().recent[0].delivery,'applied');
    assert.deepEqual(sent.slice(count),[decision]);
    assert.deepEqual(errors,[]);
  } finally {
    try { await host?.quit(); }
    finally {
      temp.mockRestore();
      if (descriptor) Object.defineProperty(process,'resourcesPath',descriptor);
      else delete process.resourcesPath;
      await fs.rm(base,{recursive:true,force:true,maxRetries:3});
    }
  }
});
