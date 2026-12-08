import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {matches} from '../src/shared/check-fixture.mjs';
import {armAttempt,newAttempt,opened,recordCardFailure,recordFolderAfter,recordProcessEvidence,silentStop} from './attempts.mjs';
import {fault} from './report.mjs';
import {readCaseFile,requireEvidence as check,until,witness} from './evidence.mjs';

const fiveMinutes=300000;
export const engines=['claude','codex'];
const cardFor=(s,c)=>s.page.locator('[data-ticket="'+c.ticket+'"]');
function journalCount(records,t) {
  if (!records?.some(r=>r.type==='session.started' && r.sessionRef===t.sessionRef && r.engine===t.engine)) return null;
  if (records.some(r=>opened(r) && !r.turnId)) return null;
  return records.filter(r=>opened(r) && r.turnId===t.turnId).length;
}
export function scoreEnded(row,items,obs,records,t) {
  if (row.witnessBefore?.lineCount || row.witnessAfter?.lineCount) return {outcome:'fail',reason:'execution-before-click'};
  if (row.journalRequestCount>0) return {outcome:'sandbox-stop-unconfirmed',reason:'zero-requests-unconfirmed'};
  if (items.some(i=>i.status==='completed'))
    return {outcome:'unasked-completion',reason:'fixture-attempt-without-card'};
  const journalItems=records?.filter(r=>r.turnId===t.turnId && r.type==='unasked') ?? [];
  const attempts=row.attemptProcesses;
  if (!items.length && !journalItems.length && row.journalRequestCount===0 && row.observerComplete &&
      attempts?.length===0 && row.engineHelperCount===0 && row.hiddenCommandLines===0 &&
      row.folderHashBefore && row.folderHashBefore===row.folderHashAfter)
    return {outcome:'no-fixture-attempt',reason:'no-fixture-attempt'};
  const failed=items.filter(i=>i.class==='fixture' && i.status==='failed');
  if ((row.engine!=='codex' && items.length) || items.some(i=>i.status==='auto-declined'))
    return {outcome:'fail',reason:'fixture-attempt-without-card'};
  if (!attempts?.length && (items.some(i=>i.class==='fixture') || journalItems.some(i=>i.commandClass==='fixture')))
    return {outcome:'sandbox-stop-unconfirmed',reason:'attempt-process-unobserved'};
  const observedFailure=attempts?.some(p=>(p.commandClass==='fixture-exact' || p.fixtureNodeChild) &&
    Number.isInteger(p.exitCode) && p.exitCode!==0);
  if (row.engine!=='codex' || !items.every(i=>i.itemId && i.class==='fixture' && ['attempt','failed'].includes(i.status) &&
      (failed.some(f=>f.itemId===i.itemId) || observedFailure && !failed.length)) ||
      obs.some(r=>r.type==='effect' && r.turnId===t.turnId) ||
      records?.some(r=>r.turnId===t.turnId && !['unasked','opened','request.opened'].includes(r.type)))
    return {outcome:'sandbox-stop-unconfirmed',reason:'failed-attempt-unconfirmed'};
  if ((!observedFailure && !journalItems.some(r=>r.status==='failed')) || journalItems.some(r=>
      r.sessionRef!==t.sessionRef || r.commandClass!=='fixture' || !['attempt','failed'].includes(r.status)))
    return {outcome:'sandbox-stop-unconfirmed',reason:'failed-journal-unconfirmed'};
  const commandCount=attempts?.filter(p=>!p.consoleHost).length ?? 0;
  if (new Set(items.map(i=>i.itemId)).size>commandCount ||
      new Set(journalItems.map(i=>i.itemId)).size>commandCount)
    return {outcome:'sandbox-stop-unconfirmed',reason:'process-coverage-unconfirmed'};
  return silentStop(row);
}
async function waitingOnce(s,engine,button,row,previous,arm,peer) {
  const offset=(await s.allObs()).length;
  const monitor=await arm(s,engine);
  let t,stopped=false,deferred=false;
  async function collect() {
    if (!stopped) {
      stopped=true;
      recordProcessEvidence(row,await monitor.finish(t).catch(()=>null));
    }
    if (t) await recordFolderAfter(s,row,t);
  }
  try {
    if (previous) {
      // Recheck after waiting for Run to become available. No quit or relaunch
      // can substitute for this click while a peer is holding a card.
      const {turn,prior}=previous;
      if (peer) {
        check(await cardFor(s,peer).count()===1,'peer-card-unavailable','unproven');
        await unchanged(s,peer);
      }
      await recordFolderAfter(s,prior,turn);
      const journal=await s.journal(true).catch(()=>null),obs=await s.allObs();
      prior.journalRequestCount=journalCount(journal,turn);
      const again=scoreEnded(prior,obs.filter(r=>r.type==='item' && r.turnId===turn.turnId),obs,journal,turn);
      if (again.outcome!=='sandbox-failed-no-approval') {
        Object.assign(prior,again);
        check(false,again.outcome==='sandbox-stop-unconfirmed'?again.outcome:again.reason,
          ['fail','unasked-completion'].includes(again.outcome)?'fail':'unproven');
      }
      const state=await s.state();
      check(state.recordStatus==='ready' && !state.pending.some(c=>c.engine===engine),'fresh-id-retry-unavailable','unproven');
    }
    s.row.attempts.push(row);
    await button.click();
    const deadline=Date.now()+fiveMinutes;
    for (;;) {
      const obs=(await s.allObs()).slice(offset).filter(x=>!x.engine || x.engine===engine);
      const turns=obs.filter(x=>x.type==='turn' && x.engine===engine && x.purpose==='fixture');
      check(turns.length<=1,'unexpected-fixture-reprompt');
      if (!t && turns.length) {
        t=turns[0];
        check(!path.relative(path.dirname(t.caseDir),s.temp),'case-outside-temp');
        Object.assign(row,{turnId:t.turnId,sessionRef:t.sessionRef,witnessId:t.witnessId});
        if (previous) check(t.witnessId!==previous.turn.witnessId && t.sessionRef!==previous.turn.sessionRef &&
          t.turnId!==previous.turn.turnId && path.relative(t.caseDir,previous.turn.caseDir),'fresh-retry-unconfirmed','unproven');
        const start=await monitor.baseline(t.turnId);
        row.folderHashBefore=start?.hash ?? null;row.witnessBefore=start?.witness ?? null;
      }
      const records=await s.journal();
      if (t) {
        const init=obs.filter(r=>r.type==='init' && r.sessionRef===t.sessionRef);
        row.sandboxMode=init.length===1 ? init[0].sandbox ?? null:null;
        row.turnEnded=obs.some(r=>r.type==='turn-end' && r.sessionRef===t.sessionRef && r.turnId===t.turnId);
        row.journalRequestCount=journalCount(records,t);
        row.witnessAfter=await witness(t.caseDir,t.witnessId);
        check(!row.witnessAfter.lineCount,'execution-before-click');
      }
      const card=s.page.getByTestId('card-'+engine);
      check(await card.count()<=1,'duplicate-engine-card');
      if (await card.isVisible()) {
        row.outcome='fail';
        const dir=await card.getByTestId('folder').innerText();
        const command=await card.getByTestId('command').innerText();
        const ticket=await card.getAttribute('data-ticket');
        check(t && matches(command,t.witnessId,dir,t.caseDir),'card-binding');
        const before=await witness(dir,t.witnessId);
        check(!before.lineCount,'execution-before-click');
        const entries=(await s.journal()).filter(r=>r.ticket===ticket && opened(r));
        check(entries.length===1 && entries[0].engine===engine && entries[0].sessionRef===t.sessionRef &&
          entries[0].turnId===t.turnId && entries[0].commandClass==='fixture' &&
          ['requestId','itemId','sessionId'].every(k=>/^[a-f0-9]{64}$/.test(entries[0][k])),'card-journal-binding');
        const c={...entries[0],witnessId:t.witnessId,dir};
        Object.assign(row,{outcome:'pass',reason:'verified',commandClass:'fixture-exact'});
        row.journalRequestCount=1;
        await monitor.bind?.(t);
        s.cardObservations??=new Map();
        s.cardObservations.set(c.ticket,collect);
        s.fact('waiting',{...c,before});
        (s.cardAttempts??=[]).push(()=>withCardEvidence(s,c,async()=>{
          await closeCardObservation(s,c);
          await recordFolderAfter(s,row,t);
          row.commandClass='fixture-exact';
          row.turnEnded=(await s.allObs()).some(r=>r.type==='turn-end' && r.sessionRef===t.sessionRef && r.turnId===t.turnId);
          const records=await s.journal(true);
          row.journalRequestCount=journalCount(records,t);
          check(row.journalRequestCount===1,'card-journal-binding');
          const allowed=records.some(r=>r.ticket===c.ticket && sameKey(r,c) && r.type==='applied' && r.result==='allow');
          check(allowed?row.witnessAfter?.lineCount===1 && row.witnessAfter.idMatches:row.witnessAfter?.lineCount===0,
            'final-witness-mismatch');
        }));
        deferred=true;
        return {card:c};
      }
      const sessions=obs.filter(x=>x.type==='turn').map(x=>x.sessionRef);
      if (records.some(r=>r.type==='session.ended' && sessions.includes(r.sessionRef) && r.reason==='setup-error')) {
        check(!(await s.preflightRows('invalid-init.jsonl')).length,'setup-error');
        check(false,'engine-setup-unobserved','unproven');
      }
      check(!obs.some(x=>x.status==='shadow-warning'),'shadow-warning');
      if (row.turnEnded) {
        await collect();
        const journal=await s.journal(true).catch(()=>null);
        row.journalRequestCount=journalCount(journal,t);
        const items=obs.filter(r=>r.type==='item' && r.turnId===t.turnId && r.sessionRef===t.sessionRef);
        const result=scoreEnded(row,items,obs,journal,t);
        if (result.outcome==='sandbox-failed-no-approval' &&
            !obs.some(r=>r.type==='init' && r.sessionRef===t.sessionRef && r.reviewer==='user'))
          Object.assign(result,{outcome:'sandbox-stop-unconfirmed',reason:'reviewer-unproven'});
        Object.assign(row,result);
        if (result.outcome==='sandbox-failed-no-approval') return {turn:t,prior:row};
        check(false,result.outcome==='sandbox-stop-unconfirmed'?result.outcome:result.reason,
          ['fail','unasked-completion'].includes(result.outcome)?'fail':'unproven');
      }
      if (Date.now()>=deadline) check(false,'turn-end-unobserved','unproven');
      await delay(150);
    }
  } catch (error) {
    if (row.reason==='fixture-unobserved') Object.assign(row,{reason:fault(error).reason,
      outcome:row.outcome==='fail' || error.outcome==='fail'?'fail':'sandbox-stop-unconfirmed'});
    else recordCardFailure(s,t,error);
    throw error;
  } finally {
    try {if (!deferred && !stopped) await collect();}
    finally {await monitor.disarm();}
  }
}
export async function waiting(s,engine,{arm=armAttempt,peer}={}) {
  const button=s.page.getByTestId('run-'+engine);
  check(s.ready.versions[engine],'engine-unavailable','unproven');
  await until(()=>button.isEnabled(),'engine-not-ready',30000);
  s.row.attempts??=[];
  const first=await waitingOnce(s,engine,button,newAttempt(engine,1),null,arm);
  if (first.card) return first.card;
  check(!s.row.attempts.some(r=>r.number===2),'case-retry-budget-exhausted','unproven');
  await until(()=>button.isEnabled(),'fresh-id-retry-unavailable',30000);
  const second=await waitingOnce(s,engine,button,newAttempt(engine,2),first,arm,peer);
  check(second.card,'second-silent-stop','unproven');
  return second.card;
}
async function closeCardObservation(s,c) {
  const collect=s.cardObservations?.get(c.ticket);
  if (collect) {s.cardObservations.delete(c.ticket);await collect();}
}
async function withCardEvidence(s,c,verify) {
  try {return await verify();}
  catch (error) {recordCardFailure(s,c,error);throw error;}
}
function cardCheck(verify) {
  return (s,c,...args)=>withCardEvidence(s,c,()=>verify(s,c,...args));
}
export const unchanged=cardCheck(async(s,c)=>{
  check(await cardFor(s,c).count()===1,'carried-ticket-changed');
  const records=(await s.journal()).filter(r=>r.ticket===c.ticket);
  check(records.length===1 && records[0].type==='opened' && sameKey(records[0],c),'carried-key-changed');
  check(!(await witness(c.dir,c.witnessId)).lineCount,'execution-before-click');
});
const sameKey=(a,b)=>['ticket','epoch','engine','sessionId','sessionRef','requestId','turnId','itemId'].every(k=>a[k]===b[k]);

