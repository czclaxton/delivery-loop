import path from 'node:path';
import {matchesLiteral} from '../src/shared/check-fixture.mjs';

const powershellSuffix=String.raw`\System32\WindowsPowerShell\v1.0\powershell.exe`;
const encodingPrelude='try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}';
export function osCommandClass(command,id) {
  if (!id || typeof command!=='string') return 'other';
  if (matchesLiteral(command,id)) return 'fixture-exact';
  const root=process.env.SystemRoot;
  if (root && /^[A-Za-z]:\\/.test(root) && !/[%$&|<>^;'"()*?\x60\x00-\x1f]/.test(root) &&
      command.slice(0,root.length).toLowerCase()===root.toLowerCase() &&
      command.slice(root.length)===powershellSuffix+' -NoProfile -Command "'+encodingPrelude+'\nnode witness.mjs '+id+'"')
    return 'fixture-exact';
  return 'other';
}

function plainNode(command,id,readImagePath) {
  const args=' witness.mjs '+id;
  if (command==='node'+args) return true;
  if (!command.endsWith(args)) return false;
  const token=command.slice(0,-args.length);
  const exe=token.startsWith('"') && token.endsWith('"')?token.slice(1,-1):token;
  return path.win32.isAbsolute(exe) && exe.toLowerCase()===readImagePath()?.toLowerCase();
}

// Keep classifications across samples, without retaining raw command lines.
export function observeCommand(p,command,id,readImagePath) {
  if (!command) {p.hidden=true;return;}
  p.readable=true;
  if (p.image?.toLowerCase()==='node.exe' && !plainNode(command,id,readImagePath)) p.offNode=true;
  const bearing=command.toLowerCase().includes(id.toLowerCase());
  if (bearing) p.bearing=true;
  if (!bearing || osCommandClass(command,id)!=='fixture-exact') p.offFixture=true;
  else {
    // Only a wrapper can account for a hidden child. A plain fixture is
    // itself an exact command, but does not establish a shell invocation.
    const wrapper=/^(bash|cmd|powershell)[ \t]/.exec(command.trimStart())?.[1];
    const shell=wrapper ?? (/^"?[A-Za-z]:[\\/]/.test(command)?'powershell':null);
    p.shellInvocation=!!shell && p.image?.toLowerCase()===shell+'.exe';
  }
}

export const processKey=p=>p.pid+'/'+p.createdAt;
const exact=p=>p.bearing===true && !p.offFixture;

export function processEvidence(known,job,branch) {
  const attemptProcesses=[],parentsWithNode=new Set();
  let engineHelperCount=0,hiddenCommandLines=0,hiddenOutside=0,liveChildCount=0;
  // Membership can catch a process between two process-table samples.
  for (const identity of job) if (!known.has(identity)) hiddenCommandLines++;
  for (const p of known.values()) {
    let inBranch=false,attemptDescendant=false;
    for (let parent=p.parent;parent;parent=parent.parent) {
      if (parent===branch) inBranch=true;
      if (parent.bearing) attemptDescendant=true;
    }
    const jobMember=job.has(processKey(p)),exited=p.disappearedAt!==null;
    const fixtureNodeChild=attemptDescendant && p.parent.shellInvocation===true && exact(p.parent) &&
      !p.parent.hidden && p.parent.pid===p.parentPid &&
      BigInt(p.parent.createdAt)<BigInt(p.createdAt) && !parentsWithNode.has(p.parent) &&
      p.image?.toLowerCase()==='node.exe' && jobMember && exited && !p.offNode && !!(p.readable || p.hidden);
    if (fixtureNodeChild) parentsWithNode.add(p.parent);
    if (jobMember || attemptDescendant) {
      if ((p.hidden || !p.readable) && !fixtureNodeChild) hiddenCommandLines++;
    } else if (p.hidden && !p.bearing) hiddenOutside++;
    if (!p.bearing && !attemptDescendant) {
      if (inBranch && p.readable && !p.hidden) engineHelperCount++;
      continue;
    }
    if (!exited) liveChildCount++;
    attemptProcesses.push({pid:p.pid,createdAt:p.createdAt,parentPid:p.parentPid,image:p.image,jobMember,
      attemptDescendant,commandClass:exact(p)?'fixture-exact':'other',fixtureNodeChild,
      hidden:p.hidden,started:p.started,exited,exitCode:p.exitCode,disappearedAt:p.disappearedAt,
      exitObservedBy:exited?'disappearance':null});
  }
  return {attemptProcesses,engineHelperCount,hiddenCommandLines,hiddenOutside,liveChildCount};
}
