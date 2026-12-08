// Runs on a dedicated thread of the outside gate driver. Only the registered
// helper's descendants are inspected. No command text leaves the sample.
import {parentPort,workerData} from 'node:worker_threads';
import koffi from 'koffi';
import {api,closeHandle,openProcess,createdTicks} from '../src/shared/windows-process.mjs';
import {matchesLiteral} from '../src/shared/check-fixture.mjs';

const nt=koffi.load('ntdll.dll');
const table=nt.func('int NtQuerySystemInformation(uint32_t cls, void *info, uint32_t size, void *used)');
const info=nt.func('int NtQueryInformationProcess(void *h, uint32_t cls, void *data, uint32_t size, void *used)');
const wait=api('uint32_t WaitForSingleObject(void *h, uint32_t ms)');
const code=api('int GetExitCodeProcess(void *h, void *code)');
const ticksOffset=504911232000000000n;
let buffer=Buffer.alloc(1024*1024);
function processes() {
  if (process.arch!=='x64') throw Error('unsupported-process-table');
  const used=Buffer.alloc(4);
  let status;
  while ((status=table(5,buffer,buffer.length,used))===-1073741820)
    buffer=Buffer.alloc(Math.max(used.readUInt32LE()+65536,buffer.length*2));
  if (status!==0) throw Error('process-table-unavailable');
  const rows=[];
  // x64 SYSTEM_PROCESS_INFORMATION fixed header, followed by thread records.
  for (let at=0;at+96<=used.readUInt32LE();) {
    rows.push({pid:Number(buffer.readBigUInt64LE(at+80)),ppid:Number(buffer.readBigUInt64LE(at+88)),
      createdAt:String(buffer.readBigUInt64LE(at+32)+ticksOffset)});
    const next=buffer.readUInt32LE(at);
    if (!next) return rows;
    at+=next;
  }
  throw Error('incomplete-process-table');
}
function classify(handle) {
  const data=Buffer.alloc(65536+16),used=Buffer.alloc(4);
  if (!handle || info(handle,60,data,data.length,used)!==0) return {hidden:true};
  const start=Number(data.readBigUInt64LE(8)-koffi.address(data)),length=data.readUInt16LE();
  if (!length || start<16 || start+length>used.readUInt32LE()) return {hidden:true};
  const command=data.toString('utf16le',start,start+length);
  const id=command.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/)?.[0];
  return {hidden:false,exactId:id && matchesLiteral(command,id)?id:null};
}
const key=p=>p.pid+'/'+p.createdAt;
const root=workerData.helper,known=new Map([[key(root),{...root}]]),byPid=new Map([[root.pid,root]]);
let last=null,maxGapMs=0,complete=true;
function sample() {
  const now=performance.now();
  if (last!==null) maxGapMs=Math.max(maxGapMs,now-last);
  last=now;
  const rows=processes(),live=new Map(rows.map(p=>[p.pid,p]));
  if (!known.get(key(root)).seen && key(live.get(root.pid) ?? {})!==key(root)) throw Error('helper-unobserved');
  known.get(key(root)).seen=true;
  let added;
  do {
    added=false;
    for (const p of rows) {
      const parent=byPid.get(p.ppid);
      if (!parent || known.has(key(p)) || BigInt(parent.createdAt)>BigInt(p.createdAt)) continue;
      // A retained handle pins its PID. Without one we need a contemporaneous parent.
      if (key(live.get(p.ppid) ?? {})!==key(parent) && !parent.handle) continue;
      let handle=openProcess(0x101000,0,p.pid);
      if (handle && createdTicks(handle)!==p.createdAt) {closeHandle(handle);handle=null;}
      const started=Boolean(handle && wait(handle,0)===258);
      Object.assign(p,classify(handle),{parent:key(parent),handle,started});
      known.set(key(p),p);byPid.set(p.pid,p);added=true;
    }
  } while (added);
}
function evidence(engine,id) {
  const branch=engine?known.get(key(engine)):null;
  const rows=[];
  for (const p of known.values()) {
    let ancestor=known.get(p.parent);
    while (ancestor && ancestor!==branch) ancestor=known.get(ancestor.parent);
    if (!branch || ancestor!==branch) continue;
    const state=p.handle?wait(p.handle,0):null;
    const exited=state===0?true:state===258?false:null;
    const result=Buffer.alloc(4);
    rows.push({pid:p.pid,createdAt:p.createdAt,started:p.started,exited,exitCode:exited && code(p.handle,result)?result.readUInt32LE():null,
      commandClass:p.exactId===id && id?'fixture-exact':'other',hidden:p.hidden});
  }
  return {processes:rows,hiddenCommandLines:rows.filter(p=>p.hidden).length,
    liveChildCount:branch && rows.every(r=>r.exited!==null)?rows.filter(r=>!r.exited).length:null,
    complete:Boolean(branch && complete && maxGapMs<=250),maxGapMs:Math.ceil(maxGapMs)};
}
function finish({engine,id}) {
  sample();
  const initial=evidence(engine,id);
  if (!initial.processes.length || initial.liveChildCount!==0) return initial;
  // All retained handles signalled. Take a table sample after that fact, so a
  // parent's last child cannot fall between the table read and the exit check.
  sample();
  return evidence(engine,id);
}
sample();
const interval=setInterval(()=>{try {sample();} catch {complete=false;}},75);
parentPort.once('message',request=>{
  clearInterval(interval);
  try {parentPort.postMessage(finish(request));}
  finally {for (const p of known.values()) if (p.handle) closeHandle(p.handle);parentPort.close();}
});
parentPort.postMessage('armed');
