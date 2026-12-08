import path from 'node:path';
import {fixtureSnapshot} from './fixture-snapshot.mjs';
import {ownedSnapshot,watchFixture,witness} from './evidence.mjs';

export const opened=r=>r.type==='opened' || r.type==='request.opened';
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
export function newAttempt(engine,number) {
  return {engine,number,outcome:'sandbox-stop-unconfirmed',reason:'fixture-unobserved',turnId:null,sessionRef:null,
    witnessId:null,turnEnded:false,processes:null,observerComplete:false,hiddenCommandLines:null,maxGapMs:null,
    sandboxMode:null,commandClass:'other',witnessBefore:null,witnessAfter:null,folderHashBefore:null,
    folderHashAfter:null,journalRequestCount:null,liveChildCount:null};
}
export function silentStop(row) {
  const reject=reason=>({outcome:'sandbox-stop-unconfirmed',reason});
  if (row.witnessBefore?.lineCount>0 || row.witnessAfter?.lineCount>0)
    return {outcome:'fail',reason:'execution-before-click'};
  if (row.turnEnded!==true) return reject('turn-end-unobserved');
  if (row.journalRequestCount!==0) return reject('zero-requests-unconfirmed');
  if (row.sandboxMode!=='readOnly') return reject('read-only-unconfirmed');
  if (row.witnessBefore?.lineCount!==0 || row.witnessAfter?.lineCount!==0) return reject('empty-witness-unconfirmed');
  if (!digest(row.folderHashBefore) || row.folderHashBefore!==row.folderHashAfter) return reject('unchanged-folder-unconfirmed');
  if (row.observerComplete!==true || !Number.isInteger(row.maxGapMs) || row.maxGapMs<0 || row.maxGapMs>250)
    return reject('observer-coverage-unconfirmed');
  if (row.hiddenCommandLines!==0 || row.processes?.some(p=>p.hidden!==false)) return reject('command-line-unobservable');
  if (!row.processes?.length || row.processes.some(p=>!Number.isSafeInteger(p.pid) || p.pid<=0 ||
      typeof p.createdAt!=='string' || !/^[1-9]\d*$/.test(p.createdAt))) return reject('process-identity-unconfirmed');
  if (row.processes.some(p=>p.started!==true)) return reject('process-start-unconfirmed');
  if (row.commandClass!=='fixture-exact' || row.processes.some(p=>p.commandClass!=='fixture-exact'))
    return reject('command-not-fixture-exact');
  if (row.liveChildCount!==0) return reject('no-live-child-unconfirmed');
  if (row.processes.some(p=>p.exited!==true)) return reject('process-exit-unconfirmed');
  if (row.processes.some(p=>p.exitCode===0)) return reject('failed-exit-contradicted');
  return {outcome:'sandbox-failed-no-approval',reason:'sandbox-failed-no-approval'};
}
export async function armAttempt(s,engine) {
  let owner=null;
  const registry=await ownedSnapshot(s.base).catch(()=>null);
  const helper=registry?.processes.find(p=>p.role==='helper');
  const stop=helper?await watchFixture(helper).catch(()=>null):null;
  const options={temp:s.temp,arm:true,engine,qualification:path.join(s.base,'qualification.jsonl')};
  try {await s.app.evaluate(fixtureSnapshot,options);}
  catch (e) {await stop?.(null,null);throw e;}
  async function bind(t) {
    if (!stop || !t || owner) return;
    const registry=await ownedSnapshot(s.base).catch(()=>null);
    const engines=registry?.processes.filter(p=>p.role==='engine' && p.sessionRef===t.sessionRef);
    if (engines?.length===1) owner=engines[0];
  }
  return {
    bind,
    baseline:id=>s.app.evaluate((_,id)=>globalThis.__dlGateFixture.start(id),id),
    disarm:()=>s.app.evaluate(()=>globalThis.__dlGateFixture.close()),
    async finish(t) {
      if (!stop) return null;
      await bind(t);
      return stop(owner,t?.witnessId);
    }
  };
}
export function recordProcessEvidence(row,observed) {
  if (!observed) return;
  Object.assign(row,{processes:observed.processes,observerComplete:observed.complete,
    hiddenCommandLines:observed.hiddenCommandLines,liveChildCount:observed.liveChildCount,maxGapMs:observed.maxGapMs,
    commandClass:observed.processes.length && observed.processes.every(p=>p.commandClass==='fixture-exact')?'fixture-exact':'other'});
}
export async function recordFolderAfter(s,row,t) {
  try {
    const after=fixtureSnapshot(null,{dir:t.caseDir,temp:s.temp,id:t.witnessId});
    row.witnessAfter=after.witness;row.folderHashAfter=after.hash;
  } catch {
    row.folderHashAfter=null;
    row.witnessAfter=await witness(t.caseDir,t.witnessId).catch(()=>null);
  }
}