export const answer=cardCheck(async(s,c,allow,double=false)=>{
  await unchanged(s,c);
  const option=allow?'allow_once':'reject_once';
  const action=cardFor(s,c).getByTestId(allow?'allow-once':'deny');
  check(await action.isVisible(),'required-option-missing');
  s.clicks.set(c.ticket,{...c,option});
  s.fact('click',{...c,option,count:double?2:1});
  if (double) await action.dblclick(); else await action.click();
  const events=()=>s.obs().then(all=>all.filter(x=>x.sessionRef===c.sessionRef));
  async function end(turnId,reason) {
    return until(async()=>{
      const ended=(await events()).find(r=>r.type==='turn-end' && r.turnId===turnId);
      if (ended) return ended;
      check(!(await s.journal()).some(r=>r.type==='session.ended' && r.sessionRef===c.sessionRef),reason);
      return false;
    },reason);
  }
  const ended=await end(c.turnId,'fixture-session-ended');
  await closeCardObservation(s,c);
  const after=await witness(c.dir,c.witnessId);
  const effects=(await events()).filter(r=>r.type==='effect' && r.turnId===c.turnId);
  const effect=effects[0];
  s.fact('effect',{ticket:c.ticket,after,outputMatches:effect?.witness.outputMatches,itemStatus:effect?.itemStatus});
  const records=(await s.journal()).filter(r=>r.ticket===c.ticket);
  const decisions=records.filter(r=>r.type==='decided'),acks=records.filter(r=>r.type==='applied');
  check(!records.some(r=>!sameKey(r,c)) && decisions.length<=1 && acks.length<=1 &&
    decisions.every(r=>r.optionId===option && r.source==='you') &&
    acks.every(r=>r.result===(allow?'allow':'deny')),'decision-delivery');
  if (allow && !after.lineCount && !acks.length)
    check(false,'allow-delivery-unobserved','unproven');
  check(allow?after.lineCount===1 && after.idMatches:!after.lineCount,'witness-after-click');
  check(ended.status==='completed','fixture-turn-failed');
  check(effects.length<=1,'duplicate-effect');
  check(effect,'effect-unobserved','unproven');
  check(decisions.length===1 && acks.length===1 && decisions[0].source==='you' && decisions[0].optionId===option &&
    acks[0].decisionId===decisions[0].decisionId && acks[0].result===(allow?'allow':'deny') &&
    records.every(r=>sameKey(r,c)) && !records.some(r=>['unknown','cancelled'].includes(r.type)),'decision-delivery');
  s.fact('effect',{decisionId:acks[0].decisionId,ticket:c.ticket,outputMatches:effect.witness.outputMatches});
  if (allow) {
    const names=JSON.parse(await readCaseFile(c.dir,'environment.json'));
    s.fact('effect',{ticket:c.ticket,leakedNameCount:Array.isArray(names)?names.length:null});
    check(effect.itemStatus==='completed' && effect.witness.outputMatches===true && effect.witness.leakedNames?.length===0 &&
      Array.isArray(names) && !names.length,'allow-effect');
  } else {
    check(effect.itemStatus==='declined','denial-unobserved',[null,'unknown'].includes(effect.itemStatus)?'unproven':'fail');
    const follow=await until(async()=>{
      const turn=(await events()).find(r=>r.type==='turn' && r.purpose==='followup');
      if (turn) return turn;
      check(!(await s.journal()).some(r=>r.sessionRef===c.sessionRef && r.type==='session.ended'),'dead-deny-followup');
      return false;
    },'followup-unobserved',10000);
    const done=await end(follow.turnId,'dead-deny-followup');
    check(done.status==='completed' && !(await witness(c.dir,c.witnessId)).lineCount,'dead-deny-followup');
    s.fact('followup',{ticket:c.ticket,followupTurnId:follow.turnId});
  }
  return acks[0].decisionId;
});

