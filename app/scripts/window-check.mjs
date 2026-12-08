import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHmac,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {_electron} from 'playwright-core';
import {requireEvidence as check,observe,until} from '../gate/evidence.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {fileHash} from '../src/main/manifest.mjs';
import {fingerprint,largeNote,noteName,tail,writeFixture} from '../test/fixtures/window.mjs';

const root=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'Delivery Loop window check '));
const base=path.join(root,'user data'), folder=path.join(root,'packaged application');
const exe=path.join(folder,'DeliveryLoop.exe'), reportPath=path.join(root,'report.json');
const projects=path.join(root,'synthetic projects');
const roots={Dev:path.join(projects,'Dev'),Private:path.join(projects,'Private')};
const report={node:process.versions.node,outcome:'unproven',checks:[],requests:[]};
let app,launchedAt,logFile,expectedHash;
async function run(name,fn) {
  try {await fn();report.checks.push({name,outcome:'pass'});return true;}
  catch (error) {
    report.checks.push({name,outcome:error.outcome ?? 'unproven',reason:error.message});
    return false;
  }
}
async function launchLog() {
  try {
    const stat=await fs.stat(logFile,{bigint:true});
    return {sha256:await fileHash(logFile),mtimeNs:String(stat.mtimeNs)};
  } catch (e) {if(e.code==='ENOENT') return {absent:true};throw e;}
}
async function opens(count) {
  let raw='';
  try {raw=await fs.readFile(path.join(base,'records/v1/note-opens.jsonl'),'utf8');}
  catch (e) {if (e.code!=='ENOENT') throw e;}
  const lines=raw.split('\n');
  check(lines.pop()==='' && lines.length===count,'open record count or delimiter');
  return lines.map(line=>{
    let row;
    try {row=JSON.parse(line);} catch {check(false,'malformed open record');}
    check(row && isDeepStrictEqual(Object.keys(row).sort(),['projectHash','timestamp']) &&
      row.projectHash===expectedHash && typeof row.timestamp==='string' && Number.isFinite(Date.parse(row.timestamp)) &&
      new Date(row.timestamp).toISOString()===row.timestamp,'open record schema or identity');
    return row;
  });
}
const secret='SYNTHETIC_PRIVATE_'+randomUUID();
const setup=await run('synthetic setup',async()=>{
  check(process.platform==='win32' && process.versions.node.split('.')[0]==='22','requires Windows and Node 22','unproven');
  logFile=path.join(process.env.LOCALAPPDATA,'whereami','launches.jsonl');
  report.launchesBefore=await launchLog();
  await fs.cp(path.resolve('out/DeliveryLoop-win32-x64'),folder,{recursive:true});
  report.exeSha256=await fileHash(exe);
  const publicFolder=path.join(roots.Dev,'Public project');
  const text=largeNote();
  check(Buffer.byteLength(text)===113*1024,'public fixture size');
  await writeFixture(publicFolder,noteName,text);
  await writeFixture(roots.Private,path.join('Private project',noteName),'Next action: '+secret);
  const installation=randomUUID();
  expectedHash=createHmac('sha256',installation).update(path.normalize(await fs.realpath(publicFolder)).toLowerCase()).digest('hex');
  await writeFixture(base,'records/v1/settings.json',JSON.stringify({v:1,secret:installation,roots}));
  report.projectsBefore=await fingerprint(projects);
});
if (setup) await run('packaged window',async()=>{
  launchedAt=Date.now();
  app=await _electron.launch({executablePath:exe,cwd:folder,args:['--user-data-dir='+base],
    env:{...process.env,DELIVERY_LOOP_WINDOW_CHECK:'1',DELIVERY_LOOP_QUALIFY:'1'},timeout:30000});
  const page=await app.firstWindow({timeout:30000});
  page.setDefaultTimeout(10000);
  page.on('request',request=>report.requests.push({method:request.method(),url:request.url(),type:request.resourceType()}));
  check(['','about:blank'].includes(page.url()),'monitor attached after navigation','unproven');
  const entry='app://deliveryloop/index.html';
  await app.evaluate(async({BrowserWindow},url)=>{await BrowserWindow.getAllWindows()[0].loadURL(url);},entry);
  await page.getByRole('tab',{name:'Chat'}).waitFor();
  check(await page.getByRole('tab',{name:'Chat'}).getAttribute('aria-selected')==='true','Chat initial tab');
  const notes=page.getByRole('tab',{name:'Notes'});
  await notes.click();
  const expand=page.getByRole('button',{name:'Expand full note'});
  await expand.waitFor();
  await opens(0);
  const privateRow=page.getByTestId('private-note');
  const fields=await privateRow.evaluate(el=>({
    shape:Array.from(el.querySelectorAll('*'),e=>e.tagName),
    values:Array.from(el.querySelectorAll('h3,dt,dd'),e=>e.textContent),text:el.textContent
  }));
  check(isDeepStrictEqual(fields.shape,['H3','DL','DT','DD','DT','DD']) &&
    isDeepStrictEqual(fields.values,['Private project','Group','Private','Age','0 days']) &&
    fields.text===fields.values.join(''),'private rendered fields');
  const snapshot=await page.evaluate(()=>window.deliveryLoop.state());
  const privateData=snapshot.notes.rows.filter(row=>row.group==='Private');
  check(isDeepStrictEqual(privateData,[{name:'Private project',group:'Private',age:0}]),'private wire fields');
  report.privateFields=Object.keys(privateData[0]);
  const detail=page.getByLabel('Full note',{exact:true});
  async function checkDetail() {
    await detail.waitFor();
    const lines=await detail.locator('span[id]').evaluateAll(nodes=>nodes.map(n=>n.id));
    const expected=largeNote().split('\n').map((_,i)=>'note-'+expectedHash+'-L'+(i+1));
    check(isDeepStrictEqual(lines,expected) && await detail.locator('span').last().textContent()===tail,'full note anchors or tail');
    check(!(await page.locator('body').textContent()).includes(secret),'private content in window');
  }
  await expand.click();
  await checkDetail();
  await opens(1);
  await page.getByRole('tab',{name:'Chat'}).click();
  await notes.click();
  await checkDetail();
  // Following a rendered source reference must preserve the strict IPC frame URL.
  await page.getByRole('link',{name:'Next action: · line 1',exact:true}).click();
  check(page.url()===entry,'source link changed frame URL');
  await opens(1);
  await page.getByRole('button',{name:'Collapse full note'}).click();
  await expand.waitFor();
  await opens(1);
  await expand.click();
  await checkDetail();
  report.openRecords=await opens(2);
});
if (app) await run('window exit',async()=>{
  const child=app.process();
  await app.evaluate(({app})=>{setImmediate(()=>app.quit());});
  await until(()=>child.exitCode!==null || child.signalCode,'window quit timeout',30000);
  check(child.exitCode===0,'window exit code');
  report.finalOpenRecords=await opens(2);
});
// Playwright drops the process handle once the app has exited; treat that as not alive.
const alive=()=>{ try { return app.process().exitCode===null && !app.process().signalCode; } catch { return false; } };
if (launchedAt && (!app || alive())) {
  await run('cleanup launch',async()=>{
    const cleanup=await observe({mode:'cleanup-launch',start:launchedAt,exe,evidenceFile:path.join(root,'before-cleanup.json')});
    report.retired=cleanup.retired;
  });
}
if (launchedAt) await run('page request origins',async()=>{
  for (const request of report.requests) {
    const url=new URL(request.url);
    check(url.protocol==='app:' && url.host==='deliveryloop' && !url.username && !url.password,'external page request');
  }
  for (const type of ['document','script','stylesheet']) {
    check(report.requests.some(request=>request.type===type),'missing '+type+' request evidence','unproven');
  }
});
if (report.launchesBefore) await run('whereami launch log',async()=>{
  report.launchesAfter=await launchLog();
  check(isDeepStrictEqual(report.launchesBefore,report.launchesAfter),'whereami launch log changed');
});
if (report.projectsBefore) await run('synthetic project files',async()=>{
  report.projectsAfter=await fingerprint(projects);
  check(isDeepStrictEqual(report.projectsBefore,report.projectsAfter),'project files changed');
});
report.outcome=report.checks.some(c=>c.outcome==='fail')?'fail':
  report.checks.every(c=>c.outcome==='pass')?'pass':'unproven';
await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
console.log(report.outcome,reportPath);
process.exitCode={pass:0,fail:1,unproven:2}[report.outcome];
if (!app && launchedAt) process.exit(process.exitCode);
