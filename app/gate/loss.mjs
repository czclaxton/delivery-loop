import path from 'node:path';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {alive} from './packaged.mjs';
import {observe,observeOwned,injectKill,requireEvidence as check,same,until,witness} from './evidence.mjs';
import {answer,cancelled,restored,unchanged,waiting} from './cards.mjs';

function descendants(rows,target) {
  const branch=[target];
  for (let i=0;i<branch.length;i++) for (const row of rows) {
    if (branch[i].pid===row.parentPid && BigInt(branch[i].createdAt)<=BigInt(row.createdAt) &&
        !branch.some(p=>same(p,row))) branch.push(row);
  }
  return branch;
}
async function gone(s,pre,old) {
  const {target}=pre;
  const branch=target.role==='engine'?descendants(pre.survivors,target):
    pre.survivors.filter(p=>target.role==='main' || p.role!=='main');
  s.fact('kill',{epoch:pre.epoch,killRole:target.role,processes:branch});
  for (const p of pre.survivors) if (!old.processes.some(r=>same(r,p))) old.processes.push(p);
  const snapshot={epoch:pre.epoch,processes:branch};
  const deadline=pre.killStarted+15000;
  for (;;) {
    const started=Date.now();
    const now=await observeOwned(snapshot);
    const elapsedMs=Date.now()-pre.killStarted;
    s.fact('branch',{elapsedMs,survivors:now.survivors,inaccessible:now.inaccessible});
    if (started>=deadline && now.survivors.length) check(false,'branch-survived-deadline');
    if (!now.survivors.length && !now.inaccessible.length) {
      check(elapsedMs<=15000,'branch-deadline-unobserved','unproven');
      check(!pre.inaccessible.length,'kill-observation-incomplete','unproven');
      return;
    }
    if (started>=deadline) check(false,'identity-unobservable','unproven');
    await delay(100);
  }
}
export function replacementReady(obs,journal,oldEpoch) {
  const end=obs.find(r=>r.type==='job-end' && r.epoch===oldEpoch);
  if (!end) return false;
  check(end.handleClosed && end.activeProcesses===0,'old-job-unverified');
  const replacement=obs.slice(obs.indexOf(end)+1).find(r=>r.type==='ready' && r.epoch && r.epoch!==oldEpoch);
  if (!replacement) return false;
  check(journal.some(r=>r.type==='helper-crash' && r.epoch===oldEpoch) &&
    journal.some(r=>r.type==='helper-replaced' && r.epoch===replacement.epoch && r.previousEpoch===oldEpoch),
    'helper-replacement-unjournalled');
  return true;
}
export async function kill(s,role,sessionRef,start=false) {
  const old=await s.snapshot();
  const target=old.processes.find(p=>p.role===role && (!sessionRef || p.sessionRef===sessionRef));
  check(target,'kill-target-unobserved','unproven');
  const evidenceFile=path.join(s.evidence,'before-kill-'+randomUUID()+'.json');
  await s.checkpoint();
  let pre;
  if (start) {
    const readyFile=path.join(s.evidence,'observer-armed.json');
    const result=observe({mode:'inject-start',snapshot:old,target,evidenceFile,readyFile,
      registry:path.join(s.base,'records/v1/runtime/processes.json')});
    // Keep rejection handled even if the renderer never lets the driver click.
    result.catch(()=>{});
    await until(()=>fs.stat(readyFile).catch(()=>false),'observer-not-armed',12000);
    await s.page.getByTestId('run-claude').click();
    pre=await result;
  } else pre=await injectKill(old,target,evidenceFile);
  await gone(s,pre,old);
  if (start) {
    const started=pre.survivors.filter(p=>p.role==='engine');
    const obs=await s.obs();
    check(started.length && !obs.some(x=>x.type==='init' && started.some(p=>p.sessionRef===x.sessionRef)),
      'engine-start-window-missed','unproven');
    for (const engine of started) {
      const turn=obs.find(x=>x.type==='turn' && x.sessionRef===engine.sessionRef);
      check(turn && !path.relative(s.temp,path.dirname(turn.caseDir)),'start-turn-unobserved','unproven');
      const after=await witness(turn.caseDir,turn.witnessId ?? '');
      s.fact('engine-start',{sessionRef:engine.sessionRef,turnId:turn.turnId,processes:[engine],after});
      check(!after.lineCount,'killed-witness');
    }
  }
  if (role==='helper') {
    await until(async()=>replacementReady(await s.obs(),await s.journal(),old.epoch),
      'replacement-ready-unobserved',180000);
  }
  if (role==='main') {
    await until(()=>!alive(s.app),'main-exit-unobserved',3000);
    s.exited=true;s.exitAt=Date.now();s.lastEpoch=old.epoch;
    await s.outside(0);await s.audit();
  }
}
export async function loss(s,variant) {
  if (variant==='start') {
    await kill(s,'helper',undefined,true);return;
  }
  const c=await waiting(s,variant==='engine'?'codex':'claude');
  const other=variant==='engine'?await waiting(s,'claude'):null;
  await unchanged(s,c);
  await kill(s,variant,variant==='engine'?c.sessionRef:undefined);
  check(!(await witness(c.dir,c.witnessId)).lineCount,'killed-witness');
  if (variant==='main') {
    await s.witnessAt(c,0);
    await s.verifyLaunch();
    await restored(s,c,'unclean-exit');
    check((await s.journal()).some(r=>r.type==='recovered' && r.epoch===c.epoch),'main-loss-unreconciled');
  } else {
    await until(async()=>(await s.journal()).some(r=>r.ticket===c.ticket && r.type==='cancelled'),'loss-not-reconciled',15000);
    await cancelled(s,c,variant==='helper'?'helper-crash':'engine-crash');
    if (other) await answer(s,other,true);
  }
}
export async function carried(s,engine) {
  const c=await waiting(s,engine);
  await s.closeWindow();check(!await s.visible(),'close-did-not-hide');
  await s.reopen();await unchanged(s,c);
  s.fact('carry',{...c,visible:true});
  await s.quit(c);
  await cancelled(s,c,'quit');
  await s.witnessAt(c,30);await s.outside(30);
  await s.verifyLaunch();await restored(s,c,'quit');
}
