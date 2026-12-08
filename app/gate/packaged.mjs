import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {_electron} from 'playwright-core';
import {jsonLines,requireEvidence as requireFact,witness} from './evidence.mjs';

const require=createRequire(import.meta.url);
export function launchPackaged(exe,base,env={}) {
  return _electron.launch({executablePath:exe,cwd:path.dirname(exe),args:['--user-data-dir='+base],
    env:{...process.env,...env,DELIVERY_LOOP_QUALIFY:'1'},timeout:30000});
}
export async function manifestHash(folder) {
  const manifest=require('@electron/asar').extractFile(path.join(folder,'resources/app.asar'),path.join('.vite','build','helper-manifest.json'));
  return createHash('sha256').update(manifest).digest('hex');
}
export function alive(app) {
  try { return app?.process().exitCode===null && !app.process().signalCode; } catch { return false; }
}
export async function readJournal(base,strict=false) {
  const dir=path.join(base,'records/v1/journal');
  const files=await fs.readdir(dir).catch(e=>{if(!strict && e.code==='ENOENT')return [];throw e;});
  return (await Promise.all(files.filter(n=>/^\d{4}-\d{2}\.jsonl$/.test(n)).sort().map(async n=>{
    const file=path.join(dir,n);
    if (!strict) return jsonLines(file);
    const data=await fs.readFile(file,'utf8');
    requireFact(data.endsWith('\n'),'incomplete-journal','unproven');
    return data.trimEnd().split('\n').map(line=>JSON.parse(line));
  }))).flat();
}
export async function readControl(observations,engine,e) {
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
