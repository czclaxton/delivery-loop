import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Scanning all of userData also covers raw logs outside records/v1.
export function traceRoots(userData,env=process.env,rawLogs=[]) {
  return [userData,env.CLAUDE_CONFIG_DIR || path.join(env.USERPROFILE,'.claude'),
    path.join(env.LOCALAPPDATA,'DeliveryLoop','talk'),env.TEMP,...rawLogs];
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
  async function visit(file,optional) {
    const key=process.platform==='win32'?file.toLowerCase():file;
    if (seen.has(key)) return;
    seen.add(key);
    let stat,count=0;
    try {
      stat=await fs.lstat(file);
      if (stat.isSymbolicLink()) {unreadable.push(file); return;}
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(file)) await visit(path.join(file,name),false);
      } else if (stat.isFile()) {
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
      }
    } catch (error) {
      if (stat || !optional || error.code!=='ENOENT') {
        const after=stat?.isFile() && since ? await fs.lstat(file).catch(()=>null):null;
        if (after?.isFile() && after.dev===stat.dev && after.ino===stat.ino &&
            stat.mtimeMs<cutoff && after.mtimeMs<cutoff) coveredUnreadable.push(file);
        else unreadable.push(file);
      }
    }
    if (count) matches.push({file,count});
  }
  for (const root of roots) await visit(path.resolve(root),true);
  return {matchCount:matches.reduce((sum,item)=>sum+item.count,0),matches,unreadable,...(since && {coveredUnreadable})};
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
