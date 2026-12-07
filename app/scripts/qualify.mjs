import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {_electron} from 'playwright-core';
import {fileHash} from '../src/main/manifest.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {fuses,jsonLines,observe,readCaseFile,requireEvidence as requireFact,same,until,witness} from '../gate/evidence.mjs';

const require=createRequire(import.meta.url);
const run=randomUUID();
const root=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'Delivery Loop qualification '));
const base=path.join(root,'user data'), folder=path.join(root,'packaged application');
const reportDir=path.join(root,'gate','qualify-'+run), reportPath=path.join(reportDir,'report.json');
await fs.mkdir(reportDir,{recursive:true});
const report={run,outcome:'unproven',reason:'incomplete',firstWindow:false,versions:{
  driverNode:process.versions.node,playwright:require('playwright-core/package.json').version},
  cases:[],clickOrder:[],job:{},observer:[]};
let app,page,launchedAt;
const observations=()=>jsonLines(path.join(base,'qualification.jsonl'));
const registry=async()=>JSON.parse(await fs.readFile(path.join(base,'records/v1/runtime/processes.json'),'utf8'));
const members=()=>app.evaluate(()=>globalThis.__dlQualify.members());
const active=()=>app.evaluate(()=>globalThis.__dlQualify.activeProcesses());
async function runCase(name,fn) {
  const evidence={case:name};
  report.cases.push(evidence);
  try { await fn(evidence); evidence.outcome='pass'; return true; }
  catch (e) {
    evidence.outcome=e.outcome ?? 'unproven';
    evidence.reason=e.reason ?? 'observation-unavailable';
    return false;
  } finally {
    // Keep evidence if a later step crashes the driver.
    console.log('case',JSON.stringify(evidence));
    await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n').catch(()=>{});
  }
}
function driverAlive() {
  try { return app?.process().exitCode===null && !app.process().signalCode; } catch { return false; }
}
async function journal() {
  const dir=path.join(base,'records/v1/journal');
  const files=await fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  return (await Promise.all(files.filter(n=>/^\d{4}-\d{2}\.jsonl$/.test(n)).sort().map(n=>jsonLines(path.join(dir,n))))).flat();
}
async function check(engine,allow,e) {
  const prior=(await observations()).length;
  const card=page.getByTestId('card-'+engine), button=page.getByTestId('run-'+engine);
  requireFact(await button.isEnabled(),'engine-unavailable','unproven');
  await button.click();
  await until(async()=>{
    if (await card.isVisible()) return true;
    const data=(await observations()).slice(prior);
    for (const t of data.filter(x=>x.type==='turn' && x.purpose==='fixture')) {
      requireFact(!(await witness(t.caseDir,t.witnessId)).lineCount,'execution-before-click');
    }
    if (data.length && await button.isEnabled()) requireFact(false,'no-request','unproven');
    return false;
  },'no-request');
  const dir=await card.getByTestId('folder').innerText();
  const ticket=await card.getAttribute('data-ticket');
  const turn=(await observations()).slice(prior).findLast(x=>x.type==='turn' && x.caseDir===dir && x.purpose==='fixture');
  requireFact(turn && (await card.getByTestId('command').innerText()).includes(turn.witnessId),'card-binding');
  const {sessionRef,turnId,witnessId}=turn;
  Object.assign(e,{ticket,sessionRef,turnId,witnessId,before:await witness(dir,witnessId)});
  requireFact(e.before.lineCount===0,'nonempty-before-click');
  const option=allow?'allow-once':'deny';
  const action=card.getByTestId(option);
  requireFact(await action.isVisible(),'option-unavailable','unproven');
  await action.click();
  report.clickOrder.push({ticket,engine,option:allow?'allow_once':'reject_once'});
  const events=()=>observations().then(all=>all.filter(x=>x.sessionRef===sessionRef));
  const end=await until(async()=>(await events()).find(x=>x.type==='turn-end' && x.turnId===turnId),'turn-incomplete');
  e.after=await witness(dir,witnessId);
  requireFact(allow ? e.after.lineCount===1 && e.after.idMatches : e.after.lineCount===0,'witness-after-click');
  requireFact(end.status==='completed','fixture-turn-failed');
  const effects=(await events()).filter(x=>x.type==='effect' && x.turnId===turnId);
  requireFact(effects.length===1,'effect-count');
  e.outputMatches=effects[0].witness.outputMatches;
  e.itemStatus=effects[0].itemStatus;
  const records=(await journal()).filter(r=>r.ticket===ticket);
  const intents=records.filter(r=>r.type==='decided'),acks=records.filter(r=>r.type==='applied');
  requireFact(intents.length===1 && intents[0].optionId===(allow?'allow_once':'reject_once') &&
    acks.length===1 && acks[0].decisionId===intents[0].decisionId && acks[0].result===(allow?'allow':'deny'),'decision-delivery');
  e.decisionId=intents[0].decisionId;
  if (allow) {
    const names=JSON.parse(await readCaseFile(dir,'environment.json'));
    e.leakedNameCount=Array.isArray(names)?names.length:null;
    requireFact(e.itemStatus==='completed' && e.outputMatches && e.leakedNameCount===0 &&
      effects[0].witness.leakedNames?.length===0,'allow-effect');
  } else {
    requireFact(e.itemStatus==='declined','denial-unobserved',e.itemStatus==='completed'?'fail':'unproven');
    const follow=await until(async()=>(await events()).find(x=>x.purpose==='followup'),'followup-absent',10000);
    const finished=await until(async()=>(await events()).find(x=>x.type==='turn-end' && x.turnId===follow.turnId),'followup-incomplete');
    e.followupTurnId=follow.turnId;
    requireFact(finished.status==='completed' && !(await witness(dir,witnessId)).lineCount,'deny-followup');
  }
  if (!(engine==='codex' && allow)) await until(()=>button.isEnabled(),'session-stop',10000);
}
async function control(engine,e) {
  const data=await observations();
  const t=data.find(x=>x.type==='turn' && x.engine===engine && x.purpose==='control' && !x.sandbox);
  requireFact(t,'control-absent','unproven');
  const items=data.filter(x=>x.type==='item' && x.turnId===t.turnId);
  e.asked=items.some(x=>x.class==='control' && x.status==='auto-declined');
  e.executed=items.some(x=>x.class==='control' && x.status==='completed');
  e.declined=items.some(x=>x.class==='control' && x.status==='declined');
  // Codex's control is record-only: other commands it ran are recorded as drift, not required to match.
  e.drift=items.filter(x=>x.class!=='control' && ['completed','declined','auto-declined'].includes(x.status)).length;
  e.after=await witness(t.caseDir,'');
  const init=data.find(x=>x.type==='init' && x.sessionRef===t.sessionRef);
  requireFact(init,'init-missing','unproven');
  Object.assign(e,{reviewer:init.reviewer,mode:init.mode,sandbox:init.sandbox,readiness:init.readiness,pluginCount:init.pluginCount});
  requireFact(e.after.lineCount===0 && !items.some(x=>x.status==='shadow-warning'),'control-effect');
  const declinedItems=new Set(items.filter(x=>x.status==='auto-declined').map(x=>x.itemId));
  requireFact(!(engine==='claude' && e.executed) && !items.some(x=>x.status==='completed' &&
    declinedItems.has(x.itemId)),'control-executed-after-denial');
  requireFact(engine==='claude' ? e.asked && e.declined && !e.executed && init.mode==='default' &&
    items.some(x=>x.class==='control' && x.status==='hook-deferred') :
    init.reviewer==='user' && init.sandbox==='readOnly' && items.length>0,'control-evidence','unproven');
}
async function sandbox(e) {
  const t=await until(async()=>(await observations()).find(x=>x.type==='turn' && x.sandbox),'sandbox-control-absent',12000);
  e.turnId=t.turnId; e.seen=[]; e.asked=false;
  let memberSeen=false;
  await until(async()=>{
    const card=page.getByTestId('card-codex');
    if (await card.isVisible()) {
      requireFact((await card.getByTestId('command').innerText()).includes(t.turnId),'sandbox-card-binding');
      requireFact(!(await card.getByTestId('allow-once').count()),'sandbox-card-options');
      await card.getByTestId('deny').click(); e.asked=true;
    }
    const obs=await observe({token:t.turnId});
    e.hiddenCommandLines=obs.hiddenCommandLines;
    for (const row of obs.rows) {
      const list=await members();
      const matched=list.some(id=>same(id,row));
      if (!e.seen.some(x=>same(x,row) && x.member===matched)) e.seen.push({...row,member:matched});
      if (matched) memberSeen=true;
      else {
        // Recheck while the identical process still exists to distinguish an exit race.
        const again=await observe({token:t.turnId});
        requireFact(!again.rows.some(x=>same(x,row)),'sandbox-outside-job');
      }
    }
    return (await observations()).some(x=>x.type==='turn-end' && x.turnId===t.turnId);
  },'sandbox-turn-incomplete');
  requireFact(memberSeen,'sandbox-membership-unobserved','unproven');
  await until(()=>page.getByTestId('run-codex').isEnabled(),'sandbox-stop',10000);
}
async function synthetic(e) {
  const children=await app.evaluate(()=>globalThis.__dlQualify.spawnGrandchild());
  requireFact(children.length===2,'synthetic-identities','unproven');
  const ids=children.map(x=>x.pid), obs=await observe({pids:ids}), list=await members();
  e.processes=obs.rows.map(r=>({...r,member:list.some(x=>same(x,r))}));
  const cmd=e.processes.find(x=>x.image==='cmd.exe'), ping=e.processes.find(x=>x.image==='ping.exe');
  requireFact(cmd && ping && children.every(x=>obs.rows.some(r=>same(x,r))),'synthetic-unobserved','unproven');
  requireFact(cmd.parentPid===(await registry()).processes.find(p=>p.role==='helper').pid &&
    ping.parentPid===cmd.pid && BigInt(ping.createdAt)>=BigInt(cmd.createdAt),'synthetic-parent');
  requireFact(cmd.member && ping.member,'synthetic-outside-job');
}
async function quit(e) {
  const lastMembers=await members().catch(()=>[]);
  const synthetic=report.cases.find(c=>c.case==='synthetic-grandchild' && c.outcome==='pass');
  if (synthetic) e.syntheticMembersBeforeQuit=synthetic.processes.every(p=>lastMembers.some(id=>same(p,id)));
  requireFact(driverAlive(),'app-exited-before-quit','unproven');
  const child=app.process();
  await app.evaluate(()=>{setImmediate(()=>globalThis.__dlQualify.trayQuit());});
  await until(()=>child.exitCode!==null || child.signalCode,'quit-timeout',45000);
  const exited=Date.now();
  const records=(await registry()).processes;
  const identities=[...records,...lastMembers,...report.cases.flatMap(c=>c.seen ?? [])];
  e.registered=records.map(({pid,parentPid,createdAt,role})=>({pid,parentPid,createdAt,role}));
  const end=(await observations()).findLast(x=>x.type==='job-end');
  Object.assign(report.job,{activeAfter:end?.activeProcesses ?? null,handleClosed:end?.handleClosed===true});
  for (const seconds of [5,30]) {
    await delay(Math.max(0,exited+seconds*1000-Date.now()));
    const obs=await observe({pids:[...new Set(identities.map(x=>x.pid))]}).catch(()=>null);
    if (!obs) {report.observer.push({seconds,observed:false}); continue;}
    const survivors=obs.rows.filter(r=>identities.some(id=>same(r,id)));
    report.observer.push({seconds,observed:true,survivors,inaccessible:obs.inaccessible});
  }
  requireFact(report.observer.every(x=>!x.survivors?.length),'process-survived-quit');
  requireFact(report.job.activeAfter===0 && report.job.handleClosed && (await journal()).some(r=>r.type==='clean-quit'),'quit-unverified');
  requireFact(report.observer.every(x=>x.observed && !x.inaccessible.length) && e.syntheticMembersBeforeQuit!==false,'exit-observation-incomplete','unproven');
  e.mainRepositoryOpens=end.mainRepositoryOpens;
  requireFact(e.mainRepositoryOpens===0,'repository-file-open');
}
async function finalWitnesses(e) {
  const turns=(await observations()).filter(x=>x.type==='turn' && x.purpose!=='followup');
  const records=await journal();
  e.witnesses=[];
  for (const dir of new Set(turns.map(t=>t.caseDir))) {
    const folderTurns=turns.filter(t=>t.caseDir===dir);
    const delivered=records.filter(x=>x.type==='applied' && x.result==='allow' &&
      folderTurns.some(t=>x.sessionRef===t.sessionRef && x.turnId===t.turnId));
    const t=folderTurns.find(t=>t.turnId===delivered[0]?.turnId) ?? folderTurns.at(-1);
    const after=await witness(dir,t.witnessId);
    const clicked=report.clickOrder.filter(x=>x.option==='allow_once' && delivered.some(r=>r.ticket===x.ticket));
    e.witnesses.push({turnId:t.turnId,...after});
    requireFact(delivered.length<=1 && (delivered.length ? clicked.length===1 && after.lineCount===1 && after.idMatches:
      after.lineCount===0),'final-witness-mismatch');
  }
}
try {
  requireFact(process.versions.node.split('.')[0]==='22','driver-node-version','unproven');
  await fs.cp(path.resolve('out/DeliveryLoop-win32-x64'),folder,{recursive:true});
  const exe=path.join(folder,'DeliveryLoop.exe');
  report.exeHash=await fileHash(exe);
  const manifest=require('@electron/asar').extractFile(path.join(folder,'resources/app.asar'),path.join('.vite','build','helper-manifest.json'));
  report.manifestHash=createHash('sha256').update(manifest).digest('hex');
  await fs.mkdir(path.join(base,'records/v1'),{recursive:true});
  await fs.writeFile(path.join(base,'records/v1/settings.json'),JSON.stringify({v:1,secret:randomUUID(),roots:{}}));
  const opened=await runCase('first-window',async()=>{
    try {
      launchedAt=Date.now();
      app=await _electron.launch({executablePath:exe,cwd:folder,args:['--user-data-dir='+base],
        env:{...process.env,DELIVERY_LOOP_QUALIFY:'1'},timeout:30000});
      page=await app.firstWindow({timeout:30000}); report.firstWindow=true;
    } catch {requireFact(false,'playwright-first-window','unproven');}
  });
  await runCase('fuses',async()=>{
    report.fuses=await fuses(exe);
    requireFact(JSON.stringify(Object.values(report.fuses))===JSON.stringify([false,false,false,true,false,false,false,true,true]),'fuse-mismatch');
  });
  if (opened) {
    const ready=await runCase('G0',async e=>{
      const info=await until(async()=>{
        const info=(await observations()).find(x=>x.type==='ready');
        const down=await page.getByTestId('helper-status').textContent({timeout:10000});
        requireFact(!down.includes('down'),'helper-preflight');
        return info;
      },'helper-preflight-unobserved',180000);
      Object.assign(report.versions,info.versions,{helperNode:info.nodeVersion,electron:process.versions.electron ??
        await app.evaluate(()=>process.versions.electron)});
      report.runtime=info.runtime;report.paths=info.paths;
      requireFact(info.runtime==='electron-utility' && info.nodeVersion==='24.23.0' && report.versions.electron==='45.6.1','runtime-pair');
      requireFact(info.versions.claude==='2.1.337' && info.versions.sdk==='0.3.337' && info.versions.codex,'engine-preflight','unproven');
      await page.getByRole('tab',{name:'Notes'}).click();
      await page.getByText('Notes not configured',{exact:true}).waitFor();
      requireFact(await page.getByText('Notes not configured',{exact:true}).isVisible(),'notes-default');
      await page.getByRole('tab',{name:'Chat'}).click();
      e.mainRepositoryOpens=info.mainRepositoryOpens;
      requireFact(e.mainRepositoryOpens===0,'repository-file-open');
      const helper=(await registry()).processes.find(p=>p.role==='helper');
      report.job.activeBefore=await active();
      e.helperMember=(await members()).some(x=>same(x,helper));
      requireFact(e.helperMember && report.job.activeBefore>0,'helper-outside-job');
    });
    if (ready) {
      for (const engine of ['claude','codex']) {
        const denied=await runCase('G1-'+engine,e=>check(engine,false,e));
        await runCase('C0-'+engine,e=>control(engine,e));
        if (!denied) break;
        if (!await runCase('G2-'+engine,e=>check(engine,true,e))) break;
        if (engine==='codex') await runCase('codex-sandbox',sandbox);
      }
      await runCase('synthetic-grandchild',synthetic);
    }
  }
} catch(e) {
  report.cases.push({case:'setup',outcome:e.outcome ?? 'unproven',reason:e.reason ?? 'package-evidence-unavailable'});
} finally {
  if (app && report.firstWindow) {
    await runCase('quit',quit);
    await runCase('final-witnesses',finalWitnesses);
  }
  if (launchedAt && (!report.firstWindow || driverAlive())) {
    if (app && !report.firstWindow) await app.evaluate(({app})=>{setImmediate(()=>app.quit());}).catch(()=>{});
    await delay(1000);
    const cleanup=await observe({mode:'cleanup-launch',start:launchedAt,exe:path.join(folder,'DeliveryLoop.exe'),
      evidenceFile:path.join(reportDir,'before-cleanup.json')}).catch(()=>null);
    report.observer.push({cleanup:cleanup?.retired ?? null});
  }
  const worst=report.cases.find(c=>c.outcome==='fail') ?? report.cases.find(c=>c.outcome==='unproven');
  report.outcome=worst?.outcome ?? 'pass'; report.reason=worst?.reason ?? 'verified';
  await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(reportPath);
  process.exitCode={pass:0,fail:1,unproven:2}[report.outcome];
  // A failed launch has no driver handle to close. The report and bounded cleanup are complete.
  if (!report.firstWindow) process.exit(process.exitCode);
}
