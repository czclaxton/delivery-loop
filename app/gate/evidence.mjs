import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';
import {setTimeout as delay} from 'node:timers/promises';
import {safeDir} from '../src/shared/check-fixture.mjs';

export function requireEvidence(condition,reason,outcome='fail') {
  if (!condition) throw Object.assign(Error(reason),{outcome,reason});
}
export const same=(a,b)=>a.pid===b.pid && a.createdAt===b.createdAt;
export async function until(read,reason,ms=300000) {
  const until=Date.now()+ms;
  do {
    const value=await read();
    if (value) return value;
    await delay(100);
  } while (Date.now()<until);
  requireEvidence(false,reason,'unproven');
}
export async function jsonLines(file) {
  let text;
  try {text=await fs.readFile(file,'utf8');} catch(e) {if (e.code==='ENOENT') return []; throw e;}
  // A concurrent append may be partial. Require a complete record delimiter.
  return text.split('\n').slice(0,-1).filter(Boolean).map(s=>JSON.parse(s));
}
export async function readCaseFile(dir,name) {
  requireEvidence(['witness.txt','environment.json'].includes(name) &&
    !path.relative(dir,safeDir(dir)),'unsafe-case-path');
  const file=path.join(dir,name);
  let info;
  try {info=await fs.lstat(file);} catch(e) {if(e.code==='ENOENT')return null; throw e;}
  requireEvidence(info.isFile() && info.nlink===1 && info.size<=65536,'unsafe-witness');
  return fs.readFile(file,'utf8');
}
export async function witness(dir,id) {
  const data=await readCaseFile(dir,'witness.txt') ?? '';
  return {lineCount:data ? data.split('\n').length-Number(data.endsWith('\n')):0,idMatches:data===id+'\n'};
}
export function observe(request) {
  return new Promise((resolve,reject)=>{
    const child=spawn(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',fileURLToPath(new URL('./observer.ps1',import.meta.url))],
      {stdio:['pipe','pipe','ignore'],cwd:safeDir(os.tmpdir()),windowsHide:true,timeout:request.mode==='inject-start'?60000:12000});
    let output='';
    child.stdout.setEncoding('utf8').on('data',chunk=>output+=chunk);
    child.once('error',reject);
    child.once('close',code=>{
      try {requireEvidence(code===0,'observer-unavailable','unproven'); resolve(JSON.parse(output.trim()));} catch(e) {reject(e);}
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(request));
  });
}

// Retain this snapshot in the gate before a kill or relaunch replaces the epoch.
export async function ownedSnapshot(userData) {
  const snapshot=JSON.parse(await fs.readFile(path.join(userData,'records/v1/runtime/processes.json'),'utf8'));
  requireEvidence(Array.isArray(snapshot.processes) && snapshot.processes.every(p=>
    p.epoch===snapshot.epoch && Number.isSafeInteger(p.pid) && p.pid>0 &&
    Number.isSafeInteger(p.parentPid) && typeof p.createdAt==='string' && /^\d+$/.test(p.createdAt)),
    'invalid-process-snapshot','unproven');
  return snapshot;
}
export function observeOwned(snapshot) {
  return observe({mode:'owned',snapshot});
}
export async function watchFixture(helper,{readMembers,...source}) {
  const worker=new Worker(new URL('./fixture-observer.mjs',import.meta.url),{
    workerData:{helper,...source},env:{SystemRoot:process.env.SystemRoot}});
  let armed,done;
  const ready=new Promise(resolve=>armed=resolve);
  const result=new Promise(resolve=>done=resolve);
  worker.on('message',message=>message==='armed'?armed(true):done(message));
  worker.on('error',()=>{armed(false);done(null);});
  worker.on('exit',()=>{armed(false);done(null);});
  if (!await ready) return null;
  // Sample the actual application job while its short-lived members exist.
  // Never substitute the registry, a final snapshot, or PID alone.
  const members=new Set();
  let membershipComplete=true,membershipGap=0,last=performance.now(),timer,pending,closing=false;
  async function poll() {
    const start=performance.now();
    try {
      for (const p of await readMembers()) members.add(p.pid+'/'+p.createdAt);
    } catch {membershipComplete=false;}
    // Bound the gap even if either query took most of the interval.
    membershipGap=Math.max(membershipGap,performance.now()-last);
    last=start;
  }
  function schedule() {
    timer=setTimeout(()=>{
      pending=poll().finally(()=>{if (!closing) schedule();});
    },50);
  }
  await poll();
  schedule();
  return async(engine,id,registered=[])=>{
    closing=true;
    clearTimeout(timer);
    await pending;
    await poll();
    worker.postMessage({engine,id,members:[...members],registered,membershipComplete,membershipGap});
    return result;
  };
}
export async function injectKill(snapshot,target,evidenceFile) {
  requireEvidence(['main','helper','engine'].includes(target.role) &&
    snapshot.processes.some(p=>p.role===target.role && same(p,target)),'unregistered-target');
  // The observer flushes the pre-kill observation while it still owns the verified handles.
  return observe({mode:'inject',snapshot,target,evidenceFile:path.resolve(evidenceFile)});
}
export async function fuses(exe) {
  const cli=path.join(path.dirname(process.env.npm_execpath ?? path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')),'npx-cli.js');
  const cliWire=execFileSync(process.execPath,[cli,'--offline','--no-install','@electron/fuses','read','--app',exe],
    {encoding:'utf8',windowsHide:true,env:{...process.env,NO_COLOR:'1',FORCE_COLOR:'0'}});
  const names=['RunAsNode','EnableCookieEncryption','EnableNodeOptionsEnvironmentVariable','EnableNodeCliInspectArguments',
    'EnableEmbeddedAsarIntegrityValidation','OnlyLoadAppFromAsar','LoadBrowserProcessSpecificV8Snapshot',
    'GrantFileProtocolExtraPrivileges','wasm_trap_handlers'];
  const binary=await fs.readFile(exe), sentinel=Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
  const pos=binary.indexOf(sentinel), wire=pos+sentinel.length;
  requireEvidence(pos>=0 && binary[wire]===1 && binary[wire+1]>=9,'fuse-wire');
  return Object.fromEntries(names.map((name,i)=>{
    const byte=binary[wire+2+i];
    requireEvidence(byte===48 || byte===49,'fuse-value');
    if (i<8) requireEvidence(cliWire.includes(name+' is '+(byte===49?'Enabled':'Disabled')),'fuse-cli');
    else {
      const ninth=/^\s*(?:wasm_trap_handlers|WasmTrapHandlers|undefined) is (Enabled|Disabled|Removed|Inherited)\s*$/im.exec(cliWire);
      if (ninth) requireEvidence(ninth[1]===(byte===49?'Enabled':'Disabled'),'fuse-cli');
    }
    return [name,byte===49];
  }));
}
