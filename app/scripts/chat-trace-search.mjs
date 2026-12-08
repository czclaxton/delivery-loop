import fs from 'node:fs/promises';
import syncFs,{createReadStream} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import koffi from 'koffi';

// Scanning all of userData also covers raw logs outside records/v1.
export function traceRoots(userData,env=process.env,rawLogs=[]) {
  return [userData,env.CLAUDE_CONFIG_DIR || path.join(env.USERPROFILE,'.claude'),
    path.join(env.LOCALAPPDATA,'DeliveryLoop','talk'),env.TEMP,...rawLogs];
}

const coveredClasses=['oldRegularFile','gone','reparseInside','reparseOutside','directoryCreateRefused'];
const unprovenClasses=['unreadableRegularFile','reparseUnresolved','directoryWritable','directoryProbeError','unknown'];
const denied=error=>error.code==='EACCES' || error.code==='EPERM';

// lstat identifies junctions and symlinks, but can report other Windows reparse
// tags as ordinary files or directories. Query the attributes before opening either.
const kernel=process.platform==='win32' && koffi.load('kernel32.dll');
const getAttributes=kernel && kernel.func('uint32_t GetFileAttributesW(str16 name)');
const findFirst=kernel && kernel.func('void *FindFirstFileW(str16 name, void *data)');
const findClose=kernel && kernel.func('int FindClose(void *handle)');
const getLastError=kernel && kernel.func('uint32_t GetLastError()');

function windowsAttributes(file) {
  const name=path.toNamespacedPath(file);
  const attributes=getAttributes(name);
  if (attributes!==0xffffffff) return attributes;
  // The parent listing can provide attributes even when the child's ACL denies access.
  const data=Buffer.alloc(592); // WIN32_FIND_DATAW
  const handle=findFirst(name,data);
  if (koffi.address(handle)===0xffffffffffffffffn) {
    const code=getLastError();
    throw Object.assign(Error('entry-attributes'),{code:code===2 || code===3?'ENOENT':'UNKNOWN'});
  }
  try { return data.readUInt32LE(0); } finally { findClose(handle); }
}

async function entry(file) {
  if (kernel) {
    const attributes=windowsAttributes(file);
    if (attributes & 0x400) return {kind:'reparse'};
    if (attributes & 0x10) return {kind:'directory'};
  }
  const stat=await fs.lstat(file);
  if (stat.isSymbolicLink()) return {kind:'reparse'};
  if (stat.isDirectory()) return {kind:'directory'};
  return {kind:stat.isFile()?'file':'other',stat};
}

function probeDirectory(dir) {
  const probe=path.join(dir,'.dl-trace-probe-'+randomUUID());
  let fd;
  try { fd=syncFs.openSync(probe,'wx'); }
  catch (error) { return denied(error)?'directoryCreateRefused':'directoryProbeError'; }
  try {
    try { syncFs.closeSync(fd); } finally { syncFs.unlinkSync(probe); }
  } catch { return 'directoryProbeError'; }
  return 'directoryWritable';
}

export async function searchTraces(roots,needle,{since,stream=createReadStream}={}) {
  const cutoff=Date.parse(since);
  if (since!==undefined && (!Number.isFinite(cutoff) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(since)))
    throw Error('invalid-since');
  const needles=[...new Set([needle].flat())];
  if (!needles.length || needles.some(n=>typeof n!=='string' || !n) || !roots.every(root=>root && path.isAbsolute(root))) throw Error('invalid-input');
  const patterns=needles.flatMap(n=>[Buffer.from(n),Buffer.from(n,'utf16le')]);
  const overlap=Math.max(...patterns.map(p=>p.length))-1;
  const matches=[],unreadable=[],coveredUnreadable=[],seen=new Set();
  const classes=Object.fromEntries([...coveredClasses,...unprovenClasses].map(name=>[name,{count:0,paths:[]}]));
  function record(file,name) {
    classes[name].count++;
    classes[name].paths.push(file);
    (coveredClasses.includes(name)?coveredUnreadable:unreadable).push(file);
  }
  let searchLocations;
  async function reparseClass(file) {
    // Resolve metadata only. Traversal never lists or streams through the link.
    const link=await fs.readlink(file);
    const target=await fs.realpath(path.resolve(path.dirname(file),link));
    // A searched root can itself be below a junction, or use a short Windows
    // path. Compare canonical paths without adding a skipped link's target as a root.
    searchLocations ??= await Promise.all(roots.map(async root=>{
      try {
        if ((await entry(root)).kind!=='reparse') return await fs.realpath(root);
      } catch { /* Missing or inaccessible roots are handled by visit. */ }
      return root;
    }));
    const inside=searchLocations.some(root=>{
      const rel=path.relative(root,target);
      return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
    });
    return inside?'reparseInside':'reparseOutside';
  }
  async function classifyFailure(file,before) {
    let after;
    try { after=await entry(file); }
    catch (recheck) { return recheck.code==='ENOENT'?'gone':'unknown'; }
    if (before?.kind==='reparse') return 'reparseUnresolved';
    if (before?.kind!==after.kind) return 'unknown';
    if (after.kind==='directory') return probeDirectory(file);
    if (after.kind==='file') {
      if (before.stat.dev===after.stat.dev && before.stat.ino===after.stat.ino &&
          before.stat.mtimeMs<cutoff && after.stat.mtimeMs<cutoff) return 'oldRegularFile';
      return 'unreadableRegularFile';
    }
    return 'unknown';
  }
  async function visit(file,optional) {
    const key=process.platform==='win32'?file.toLowerCase():file;
    if (seen.has(key)) return;
    seen.add(key);
    let before,names,count=0;
    try {
      before=await entry(file);
      if (before.kind==='reparse') record(file,await reparseClass(file));
      else if (before.kind==='directory') names=await fs.readdir(file);
      else if (before.kind==='file') {
        let tail=Buffer.alloc(0);
        let consumed=0;
        const next=patterns.map(()=>0);
        for await (const chunk of stream(file)) {
          const data=tail.length?Buffer.concat([tail,chunk]):chunk;
          const base=consumed-tail.length;
          for (const [index,pattern] of patterns.entries()) {
            // Matches ending inside the previous chunk have already been counted.
            let pos=Math.max(0,tail.length-pattern.length+1,next[index]-base),found;
            while ((found=data.indexOf(pattern,pos))>=0) {
              count++; pos=found+pattern.length; next[index]=base+pos;
            }
          }
          tail=Buffer.from(data.subarray(Math.max(0,data.length-overlap)));
          consumed+=chunk.length;
        }
      } else record(file,'unknown');
    } catch (error) {
      if (before || !optional || error.code!=='ENOENT') record(file,await classifyFailure(file,before));
    }
    if (count) matches.push({file,count});
    if (names) for (const name of names) await visit(path.join(file,name),false);
  }
  for (const root of roots) await visit(path.resolve(root),true);
  return {matchCount:matches.reduce((sum,item)=>sum+item.count,0),matches,unreadable,
    ...((since || coveredUnreadable.length || unreadable.length) && {coveredUnreadable,classes})};
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {
    const args=process.argv.slice(2),index=args.indexOf('--since');
    let since;
    if (index>=0) {
      since=args[index+1];
      if (!since || args.lastIndexOf('--since')!==index) throw Error('invalid-since');
      args.splice(index,2);
    }
    const [userData,needle,...rawLogs]=args;
    const result=await searchTraces(traceRoots(userData,process.env,rawLogs),needle,{since});
    console.log(JSON.stringify(result));
    process.exitCode=result.matchCount?1:result.unreadable.length?2:0;
  } catch {process.exitCode=2;}
}
