import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Scanning all of userData also covers raw logs outside records/v1.
export function traceRoots(userData,env=process.env,rawLogs=[]) {
  return [userData,env.CLAUDE_CONFIG_DIR || path.join(env.USERPROFILE,'.claude'),
    path.join(env.LOCALAPPDATA,'DeliveryLoop','talk'),env.TEMP,...rawLogs];
}

export async function searchTraces(roots,needle) {
  const needles=[...new Set([needle].flat())];
  if (!needles.length || needles.some(n=>typeof n!=='string' || !n) || !roots.every(root=>root && path.isAbsolute(root))) throw Error('invalid-input');
  const patterns=needles.flatMap(n=>[Buffer.from(n),Buffer.from(n,'utf16le')]);
  const overlap=Math.max(...patterns.map(p=>p.length))-1;
  const matches=[],unreadable=[],seen=new Set();
  async function visit(file,optional) {
    const key=process.platform==='win32'?file.toLowerCase():file;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const stat=await fs.lstat(file);
      if (stat.isSymbolicLink()) {unreadable.push(file); return;}
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(file)) await visit(path.join(file,name),false);
      } else if (stat.isFile()) {
        let count=0;
        let tail=Buffer.alloc(0);
        let consumed=0;
        const next=patterns.map(()=>0);
        for await (const chunk of createReadStream(file)) {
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
        if (count) matches.push({file,count});
      }
    } catch (error) {if (!(optional && error.code==='ENOENT')) unreadable.push(file);}
  }
  for (const root of roots) await visit(path.resolve(root),true);
  return {matchCount:matches.reduce((sum,item)=>sum+item.count,0),matches,unreadable};
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const [userData,needle,...rawLogs]=process.argv.slice(2);
  try {
    const result=await searchTraces(traceRoots(userData,process.env,rawLogs),needle);
    console.log(JSON.stringify(result));
    process.exitCode=result.matchCount?1:result.unreadable.length?2:0;
  } catch {process.exitCode=2;}
}
