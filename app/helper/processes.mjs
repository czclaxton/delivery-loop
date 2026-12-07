// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import koffi from 'koffi';
import {api,checked,closeHandle,createdTicks,identity} from '../src/shared/windows-process.mjs';
import {launchEnv} from '../src/shared/environment.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';

export function tracked(command,args,options,register) {
  const child=spawn(command,args,{...options,cwd:safeDir(options.cwd),windowsHide:true});
  child.on('error',()=>{}); // The owner observes stream closure or a failed launch below.
  try {
    if (!child.pid) throw Error('spawn-no-pid');
    register(identity(child.pid));
    return child;
  } catch (error) { child.kill(); throw error; }
}

const createFile=api('void *CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)');
const createProcess=api('int CreateProcessW(str16 exe, void *cmd, void *ps, void *ts, int inherit, uint32_t flags, void *env, str16 cwd, void *startup, void *info)');
const resume=api('uint32_t ResumeThread(void *thread)');
const status=api('int GetExitCodeProcess(void *process, void *code)');
const terminate=api('int TerminateProcess(void *process, uint32_t code)');
function ptr(buffer,offset) { return buffer.readBigUInt64LE(offset); }

// CLI version and schema probes can finish before the JS spawn event. Start suspended,
// retain both handles and report exact creation time before running their first instruction.
export async function probe(exe,args,folder,register) {
  const cwd=safeDir(folder);
  const out=path.join(cwd,randomUUID()+'.out');
  const security=Buffer.alloc(24);
  security.writeUInt32LE(24);
  security.writeUInt32LE(1,16);
  const handles=[];
  function file(name,access,disposition) {
    const h=createFile(name,access,3,security,disposition,0,null);
    if (!h || koffi.address(h)===0xffffffffffffffffn) throw Error('probe-file');
    handles.push(h);
    return koffi.address(h);
  }
  let processHandle,finished=false;
  try {
    const startup=Buffer.alloc(104);
    startup.writeUInt32LE(104);
    startup.writeUInt32LE(0x100,60);
    startup.writeBigUInt64LE(file('NUL',0x80000000,3),80);
    startup.writeBigUInt64LE(file(out,0x40000000,1),88);
    startup.writeBigUInt64LE(file('NUL',0x40000000,3),96);
    const info=Buffer.alloc(24);
    const command=Buffer.from([exe,...args].map(s=>{
      if (/["\0]/.test(s)) throw Error('probe-argument');
      return '"'+s+'"';
    }).join(' ')+'\0','utf16le');
    const environment=Object.entries(launchEnv()).map(([k,v])=>k+'='+v).sort().join('\0')+'\0\0';
    checked(createProcess(exe,command,null,null,1,0x08000404,Buffer.from(environment,'utf16le'),
      safeDir(cwd),startup,info),'CreateProcessW');
    processHandle=ptr(info,0);
    const thread=ptr(info,8);
    handles.push(processHandle,thread);
    register({pid:info.readUInt32LE(16),createdAt:createdTicks(processHandle)});
    if (resume(thread)===0xffffffff) throw Error('probe-resume');
    const code=Buffer.alloc(4), deadline=Date.now()+60000;
    while (Date.now()<deadline) {
      checked(status(processHandle,code),'GetExitCodeProcess');
      if (code.readUInt32LE()!==259) {
        finished=true;
        if (code.readUInt32LE()!==0) throw Error('probe-failed');
        return fs.readFileSync(out,'utf8');
      }
      await delay(25);
    }
    throw Error('probe-timeout');
  } finally {
    if (processHandle && !finished) terminate(processHandle,1);
    for (const h of handles.reverse()) closeHandle(h);
  }
}
const snapshot=api('void *CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)');
const first=api('int Process32FirstW(void *snapshot, void *entry)');
const next=api('int Process32NextW(void *snapshot, void *entry)');
export async function synthetic(folder,register) {
  const cmd=tracked(path.join(process.env.SystemRoot,'System32','cmd.exe'),['/d','/c','ping -n 120 127.0.0.1 >NUL'],
    {cwd:folder,env:launchEnv(),stdio:'ignore',windowsVerbatimArguments:true},register);
  for (let i=0;i<100;i++) {
    const snap=snapshot(2,0);
    try {
      const entry=Buffer.alloc(568);
      entry.writeUInt32LE(entry.length);
      for (let ok=first(snap,entry);ok;ok=next(snap,entry)) {
        const name=entry.toString('utf16le',44,564).split('\0')[0];
        if (entry.readUInt32LE(32)===cmd.pid && /^ping\.exe$/i.test(name)) {
          register(identity(entry.readUInt32LE(8)));
          return;
        }
      }
    } finally { closeHandle(snap); }
    await delay(40);
  }
  throw Error('ping-unobserved');
}
