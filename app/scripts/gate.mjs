import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {fileHash} from '../src/main/manifest.mjs';
import {requireEvidence as check} from '../gate/evidence.mjs';
import {manifestHash} from '../gate/packaged.mjs';
import {codes,counts,options,recordRun,worst,fault,save,saveReport} from '../gate/report.mjs';
import {Session} from '../gate/session.mjs';
import {runVariants,execute} from '../gate/cases.mjs';
import {inspectTalk,inspectTraces,prepareTalk,releaseTalk} from '../gate/talk.mjs';
import {liveConfigSmoke} from './codex-live-config-smoke.mjs';

const require=createRequire(import.meta.url);
async function main() {
  let config;
  try {config=options(process.argv.slice(2));}
  catch {console.error('Usage: node scripts/gate.mjs [--runs 1|2|3] [--only G3,G5]');return 2;}
  const root=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'Delivery Loop gate '));
  const summaryFile=path.join(root,'streak.json');
  const summary={eligible:config.eligible,streak:0,outcome:'unproven',reason:'incomplete',runs:[],...counts([])};
  await save(summaryFile,summary);
  console.log('Streak',summaryFile);
  summary.liveConfigSmoke=await liveConfigSmoke({temp:root});
  await save(summaryFile,summary);
  console.log('Live config smoke',summary.liveConfigSmoke.outcome,summary.liveConfigSmoke.reason);
  let firstHash;
  for (let index=1;index<=config.runs;index++) {
    const id=randomUUID(),dir=path.join(root,'gate',id);
    const evidence=path.join(dir,'evidence'),file=path.join(dir,'report.json');
    const copy=path.join(root,'packaged application '+index),exe=path.join(copy,'DeliveryLoop.exe');
    await fs.mkdir(evidence,{recursive:true});
    const report={run:id,outcome:'unproven',reason:'incomplete',codexAddonsSeen:[],versions:{driverNode:process.versions.node,
      playwright:require('playwright-core/package.json').version},cases:config.only.map(c=>({
        case:c,outcome:'unproven',reason:'not-run',observer:[]}))};
    const run={id,report,exe,file};
    await saveReport(file,report);
    console.log('Run',index,file);
    try {
      check(process.platform==='win32' && process.versions.node.split('.')[0]==='22','driver-unavailable','unproven');
      await fs.cp(path.resolve('out/DeliveryLoop-win32-x64'),copy,{recursive:true,errorOnExist:true,force:false});
      report.exeHash=await fileHash(exe);
      if (index===1) firstHash=report.exeHash;
      check(firstHash,'baseline-hash-unobserved','unproven');
      check(report.exeHash===firstHash,'exe-hash-changed');
      report.manifestHash=await manifestHash(copy);
      for (const row of report.cases) {
        const result=await runVariants(row.case,async variant=>{
          Object.assign(row,{outcome:'unproven',reason:'incomplete'});
          const session=new Session(run,row,path.join(evidence,row.case,variant));
          console.log(row.case,variant);
          await session.attempt(async()=>{
            await session.prepare();
            if (['G0','G8'].includes(row.case)) await prepareTalk(session,row.case==='G8');
            await session.launch();
            await execute[row.case](session,variant);
          });
          await session.attempt(()=>session.finish());
          await session.attempt(()=>session.finishImageWatch());
          for (const finish of session.cardAttempts ?? []) await session.attempt(finish);
          if (row.case==='G8' && session.launchAt && session.marker) {
            await session.attempt(()=>inspectTalk(session));
            if (session.exited && session.traceNeedles && !session.traceResult) await session.attempt(()=>inspectTraces(session));
          }
          // Persist all findings before releasing any owned fixture.
          const interim=worst(session.errors);
          Object.assign(row,interim);
          await saveReport(file,report);
          if (session.scratch && session.exited) await session.attempt(()=>releaseTalk(session));
          return worst(session.errors);
        });
        Object.assign(row,{outcome:result.outcome,reason:result.reason});
        console.log(row.case,row.outcome,row.reason);
        await saveReport(file,report);
        if (row.outcome!=='pass' && row.attempts?.some(a=>a.number===2 || a.outcome==='sandbox-stop-unconfirmed' ||
            a.outcome==='sandbox-failed-no-approval' || a.outcome==='no-fixture-attempt')) break;
      }
    } catch (error) {
      const failed=fault(error);
      for (const row of report.cases.filter(r=>r.reason==='not-run')) Object.assign(row,failed);
      Object.assign(report,failed);
    }
    const outcome=worst([...(report.codexAddonsSeen.length?[{outcome:'fail',reason:'codex-addon-process'}]:[]),
      ...report.cases,...(report.reason==='incomplete'?[]:[report])]);
    Object.assign(report,{outcome:outcome.outcome,reason:outcome.reason});
    await saveReport(file,report);
    recordRun(summary,report,file);
    await save(summaryFile,summary);
    // The copy is a direct child created by this invocation. Keep all per-case evidence.
    if (path.dirname(copy)===root && report.outcome==='pass') {
      await fs.rm(copy,{recursive:true,maxRetries:3,retryDelay:300}).catch(()=>{});
    }
    if (report.outcome!=='pass') break;
  }
  const result=worst([...summary.runs,{outcome:summary.liveConfigSmoke.outcome,reason:'live-config-smoke-unproven'}]);
  summary.outcome=result.outcome==='pass' && summary.streak!==3?'unproven':result.outcome;
  summary.reason=result.outcome==='pass' && !config.eligible?'debug-not-streak':result.reason;
  await save(summaryFile,summary);
  console.log(summary.outcome,summary.reason,summaryFile);
  return codes[summary.outcome];
}
process.exitCode=await main();
// A failed Playwright launch may leave a driver pipe alive after the observer finishes.
process.exit(process.exitCode);