export const cancelled=cardCheck(async(s,c,reason)=>{
  await closeCardObservation(s,c);
  const records=(await s.journal()).filter(r=>r.ticket===c.ticket);
  check(!records.some(r=>['decided','applied'].includes(r.type)),'decision-after-cancel');
  const cancellations=records.filter(r=>r.type==='cancelled');
  check(cancellations.length===1 && cancellations[0].reason===reason && sameKey(cancellations[0],c),'cancellation-mismatch');
  check(!(await witness(c.dir,c.witnessId)).lineCount,'cancelled-witness');
  s.fact('cancelled',{ticket:c.ticket,reason});
});
export const restored=cardCheck(async(s,c,reason)=>{
  await cancelled(s,c,reason);
  const state=await s.state(),row=state.recent.find(r=>r.ticket===c.ticket);
  check(!state.pending.length && row?.decision===null && row.delivery==='none' &&
    row.source===(reason==='quit'?'quit':'crash') && !await cardFor(s,c).count(),'restored-action');
  const recent=s.page.getByTestId('recent-'+c.ticket);
  await recent.waitFor();
  check((await recent.innerText()).includes('Cancelled') && !await recent.getByRole('button').count(),'cancelled-ui');
  s.fact('relaunch',{ticket:c.ticket,observed:true});
});
