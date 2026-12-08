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
  // Full image path, read once when the process can be opened (used to bind Codex infrastructure).
  if (p.loadedPath===undefined) { const loaded=readImagePath(); p.loadedPath=loaded ? loaded.toLowerCase() : null; }
  if (p.image?.toLowerCase()==='conhost.exe' && process.env.SystemRoot) {
    const expected=path.win32.join(process.env.SystemRoot,'System32','conhost.exe').toLowerCase();
    if (!p.consoleImage) {
      const image=readImagePath();
      if (image) p.consoleImage=image.toLowerCase()===expected?'system':'other';
    }
    if (command) {
      const line=command.toLowerCase().replace(/^\\\?\?\\/,'');
      const args=line.slice(expected.length);
      // The classic host receives a console handle and optionally -ForceV1.
      if (!line.startsWith(expected) || !/^(?:[ \t]+0x[0-9a-f]+)?(?:[ \t]+-forcev1)?[ \t]*$/.test(args) ||
          /[\r\n]/.test(args)) p.offConsole=true;
    }
  }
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

export function processEvidence(known,job,branch,registered=new Set(),infra={dir:null,names:new Set()}) {
  const attemptProcesses=[],hiddenDetail=[],parentsWithNode=new Set(),parents=new Set(),hostCounts=new Map();
  let engineHelperCount=0,hiddenOutside=0,liveChildCount=0;
  const engineInfra=[];
  // A Codex infrastructure program: a shipped name (sandbox setup, code-mode host only) whose full image
  // path, when Windows lets us read it, is the folder of the codex.exe the app launched.
  const infraProgram=q=>!!q && infra.names.has(q.image?.toLowerCase()) &&
    (q.loadedPath==null || q.loadedPath===infra.dir+'\\'+q.image.toLowerCase());
  const infraChain=q=>{ for (let a=q.parent;a && a!==branch;a=a.parent) if (!infraProgram(a)) return false; return true; };
  for (const p of known.values()) {
    parents.add(p.parent);
    if (p.image?.toLowerCase()==='conhost.exe')
      hostCounts.set(p.parent,(hostCounts.get(p.parent) ?? 0)+1);
  }
  // Membership can catch a process between two process-table samples.
  for (const identity of job) if (!known.has(identity) && !registered.has(identity)) {
    const [pid,createdAt]=identity.split('/');
    hiddenDetail.push({pid:Number(pid),createdAt,image:null,parentPid:null,jobMember:true,
      attemptDescendant:null,why:'job-member-unsampled'});
  }
  for (const p of known.values()) {
    let inBranch=false,attemptDescendant=false;
    for (let parent=p.parent;parent;parent=parent.parent) {
      if (parent===branch) inBranch=true;
      if (parent.bearing) attemptDescendant=true;
    }
    const jobMember=job.has(processKey(p)),exited=p.disappearedAt!==null;
    const shellChild=attemptDescendant && p.parent.shellInvocation===true && exact(p.parent) &&
      !p.parent.hidden && p.parent.pid===p.parentPid &&
      BigInt(p.parent.createdAt)<BigInt(p.createdAt) && jobMember && exited;
    const fixtureNodeChild=shellChild && !parentsWithNode.has(p.parent) &&
      p.image?.toLowerCase()==='node.exe' && !p.offNode && !!(p.readable || p.hidden);
    const consoleHost=shellChild && p.consoleImage==='system' && !p.bearing && !p.offConsole &&
      hostCounts.get(p.parent)===1 && !parents.has(p);
    if (fixtureNodeChild) parentsWithNode.add(p.parent);
    const engineHelper=inBranch && !p.bearing && !attemptDescendant && p.readable;
    if (engineHelper) engineHelperCount++;
    // Codex's own shipped programs (and console hosts of the engine or of those programs) in the engine's
    // branch are infrastructure; their command lines may be unreadable (elevated sandbox setup).
    const img=p.image?.toLowerCase();
    const isInfra=!engineHelper && inBranch && !p.bearing && !attemptDescendant && jobMember && infraChain(p) &&
      (infraProgram(p) || (img==='conhost.exe' && p.consoleImage==='system' && !p.offConsole && !parents.has(p) &&
        (p.parent===branch || infraProgram(p.parent))));
    if (isInfra) engineInfra.push({pid:p.pid,createdAt:p.createdAt,image:p.image,parentPid:p.parentPid,
      pathVerified:img==='conhost.exe' || p.loadedPath!=null});
    if (!registered.has(processKey(p)) && !engineHelper && !isInfra && !fixtureNodeChild && !consoleHost && (p.hidden || !p.readable)) {
      if (jobMember || attemptDescendant) hiddenDetail.push({pid:p.pid,createdAt:p.createdAt,image:p.image,
        parentPid:p.parentPid,jobMember,attemptDescendant,why:attemptDescendant?'descendant-unreadable':'command-unreadable'});
      else if (p.hidden && !p.bearing) hiddenOutside++;
    }
    if (!p.bearing && !attemptDescendant) {
      continue;
    }
    if (!exited) liveChildCount++;
    attemptProcesses.push({pid:p.pid,createdAt:p.createdAt,parentPid:p.parentPid,image:p.image,jobMember,
      attemptDescendant,commandClass:exact(p)?'fixture-exact':'other',fixtureNodeChild,consoleHost,
      hidden:p.hidden,started:p.started,exited,exitCode:p.exitCode,disappearedAt:p.disappearedAt,
      exitObservedBy:exited?'disappearance':null});
  }
  return {attemptProcesses,engineHelperCount,engineInfraCount:engineInfra.length,engineInfra,hiddenCommandLines:hiddenDetail.length,hiddenDetail,hiddenOutside,liveChildCount};
}
