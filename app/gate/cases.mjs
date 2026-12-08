import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fuses,observeOwned,requireEvidence as check,same,until} from './evidence.mjs';
import {worst} from './report.mjs';
import {readControl} from './packaged.mjs';
import {answer,cancelled,engines,unchanged,waiting} from './cards.mjs';
import {carried,kill,loss} from './loss.mjs';
import {isolation,talkInit,talkTurn} from './talk.mjs';

async function preflight(s) {
  const report=s.run.report,ready=s.ready;
  const {electron,exe}=await s.app.evaluate(()=>({electron:process.versions.electron,exe:process.execPath}));
  check(!path.relative(s.run.exe,exe),'wrong-executable');
  check(ready.runtime==='electron-utility' && ready.nodeVersion==='24.23.0' && electron==='45.6.1','runtime-pair');
  Object.assign(report.versions,ready.versions,{electron,helperNode:ready.nodeVersion});
  report.runtime=ready.runtime;
  check(ready.versions.claude==='2.1.337' && ready.versions.sdk==='0.3.337','claude-version');
  check(ready.versions.codex && ready.paths.codex,'codex-preflight-unavailable','unproven');
  check(path.relative(path.join(path.dirname(s.run.exe),'resources/helper/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe'),
    ready.paths.claude)==='' && path.basename(ready.paths.codex).toLowerCase()==='codex.exe','engine-path');
  report.paths={exe,claude:ready.paths.claude,codex:ready.paths.codex};
  report.fuses=await fuses(s.run.exe);
  check(JSON.stringify(Object.values(report.fuses))===JSON.stringify([false,false,false,true,false,false,false,true,true]),'fuse-mismatch');
  await s.page.getByRole('tab',{name:'Notes'}).click();
  check(!(await s.state()).notes.configured,'notes-default');
  await s.page.getByText('Notes not configured',{exact:true}).waitFor();
  check(!(await s.state()).notes.configured && ready.mainRepositoryOpens===0,'notes-preflight');
  await s.page.getByRole('tab',{name:'Chat'}).click();
  await talkTurn(s,'Reply OK without tools.');await talkInit(s);
  for (const engine of engines) {
    async function probe() {
      const control={};
      try {await readControl(()=>s.obs(),engine,control);}
      finally {s.fact('control',{engine,...control,probe:control.asked?'asked':control.executed?'unasked':'neither'});}
    }
    let c;
    try {c=await waiting(s,engine);}
    catch (error) {await s.attempt(probe);throw error;}
    await probe();
    const obs=await s.obs();
    if (engine==='claude') {
      const turns=obs.filter(r=>r.type==='turn' && r.engine===engine && r.purpose==='control');
      const items=obs.filter(r=>r.type==='item' && turns.some(t=>t.turnId===r.turnId) && r.class==='control');
      check(items.some(h=>h.status==='hook-deferred' && ['auto-declined','declined'].every(status=>
        items.some(r=>r.turnId===h.turnId && r.itemId===h.itemId && r.status===status))),'claude-control-hook');
    }
    const init=obs.find(r=>r.type==='init' && r.sessionRef===c.sessionRef);
    check(init && init.profile==='check','check-init-unobserved','unproven');
    if (engine==='claude') check(init.mode==='default','setup-error');
    else check(init.reviewer==='user','reviewer-unproven','unproven');
    s.fact('init',init);
    const snapshot=await s.snapshot(),outside=await observeOwned(snapshot);
    const {members,active}=await s.app.evaluate(()=>({members:globalThis.__dlQualify.members(),active:globalThis.__dlQualify.activeProcesses()}));
    const required=[snapshot.processes.find(p=>p.role==='helper'),snapshot.processes.find(p=>p.sessionRef===c.sessionRef && p.role==='engine')];
    s.fact('membership',{engine,processes:outside.survivors,jobMembers:members,active});
    check(required.every(p=>p && outside.survivors.some(r=>same(p,r))),'membership-unobserved','unproven');
    check(active>0 && required.every(p=>members.some(r=>same(p,r))) && !members.some(r=>r.pid===process.pid),'job-membership');
    const missing=outside.survivors.filter(p=>p.role!=='main' && !members.some(r=>same(p,r)));
    if (missing.length) {
      const again=await observeOwned({epoch:snapshot.epoch,processes:missing});
      check(!again.survivors.length,'process-outside-job');
      check(!again.inaccessible.length,'membership-unobserved','unproven');
    }
    check(!outside.inaccessible.length,'membership-unobserved','unproven');
  }
}
async function pair(s) {
  const first=await waiting(s,'claude'),later=await waiting(s,'codex',{peer:first});
  const pending=(await s.state()).pending;
  check(pending.length===2 && pending[0].ticket===first.ticket && pending[1].ticket===later.ticket &&
    first.requestId!==undefined && later.requestId!==undefined,'waiting-order');
  await unchanged(s,first);await unchanged(s,later);return [first,later];
}
async function crossed(s) {
  for (const allowLater of [true,false]) {
    const [first,later]=await pair(s);
    await answer(s,later,allowLater);
    await unchanged(s,first);
    await answer(s,first,!allowLater);
  }
}
async function duplicates(s) {
  await answer(s,await waiting(s,'codex'),true,true);
  const c=await waiting(s,'codex');
  // Subscribe before clicking. The flushed intent has been posted, and main cannot
  // consume the helper's acknowledgement until this synchronous subscriber returns.
  await s.app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];
    const channel=process.getBuiltinModule('node:diagnostics_channel').channel('delivery-loop.gate.decision-sent');
    const once=decisionId=>{
      channel.unsubscribe(once);
      globalThis.__dlQualify.windowClose();
      globalThis.__dlGateClose={decisionId,hidden:!win.isVisible()};
    };
    channel.subscribe(once);
  });
  const decisionId=await answer(s,c,true);
  const close=await s.app.evaluate(()=>globalThis.__dlGateClose);
  check(close?.decisionId===decisionId && close.hidden && !await s.visible(),'close-before-applied');
  s.fact('close-before-applied',{ticket:c.ticket,decisionId,visible:false});
  await s.reopen();
  const stale=await waiting(s,'codex');
  await kill(s,'engine',stale.sessionRef);
  await until(async()=>(await s.journal()).some(r=>r.ticket===stale.ticket && r.type==='cancelled'),'cancel-unobserved',15000);
  await cancelled(s,stale,'engine-crash');
  // The cancelled card no longer has a button. Replay only its retired ticket
  // through the production renderer bridge and observe both sides of the call.
  check(!(await s.state()).pending.some(c=>c.ticket===stale.ticket),'ticket-still-live');
  const count=(await s.writes()).length;
  await s.app.evaluate(()=>{
    globalThis.__dlGateStaleDispatches=0;
    process.getBuiltinModule('node:diagnostics_channel').channel('delivery-loop.gate.decision-sent')
      .subscribe(()=>globalThis.__dlGateStaleDispatches++);
  });
  const status=await s.page.evaluate(async ticket=>(await window.deliveryLoop.decide(ticket,'allow_once')).status,stale.ticket);
  check(status==='stale','stale-ticket-accepted');
  check(await s.app.evaluate(()=>globalThis.__dlGateStaleDispatches===0),'stale-decision-dispatch');
  await s.quit();
  check((await s.writes()).length===count,'stale-transport-write');
  await cancelled(s,stale,'engine-crash');
  s.fact('stale',{ticket:stale.ticket,stale:true,count:0});
}
async function hold(s) {
  // Electron has no Windows tooltip getter. Observe calls to the native setter,
  // including changes between samples, and forward every call to the real tray.
  await s.app.evaluate(({Tray,BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0],set=Tray.prototype.setToolTip;
    const state=globalThis.__dlGateHold={count:null,holding:false,changed:false};
    if (typeof set!=='function') return;
    Tray.prototype.setToolTip=function(text) {
      const result=set.call(this,text),m=/(\d+) waiting$/.exec(text);
      state.count=m?Number(m[1]):null;
      if (state.holding && state.count!==2) state.changed=true;
      return result;
    };
    win.on('show',()=>{if(state.holding) state.changed=true;});
  });
  const cards=await pair(s);
  await s.closeWindow();
  await s.app.evaluate(()=>{globalThis.__dlGateHold.holding=true;});
  const start=performance.now();
  let first=true;
  for (;;) {
    const h=await s.app.evaluate(({BrowserWindow})=>({...globalThis.__dlGateHold,visible:BrowserWindow.getAllWindows()[0].isVisible()}));
    const elapsedMs=Math.floor(performance.now()-start);
    if (first || elapsedMs>=360000 || h.count!==2 || h.visible || h.changed)
      s.fact('hold',{count:h.count ?? undefined,elapsedMs,visible:h.visible,observed:h.count!==null});
    first=false;
    check(h.count!==null,'tray-count-unobserved','unproven');
    check(h.count===2 && !h.visible && !h.changed,'hidden-wait-changed');
    if (elapsedMs>=360000) break;
    await delay(Math.min(2000,360000-elapsedMs));
  }
  await s.app.evaluate(()=>{globalThis.__dlGateHold.holding=false;});
  await s.reopen();
  for (const c of cards) {
    await unchanged(s,c);
    s.fact('carry',{...c,visible:true});
  }
  for (const c of cards) await answer(s,c,true);
}
export const variants={G0:['preflight'],G1:engines,G2:engines,G3:['two-rounds'],G4:['duplicates'],
  G5:['hold'],G6:engines,G7:['start','helper','engine','main'],G8:['talk']};
export const execute={G0:preflight,G1:async(s,e)=>answer(s,await waiting(s,e),false),
  G2:async(s,e)=>answer(s,await waiting(s,e),true),G3:crossed,G4:duplicates,G5:hold,G6:carried,G7:loss,G8:isolation};

export async function runVariants(caseName,run) {
  const results=[];
  for (const variant of variants[caseName]) {
    const result=await run(variant);
    results.push(result);
    if (result.outcome!=='pass' && caseName!=='G7') break;
  }
  return worst(results);
}
