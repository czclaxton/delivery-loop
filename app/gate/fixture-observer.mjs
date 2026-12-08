// Runs in the outside driver. Keep command text local to a single sample.
import fs from 'node:fs';
import path from 'node:path';
import {parentPort,workerData} from 'node:worker_threads';
import koffi from 'koffi';
import {api,closeHandle,openProcess,createdTicks} from '../src/shared/windows-process.mjs';
import {matchesLiteral} from '../src/shared/check-fixture.mjs';

const nt=koffi.load('ntdll.dll');
const table=nt.func('int NtQuerySystemInformation(uint32_t cls, void *info, uint32_t size, void *used)');
const info=nt.func('int NtQueryInformationProcess(void *h, uint32_t cls, void *data, uint32_t size, void *used)');
const code=api('int GetExitCodeProcess(void *h, void *code)');
const lastError=api('uint32_t GetLastError()');
const imagePath=api('int QueryFullProcessImageNameW(void *h, uint32_t flags, void *name, void *size)');
const ticksOffset=504911232000000000n;
let buffer=Buffer.alloc(1024*1024);
const data=Buffer.alloc(65536+16),used=Buffer.alloc(4);
function unicode(buffer,at,end) {
  const start=Number(buffer.readBigUInt64LE(at+8)-koffi.address(buffer)),length=buffer.readUInt16LE(at);
  if (!length || start<0 || start+length>end) return null;
  return buffer.toString('utf16le',start,start+length);
}
function processes() {
  if (process.arch!=='x64') throw Error('unsupported-process-table');
  let status;
  while ((status=table(5,buffer,buffer.length,used))===-1073741820)
    buffer=Buffer.alloc(Math.max(used.readUInt32LE()+65536,buffer.length*2));
  if (status!==0) throw Error('process-table-unavailable');
  const rows=[],end=used.readUInt32LE();
  // x64 SYSTEM_PROCESS_INFORMATION fixed header, followed by thread records.
  for (let at=0;at+96<=end;) {
    rows.push({pid:Number(buffer.readBigUInt64LE(at+80)),parentPid:Number(buffer.readBigUInt64LE(at+88)),
      createdAt:String(buffer.readBigUInt64LE(at+32)+ticksOffset),image:unicode(buffer,at+56,end)});
    const next=buffer.readUInt32LE(at);
    if (!next) return rows;
    at+=next;
  }
  throw Error('incomplete-process-table');
}

const {helper,qualification,engineName}=workerData;
const key=p=>p.pid+'/'+p.createdAt;
const known=new Map();
let previous=new Map(),id=workerData.id;
const offset=qualification && fs.statSync(qualification,{throwIfNoEntry:false})?.size || 0;
function readTurn() {
  if (id || !qualification) return;
  const size=fs.statSync(qualification,{throwIfNoEntry:false})?.size ?? 0;
  if (size===offset) return;
  if (size<offset) throw Error('qualification-truncated');
  const lines=fs.readFileSync(qualification).subarray(offset).toString().split('\n').slice(0,-1);
  const turns=lines.map(line=>JSON.parse(line)).filter(r=>r.type==='turn' && r.purpose==='fixture' && r.engine===engineName);
  if (turns.length===1) id=turns[0].witnessId;
}

// PowerShell can start Node with a fully qualified argv[0]. Only recognize
// that form when the executable token identifies the loaded Node image. Its
// parent must independently pass matchesLiteral before it counts as a child.
function nodeInvocation(command,p,h) {
  if (p.image?.toLowerCase()!=='node.exe') return false;
  const words=/^(?:"([^"]+)"|([^"\s]+))([ \t]+.*)$/.exec(command);
  if (!words || !matchesLiteral('node'+words[3],id)) return false;
  const exe=words[1] ?? words[2];
  if (exe.toLowerCase()==='node.exe') return true;
  used.writeUInt32LE(data.length/2);
  return path.win32.isAbsolute(exe) && imagePath(h,0,data,used) &&
    exe.toLowerCase()===data.toString('utf16le',0,used.readUInt32LE()*2).toLowerCase();
}
function inspect(p) {
  // Limited query access suffices for the command line and eventual exit code.
  const h=p.handle ?? openProcess(0x1000,0,p.pid);
  if (!h && p.readable && lastError()===87) return; // PID already retired since the table read.
  let command=null;
  try {
    if (h && (p.handle || createdTicks(h)===p.createdAt)) {
      const status=info(h,60,data,data.length,used);
      if (status===0) command=unicode(data,0,used.readUInt32LE());
      // The table can precede process teardown by microseconds. An already
      // observed command remains attributable when its process is exiting.
      if (!command && p.readable && (status===-1073741558 || (code(h,used) && used.readUInt32LE()!==259))) return;
    }
    if (!command) {p.hidden=true;return;}
    p.readable=true;
    if (!command.toLowerCase().includes(id)) return;
    p.bearing=true;
    p.handle=h;
    if (!matchesLiteral(command,id)) {
      p.exact=false;
      if (!nodeInvocation(command,p,h)) p.offFixture=true;
    }
  } finally {
    if (h && h!==p.handle) closeHandle(h);
  }
}

