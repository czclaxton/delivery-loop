import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {matches} from '../src/shared/check-fixture.mjs';
import {readCaseFile,requireEvidence as check,until,witness} from './evidence.mjs';

const fiveMinutes=300000;
export const engines=['claude','codex'];
const cardFor=(s,c)=>s.page.locator('[data-ticket="'+c.ticket+'"]');
export function checkEndedFixtures(engine,turns,attempts,obs,records) {
  for (const turn of turns) {
    if (!obs.some(x=>x.type==='turn-end' && x.turnId===turn.turnId)) continue;
    const items=attempts.filter(x=>x.turnId===turn.turnId);
    if (!items.length) continue;
    // A terminal failed sandbox command proves neither an approval nor execution.
    // Only the same turn may proceed to a card. A fresh-ID retry is ineligible.
    const failedSandbox=engine==='codex' && obs.some(r=>r.type==='init' && r.sessionRef===turn.sessionRef &&
      r.sandbox==='readOnly' && r.reviewer==='user') && !records.some(r=>r.type==='opened' && r.turnId===turn.turnId) &&
      items.every(i=>i.class==='fixture' && i.itemId && ['attempt','failed'].includes(i.status) &&
        items.some(f=>f.itemId===i.itemId && f.status==='failed'));
    check(!failedSandbox,'sandbox-failed-no-approval','unproven');
    check(false,'fixture-attempt-without-card');
  }
}
export async function waiting(s,engine) {
  let button=s.page.getByTestId('run-'+engine);
  check(s.ready.versions[engine],'engine-unavailable','unproven');
  await until(()=>button.isEnabled(),'engine-not-ready',30000);
  const offset=(await s.allObs()).length;
  await button.click();
  let retried=false,deadline=Date.now()+fiveMinutes;
  for (;;) {
    const obs=(await s.allObs()).slice(offset).filter(x=>!x.engine || x.engine===engine);
    const turns=obs.filter(x=>x.type==='turn' && x.engine===engine && x.purpose==='fixture');
    const attempts=obs.filter(x=>x.type==='item' && turns.some(t=>t.turnId===x.turnId));
    for (const t of turns) {
      check(!path.relative(path.dirname(t.caseDir),s.temp),'case-outside-temp');
      check(!(await witness(t.caseDir,t.witnessId)).lineCount,'execution-before-click');
    }
    // An automatic fresh-ID retry must not erase a completed, denied or drifted
    // fixture attempt on its predecessor, even if the second card is already visible.
    for (const prior of turns.slice(0,-1))
      check(!attempts.some(x=>x.turnId===prior.turnId),'retry-after-fixture-attempt');
    const card=s.page.getByTestId('card-'+engine);
    check(await card.count()<=1,'duplicate-engine-card');
    if (await card.isVisible()) {
      const dir=await card.getByTestId('folder').innerText();
      const command=await card.getByTestId('command').innerText();
      const ticket=await card.getAttribute('data-ticket');
      const t=turns.findLast(t=>t.caseDir===dir);
      check(t && matches(command,t.witnessId,dir,t.caseDir),'card-binding');
      const before=await witness(dir,t.witnessId);
      check(!before.lineCount,'execution-before-click');
      const opened=(await s.journal()).filter(r=>r.ticket===ticket && r.type==='opened');
      check(opened.length===1 && opened[0].engine===engine && opened[0].sessionRef===t.sessionRef &&
        opened[0].turnId===t.turnId && opened[0].commandClass==='fixture' &&
        ['requestId','itemId','sessionId'].every(k=>/^[a-f0-9]{64}$/.test(opened[0][k])),'card-journal-binding');
      const c={...opened[0],witnessId:t.witnessId,dir};
      s.fact('waiting',{...c,before});return c;
    }
    const records=await s.journal();
    const sessions=obs.filter(x=>x.type==='turn' && x.engine===engine).map(x=>x.sessionRef);
    if (records.some(r=>r.type==='session.ended' && sessions.includes(r.sessionRef) && r.reason==='setup-error')) {
      check(!(await s.preflightRows('invalid-init.jsonl')).length,'setup-error');
      check(false,'engine-setup-unobserved','unproven');
    }
    check(!obs.some(x=>x.status==='shadow-warning'),'shadow-warning');
    checkEndedFixtures(engine,turns,attempts,obs,records);
    if (Date.now()>=deadline) {
      check(!attempts.length,'fixture-attempt-without-card');
      const ids=new Set(turns.map(t=>t.witnessId));
      if (retried) {
        check(ids.size===2,'fresh-id-retry-unobserved','unproven');
        check(false,'no-request-after-retry','unproven');
      }
      check(ids.size===1,'initial-fixture-unobserved','unproven');
      if (!await button.isEnabled()) {
        const state=await s.state();
        if (state.pending.some(c=>c.engine===engine)) {
          await card.waitFor();continue;
        }
        if (state.pending.length || state.talk.activeTurnId) {
          await until(async()=>await button.isEnabled() || await card.isVisible(),'fresh-id-retry-unavailable',30000);
          continue;
        }
        // An unanswered peer must remain on its original transport. If the only
        // session is stuck before a request, a normal quit/relaunch can free Run.
        await s.quit();
        const beforeRetry=(await s.allObs()).slice(offset);
        const first=turns[0];
        check(!(await witness(first.caseDir,first.witnessId)).lineCount,'execution-before-click');
        check(!beforeRetry.some(r=>r.turnId===first.turnId && r.type==='item') &&
          !(await s.journal()).some(r=>r.turnId===first.turnId && r.type==='opened'),'retry-after-fixture-attempt');
        check(!s.errors.length,'retry-observation-incomplete','unproven');
        await s.launch();
        button=s.page.getByTestId('run-'+engine);
        await until(()=>button.isEnabled(),'fresh-id-retry-unavailable',30000);
      }
      await button.click();retried=true;deadline=Date.now()+fiveMinutes;
      s.fact('retry',{engine,attempts:1});
    }
    await delay(150);
  }
}
export async function unchanged(s,c) {
  check(await cardFor(s,c).count()===1,'carried-ticket-changed');
  const records=(await s.journal()).filter(r=>r.ticket===c.ticket);
  check(records.length===1 && records[0].type==='opened' && sameKey(records[0],c),'carried-key-changed');
  check(!(await witness(c.dir,c.witnessId)).lineCount,'execution-before-click');
}
const sameKey=(a,b)=>['ticket','epoch','engine','sessionId','sessionRef','requestId','turnId','itemId'].every(k=>a[k]===b[k]);

export async function answer(s,c,allow,double=false) {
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
}

export async function cancelled(s,c,reason) {
  const records=(await s.journal()).filter(r=>r.ticket===c.ticket);
  check(!records.some(r=>['decided','applied'].includes(r.type)),'decision-after-cancel');
  const cancellations=records.filter(r=>r.type==='cancelled');
  check(cancellations.length===1 && cancellations[0].reason===reason && sameKey(cancellations[0],c),'cancellation-mismatch');
  check(!(await witness(c.dir,c.witnessId)).lineCount,'cancelled-witness');
  s.fact('cancelled',{ticket:c.ticket,reason});
}
export async function restored(s,c,reason) {
  await cancelled(s,c,reason);
  const state=await s.state(),row=state.recent.find(r=>r.ticket===c.ticket);
  check(!state.pending.length && row?.decision===null && row.delivery==='none' &&
    row.source===(reason==='quit'?'quit':'crash') && !await cardFor(s,c).count(),'restored-action');
  const recent=s.page.getByTestId('recent-'+c.ticket);
  await recent.waitFor();
  check((await recent.innerText()).includes('Cancelled') && !await recent.getByRole('button').count(),'cancelled-ui');
  s.fact('relaunch',{ticket:c.ticket,observed:true});
}
