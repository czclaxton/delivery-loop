// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {keyString} from '../src/shared/contract.mjs';
import {fromHelper} from '../src/shared/wire.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {probe,synthetic} from './processes.mjs';
import {createCodex,discoverCodexServers,prepareCodex} from './codex.mjs';
import {Talk} from './talk.mjs';
import {Check} from './check.mjs';

export async function start(port,epoch,qualify,gate=false) {
  const send=(type,fields)=>{
    const frame={v:1,epoch,type,...fields};
    if (!fromHelper(frame,{epoch}).ok) throw Error('outgoing-frame');
    port.postMessage(frame);
  };
  const preflight=safeDir(fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-preflight-')));
  const register=id=>send('proc.spawned',{...id,role:'probe'});
  const modules=fileURLToPath(new URL('../node_modules/',import.meta.url));
  const exe=path.join(modules,'@anthropic-ai','claude-agent-sdk-win32-x64','claude.exe');
  const sdk=JSON.parse(fs.readFileSync(path.join(modules,'@anthropic-ai/claude-agent-sdk/package.json'),'utf8')).version;
  let claude=null,codex=null;
  if (sdk==='0.3.337' && /^2\.1\.337(?:\s|$)/.test((await probe(exe,['--version'],preflight,register)).trim())) claude='2.1.337';
  if (!claude) throw Error('claude-version');
  try { codex=await prepareCodex(preflight,register); } catch { /* Unavailable is visible to the broker. */ }
  // An installed engine whose effective configuration cannot be enumerated fails helper preflight.
  if (codex) codex.serverNames=await discoverCodexServers(codex.bin,preflight,register);
  send('helper.ready',{runtime:'electron-utility',nodeVersion:process.versions.node,versions:{sdk,claude,codex:codex?.version ?? null},
    paths:{claude:claude ? exe:null,codex:codex?.bin ?? null}});
  return sessionRouter({send,epoch,qualify,gate,
    claude:claude && (session=>import('./claude.mjs').then(m=>m.createClaude(session,exe,undefined,gate ?
      ()=>fs.appendFileSync(path.join(preflight,'invalid-init.jsonl'),JSON.stringify({sessionRef:session.ref})+'\n'):undefined))),
    codex:codex && (session=>createCodex(session,{...codex,...(gate && {observeWrite:(id,result)=>{
      const requestId=createHash('sha256').update(JSON.stringify([typeof id,id])).digest('hex');
      fs.appendFileSync(path.join(preflight,'writes.jsonl'),JSON.stringify({epoch,sessionRef:session.ref,requestId,result})+'\n');
    }})})),
    grandchild:()=>synthetic(preflight,register)});
}

export function sessionRouter({send,epoch,qualify=false,gate=false,claude,codex,grandchild}) {
  const sessions=new Map(), decisions=new Map(), identities=new Map();
  function emit(type,fields) {
    if (type==='session.started') {
      const id=JSON.stringify([fields.engine,fields.sessionId]);
      if (identities.has(id)) throw Error('conflicting-session');
      identities.set(id,fields.sessionRef);
    }
    if (type==='decision.applied') {
      const cached=decisions.get(fields.decisionId);
      if (cached) cached.result=fields.result;
    }
    if (type==='session.ended') sessions.delete(fields.sessionRef);
    send(type,fields);
  }
  let stopping=false;
  const cancellationWrites=new Set();
  async function receive(frame) {
    const slot=sessions.get(frame.sessionRef);
    switch (frame.type) {
      case 'session.start': {
        if (stopping || slot) return;
        let check;
        try {
          if (frame.profile==='talk') check=new Talk(frame,emit,gate);
          else {
            const dir=safeDir(frame.caseDir);
            if (path.relative(safeDir(os.tmpdir()),path.dirname(dir)) || !path.basename(dir).startsWith('dl-case-'))
              throw Error('case-folder');
            check=new Check(frame,emit,epoch,qualify && frame.engine==='codex' && frame.sessionRef.startsWith('sandbox-'));
          }
        } catch {
          send('session.ended',{sessionRef:frame.sessionRef,reason:'setup-error'});
          return;
        }
        const create=frame.engine==='claude' ? claude:codex;
        const adapter=Promise.resolve().then(()=>{
          if (!create || check.ended) throw Error('engine-unavailable');
          return create(check);
        });
        sessions.set(frame.sessionRef,{check,adapter});
        void adapter.then(a=>{if (check.ended) a.close();},()=>check.fail());
        break;
      }
      case 'turn.start':
        if (slot && !stopping && (frame.purpose==='talk')===(slot.check instanceof Talk)) {
          try { await slot.check.run(frame,await slot.adapter); } catch {slot.check.fail();}
        }
        break;
      case 'decision':
      case 'request.cancel': {
        const token=keyString(frame.key);
        const owner=identities.get(JSON.stringify([frame.key.engine,frame.key.sessionId]));
        const check=sessions.get(owner)?.check;
        const entry=check?.requests?.get(token);
        if (frame.type==='decision') {
          const prior=decisions.get(frame.decisionId);
          if (prior && (prior.token!==token || prior.option!==frame.optionId)) {
            if (check) await check.stop('crash');
            return;
          }
          if (prior?.result) {
            send('decision.applied',{key:frame.key,decisionId:frame.decisionId,result:prior.result,wrote:false});
            return;
          }
          if (entry?.active && !prior) decisions.set(frame.decisionId,{token,option:frame.optionId});
        }
        if (entry) {
          const write=check.settle(entry,frame.type==='decision' ? frame:null,'aborted');
          if (frame.type==='request.cancel') cancellationWrites.add(write);
          try {await write;} finally {cancellationWrites.delete(write);}
        }
        break;
      }
      case 'session.stop':
        if (slot) await slot.check.stop(frame.reason);
        break;
      case 'ping':
        if (qualify && !stopping && frame.nonce.startsWith('qualify-grandchild-')) await grandchild();
        send('pong',{nonce:frame.nonce});
        break;
      case 'shutdown':
        stopping=true;
        await Promise.all(cancellationWrites);
        await Promise.all([...sessions.values()].map(s=>s.check.stop('quit')));
        send('shutdown.done',{pendingCount:0});
        break;
    }
  }
  return {receive};
}