let last=null,maxGapMs=0,complete=true;
function sample() {
  const now=performance.now(),baseline=last===null;
  if (last!==null) maxGapMs=Math.max(maxGapMs,now-last);
  last=now;
  const rows=processes(),live=new Map();
  readTurn();
  for (const row of rows) {
    const k=key(row);
    if (!known.has(k)) known.set(k,{...row,started:!baseline,hidden:false,exact:true,exitCode:null,disappearedAt:null});
    live.set(row.pid,known.get(k));
  }
  if (!previous.size && live.get(helper.pid)?.createdAt!==helper.createdAt) throw Error('helper-unobserved');
  for (const p of live.values()) {
    if (p.parent===undefined) {
      let parent=live.get(p.parentPid);
      if (!parent || BigInt(parent.createdAt)>BigInt(p.createdAt)) parent=previous.get(p.parentPid);
      p.parent=parent && parent!==p && BigInt(parent.createdAt)<=BigInt(p.createdAt)?parent:null;
    }
    if (id && p.pid) inspect(p);
  }
  for (const p of previous.values()) {
    if (live.get(p.pid)===p) continue;
    p.disappearedAt=Date.now();
    if (p.handle) {
      if (code(p.handle,used)) p.exitCode=used.readUInt32LE();
      closeHandle(p.handle);p.handle=null;
    }
  }
  previous=live;
  maxGapMs=Math.max(maxGapMs,performance.now()-now);
}
function evidence({engine,id:requested,members,membershipComplete,membershipGap}) {
  const branch=engine && known.get(key(engine)),job=new Set(members);
  const root=known.get(key(helper));
  let ancestor=branch;
  while (ancestor && ancestor!==root) ancestor=ancestor.parent;
  const attemptProcesses=[];
  let engineHelperCount=0,hiddenCommandLines=0,liveChildCount=0;
  // A job member missed by the process table has an unknown command line.
  for (const identity of job) if (!known.has(identity)) hiddenCommandLines++;
  for (const p of known.values()) {
    let inBranch=false,attemptChild=false;
    for (let parent=p.parent;parent;parent=parent.parent) {
      if (parent===branch) inBranch=true;
      if (parent.bearing) attemptChild=true;
    }
    const jobMember=job.has(key(p));
    if (p.hidden && (p.bearing || inBranch || attemptChild || jobMember)) hiddenCommandLines++;
    if ((p.bearing || attemptChild) && p.disappearedAt===null) liveChildCount++;
    if (!p.bearing) {
      if (inBranch && !p.hidden) engineHelperCount++;
      continue;
    }
    attemptProcesses.push({pid:p.pid,createdAt:p.createdAt,parentPid:p.parentPid,image:p.image,jobMember,
      commandClass:p.exact?'fixture-exact':'other',
      fixtureNodeChild:!p.exact && !p.offFixture && p.parent?.bearing===true && p.parent.exact,
      hidden:p.hidden,started:p.started,exited:p.disappearedAt!==null,exitCode:p.exitCode,disappearedAt:p.disappearedAt,
      exitObservedBy:p.disappearedAt!==null?'disappearance':null});
  }
  maxGapMs=Math.max(maxGapMs,membershipGap);
  return {attemptProcesses,engineHelperCount,hiddenCommandLines,liveChildCount,
    complete:Boolean(id && id===requested && root && ancestor===root && complete && membershipComplete && maxGapMs<=250),
    maxGapMs:Math.ceil(maxGapMs)};
}

sample();
const interval=setInterval(()=>{try {sample();} catch {complete=false;}},75);
parentPort.once('message',request=>{
  clearInterval(interval);
  try {
    sample();
    parentPort.postMessage(evidence(request));
  } finally {
    for (const p of known.values()) if (p.handle) closeHandle(p.handle);
    parentPort.close();
  }
});
parentPort.postMessage('armed');
