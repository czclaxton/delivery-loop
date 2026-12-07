// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {keyString} from '../src/shared/contract.mjs';
import {fromHelper} from '../src/shared/wire.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {probe,synthetic} from './processes.mjs';
import {createCodex,prepareCodex} from './codex.mjs';
import {Check} from './check.mjs';

export async function start(port,epoch,qualify) {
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
  send('helper.ready',{runtime:'electron-utility',nodeVersion:process.versions.node,versions:{sdk,claude,codex:codex?.version ?? null},
    paths:{claude:claude ? exe:null,codex:codex?.bin ?? null}});
  const sessions=new Map();
  let stopping=false;
  async function receive(frame) {
    const slot=sessions.get(frame.sessionRef);
    switch (frame.type) {
      case 'session.start': {
        if (stopping || slot || frame.profile!=='check') return;
        const dir=safeDir(frame.caseDir);
        if (path.relative(safeDir(os.tmpdir()),path.dirname(dir)) || !path.basename(dir).startsWith('dl-case-')) throw Error('case-folder');
        const check=new Check(frame,send,epoch,qualify && frame.engine==='codex' && frame.sessionRef.startsWith('sandbox-'));
        const adapter=frame.engine==='claude' && claude ? import('./claude.mjs').then(m=>m.createClaude(check,exe)) :
          frame.engine==='codex' && codex ? createCodex(check,codex) : Promise.reject(Error('engine-unavailable'));
        sessions.set(frame.sessionRef,{check,adapter});
        void adapter.then(a=>{if (check.ended) a.close();},()=>check.fail());
        break;
      }
      case 'turn.start':
        if (slot && !stopping && frame.purpose!=='talk') {
          try { await slot.check.run(frame,await slot.adapter); } catch {slot.check.fail();}
        }
        break;
      case 'decision':
      case 'request.cancel':
        for (const {check} of sessions.values()) {
          const entry=check.requests.get(keyString(frame.key));
          if (entry) await check.settle(entry,frame.type==='decision' ? frame:null,'aborted');
        }
        break;
      case 'session.stop':
        if (slot) await slot.check.stop(frame.reason);
        break;
      case 'ping':
        if (qualify && !stopping && frame.nonce.startsWith('qualify-grandchild-')) await synthetic(preflight,register);
        send('pong',{nonce:frame.nonce});
        break;
      case 'shutdown':
        stopping=true;
        await Promise.all([...sessions.values()].map(s=>s.check.stop('quit')));
        send('shutdown.done',{pendingCount:0});
        break;
    }
  }
  return {receive};
}
