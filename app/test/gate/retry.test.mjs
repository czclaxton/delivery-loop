import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {answer,scoreEnded,waiting,unchanged} from '../../gate/cards.mjs';
import {counts,recordRun,saveReport} from '../../gate/report.mjs';
import {fixtureSnapshot} from '../../gate/fixture-snapshot.mjs';
import {armAttempt,newAttempt,recordProcessEvidence,silentStop} from '../../gate/attempts.mjs';
import {watchFixture} from '../../gate/evidence.mjs';
import {observeCommand,osCommandClass,processEvidence,processKey} from '../../gate/fixture-processes.mjs';
import {readJournal} from '../../gate/packaged.mjs';

const empty={lineCount:0,idMatches:false};
const proc={pid:11,createdAt:'123456',parentPid:10,image:'powershell.exe',jobMember:true,started:true,exited:true,
  exitCode:1,commandClass:'fixture-exact',hidden:false,fixtureNodeChild:false,consoleHost:false,attemptDescendant:false,
  disappearedAt:1234,exitObservedBy:'disappearance'};
const observed={attemptProcesses:[proc],engineHelperCount:17,complete:true,liveChildCount:0,hiddenCommandLines:0,hiddenDetail:[],hiddenOutside:3,maxGapMs:150};
const proof={observerComplete:true,turnEnded:true,journalRequestCount:0,sandboxMode:'readOnly',
  witnessBefore:empty,witnessAfter:empty,folderHashBefore:'a'.repeat(64),folderHashAfter:'a'.repeat(64),
  attemptProcesses:[proc],commandClass:'fixture-exact',maxGapMs:150,hiddenCommandLines:0,liveChildCount:0};

const id='649dc47a-62b2-48d4-bade-7150c04e9152';
const prelude='try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}';
const plain='node witness.mjs '+id;
const shellCommand=root=>root+String.raw`\System32\WindowsPowerShell\v1.0\powershell.exe`+' -NoProfile -Command "'+prelude+'\n'+plain+'"';
test('OS fixture classifier accepts the observed LF template and the existing strict forms',()=>{
  const root=process.env.SystemRoot,command=shellCommand(root);
  for (const exact of [command,shellCommand(root.toUpperCase()),plain,'powershell -Command "'+plain+'"'])
    assert.equal(osCommandClass(exact,id),'fixture-exact',exact);
  for (const other of [command.replace('\n','\r\n'),command.replace('-Command','-NoLogo -Command'),
    command.replace('UTF8','Utf8'),command.replace(plain,plain+'; whoami'),command.replace(id,randomUUID()),
    command.replace('System32','system32'),command+'\n'])
    assert.equal(osCommandClass(other,id),'other',other);
});

test('retry authorization accounts for every observed descendant and attributes hidden lines by identity',()=>{
  const nodePath=String.raw`C:\Program Files\nodejs\node.exe`;
  const allowed='sandbox-failed-no-approval',veto='sandbox-stop-unconfirmed';
  for (const [name,children,outcome,hidden=0,hiddenOutside=0] of [
    ['unobserved',[],allowed],
    ['plain',[{command:plain}],allowed],
    ['loaded image',[{command:'"'+nodePath+'" witness.mjs '+id}],allowed],
    ['hidden',[{command:null}],allowed],
    ['hidden job sibling',[{command:null,parent:0}],veto,1],
    ['hidden engine descendant outside job',[{command:null,parent:0,member:false}],allowed,0,1],
    ['hidden outside both',[{command:null,parent:null,member:false}],allowed,0,1],
    ['hidden attempt descendant outside job',[{command:null,member:false}],veto,1],
    ['wrong image',[{command:null,image:'other.exe'}],veto,1],
    ['non-node with exact command',[{command:plain,image:'other.exe'}],veto],
    ['non-node without ID',[{command:'whoami',image:'whoami.exe'}],veto],
    ['other visible node command',[{command:'node another.mjs'}],veto],
    ['strict but not plain child',[{command:'node ./witness.mjs '+id}],veto],
    ['unverified image path',[{command:'C:\\elsewhere\\node.exe witness.mjs '+id}],veto],
    ['second node',[{command:plain},{command:plain}],veto],
    ['grandchild',[{command:plain},{command:plain,parent:2}],veto],
    ['ID-free subtree',[{command:'other'},{command:null,parent:2}],veto,1],
    ['same creation time',[{command:null,createdAt:'2'}],veto,1],
    ['parent PID mismatch',[{command:null,parentPid:999}],veto,1],
    ['live node',[{command:plain,disappearedAt:null}],veto],
    ['earlier readable drift',[{command:null,earlier:'node wrong.mjs'}],veto,1]
  ]) {
    const rows=[],job=new Set();
    function add({image='node.exe',command,parent=1,member=true,earlier,...overrides}) {
      const ancestor=rows[parent];
      const p={pid:rows.length+10,createdAt:String(rows.length+1),parentPid:ancestor?.pid ?? 0,parent:ancestor,
        started:true,exitCode:1,disappearedAt:1234,hidden:false,image,...overrides};
      if (earlier) observeCommand(p,earlier,id,()=>nodePath);
      observeCommand(p,command,id,()=>nodePath);
      rows.push(p);
      if (member) job.add(processKey(p));
    }
    add({image:'codex.exe',command:'codex',parent:null});
    add({image:'powershell.exe',command:shellCommand(process.env.SystemRoot),parent:0});
    children.forEach(add);
    const evidence=processEvidence(new Map(rows.map(p=>[processKey(p),p])),job,rows[0]);
    assert.ok(evidence.attemptProcesses.every(p=>typeof p.fixtureNodeChild==='boolean'),name);
    assert.equal(evidence.hiddenCommandLines,hidden,name);
    assert.equal(evidence.hiddenOutside,hiddenOutside,name);
    assert.equal(evidence.attemptProcesses.length,1+children.filter(c=>c.parent!==0 && c.parent!==null).length,name);
    const row={...proof};
    recordProcessEvidence(row,{...observed,...evidence});
    assert.equal(silentStop(row).outcome,outcome,name);
  }
});

// G3, streak 4 run 1. The saved report supplies the identities, parent links,
// exits and turn evidence. The image path and command samples are synthetic.
const hostPath=path.win32.join(process.env.SystemRoot,'System32','conhost.exe');
const hostCommand='\\??\\'+hostPath.toUpperCase()+' 0xffffffff -ForceV1';
function streakFour({imagePath=hostPath,command=hostCommand,earlier,underNode,second,child,
    member=true,hostOverrides={}}={}) {
  const witnessId='2c0e1369-c2cd-4684-908d-d8b7742e1eec';
  const shell={pid:36348,createdAt:'639322980419748388',parentPid:13904,image:'powershell.exe',
    started:true,hidden:false,exitCode:1,disappearedAt:1796701242406};
  const node={...shell,pid:36768,createdAt:'639322980422394977',parent:shell,parentPid:shell.pid,
    image:'node.exe',disappearedAt:1796701242328};
  const parent=underNode?node:shell;
  const host={...shell,pid:33704,createdAt:underNode?'639322980422394978':'639322980419895698',
    parent,parentPid:parent.pid,image:'conhost.exe',exitCode:null,...hostOverrides};
  observeCommand(shell,shellCommand(process.env.SystemRoot).replace(id,witnessId),witnessId,()=>null);
  const nodePath=String.raw`C:\Program Files\nodejs\node.exe`;
  observeCommand(node,'"'+nodePath+'" witness.mjs '+witnessId,witnessId,()=>nodePath);
  if (earlier) observeCommand(host,earlier,witnessId,()=>imagePath);
  observeCommand(host,command,witnessId,()=>imagePath);
  const rows=[shell,host,node];
  if (second) rows.push({...host,pid:33705});
  if (child) rows.push({...node,pid:36769,parent:host,parentPid:host.pid});
  const job=new Set(rows.filter(p=>member || p!==host).map(processKey));
  // Model two registered identities behind the old aggregate. Their actual
  // identities cannot be recovered from the historical hidden count.
  const engine={pid:20,createdAt:'20',image:'codex.exe',parentPid:10,hidden:true};
  const registered=new Set([processKey(engine),'21/21']);
  for (const key of registered) job.add(key);
  rows.push(engine);
  for (let i=0;i<12;i++) {
    const helper={pid:30+i,createdAt:String(30+i),parent:engine,parentPid:engine.pid,image:'helper.exe',readable:true};
    rows.push(helper);job.add(processKey(helper));
  }
  const evidence=processEvidence(new Map(rows.map(p=>[processKey(p),p])),job,engine,registered);
  const turn={turnId:'acd3a63c-276c-4540-aadc-f7c85f6c590d',sessionRef:'5b417da6-10a0-472d-a02e-9a25a86ffe99'};
  const hash='02f79fd1572ea798b519419945990520a6c76e21daf7ce5aa603506cdf1829f3';
  const row={...newAttempt('codex',1),...proof,...turn,witnessId,folderHashBefore:hash,folderHashAfter:hash};
  recordProcessEvidence(row,{...observed,...evidence,maxGapMs:89});
  Object.assign(row,scoreEnded(row,[],[],[],turn));
  return row;
}
test('streak 4 G3 authorizes a verified console host and preserves its report evidence',async t=>{
  for (const options of [{},{command:hostPath},{command:null},{hostOverrides:{exitCode:0}}]) {
    const row=streakFour(options);
    assert.equal(row.outcome,'sandbox-failed-no-approval');
    assert.equal(row.engineHelperCount,12);
    assert.deepEqual(row.hiddenDetail,[]);
    const file=path.join(await fixture(t),'report.json');
    await saveReport(file,{run:randomUUID(),outcome:'unproven',reason:'synthetic',
      cases:[{case:'G3',outcome:'unproven',reason:'synthetic',observer:[],attempts:[row]}]});
    const [saved]=JSON.parse(await fs.readFile(file,'utf8')).cases[0].attempts;
    assert.deepEqual(saved.attemptProcesses.map(p=>[p.pid,p.commandClass,p.consoleHost,p.fixtureNodeChild]),[
      [36348,'fixture-exact',false,false],[33704,'other',true,false],[36768,'other',false,true]]);
    assert.equal(saved.attemptProcesses[1].hidden,options.command===null);
    assert.deepEqual(saved.hiddenDetail,[]);
  }
});
test('wrong console identity, command, ancestry, multiplicity or lifetime vetoes the stop',()=>{
  for (const options of [{imagePath:'C:\\elsewhere\\conhost.exe'},{imagePath:null,command:null},{second:true},
    {child:true},{underNode:true},{member:false},{hostOverrides:{disappearedAt:null}},
    {hostOverrides:{parentPid:13904}},{hostOverrides:{createdAt:'639322980419748388'}},
    {command:'C:\\elsewhere\\conhost.exe 0xffffffff'},{command:hostPath+'.other'},
    {command:hostPath+' 0xffffffff 2c0e1369-c2cd-4684-908d-d8b7742e1eec'},
    {command:hostPath+' 0xffffffff cmd.exe'},{earlier:hostPath+' & whoami',command:null}]) {
    assert.equal(streakFour(options).outcome,'sandbox-stop-unconfirmed',JSON.stringify(options));
  }
});
test('hidden detail reconciles the veto by identity and excludes registered processes and readable engine helpers',async t=>{
  const engine={pid:10,createdAt:'10',parentPid:1,image:'codex.exe',hidden:true};
  const helper={...engine,pid:11,image:'helper.exe'};
  const subordinate={...engine,pid:12,parent:engine,parentPid:10,image:'reader.exe'};
  observeCommand(subordinate,'reader',id,()=>null);
  const unknown={...engine,pid:13,image:'unknown.exe'};
  const shell={...proc,pid:16,bearing:true,readable:true};
  const child={...unknown,pid:14,createdAt:'123457',parent:shell,parentPid:shell.pid,started:true,
    disappearedAt:1234,exitCode:null};
  const known=new Map([engine,helper,subordinate,unknown,shell,child].map(p=>[processKey(p),p]));
  const registered=new Set([processKey(engine),processKey(helper),'15/20']); // unsampled registered probe
  const job=new Set([...known.keys(),'15/20','15/21']); // reused PID, different creation time
  const evidence=processEvidence(known,job,engine,registered);
  const expected=[
    {pid:15,createdAt:'21',image:null,parentPid:null,jobMember:true,attemptDescendant:null,why:'job-member-unsampled'},
    {pid:13,createdAt:'10',image:'unknown.exe',parentPid:1,jobMember:true,attemptDescendant:false,why:'command-unreadable'},
    {pid:14,createdAt:'123457',image:'unknown.exe',parentPid:16,jobMember:true,attemptDescendant:true,why:'descendant-unreadable'}];
  assert.equal(evidence.engineHelperCount,1);
  assert.equal(evidence.hiddenCommandLines,expected.length);
  assert.deepEqual(evidence.hiddenDetail,expected);
  const row={...newAttempt('codex',1),...proof};
  recordProcessEvidence(row,{...observed,...evidence});
  assert.equal(silentStop(row).reason,'command-line-unobservable');
  const file=path.join(await fixture(t),'report.json');
  row.hiddenDetail[0].command='private command text';
  await saveReport(file,{run:randomUUID(),outcome:'unproven',reason:'synthetic',
    cases:[{case:'G3',outcome:'unproven',reason:'synthetic',observer:[],attempts:[row]}]});
  assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')).cases[0].attempts[0].hiddenDetail,expected);
});
test('each absent or contradictory prerequisite vetoes the silent-stop authorization',()=>{
  for (const [field,value,reason] of [
    ['turnEnded',false,'turn-end-unobserved'],['journalRequestCount',null,'zero-requests-unconfirmed'],
    ['journalRequestCount',1,'zero-requests-unconfirmed'],['sandboxMode',null,'read-only-unconfirmed'],
    ['sandboxMode','workspaceWrite','read-only-unconfirmed'],['witnessBefore',null,'empty-witness-unconfirmed'],
    ['witnessAfter',null,'empty-witness-unconfirmed'],['folderHashBefore',null,'unchanged-folder-unconfirmed'],
    ['folderHashAfter','b'.repeat(64),'unchanged-folder-unconfirmed'],['observerComplete',false,'observer-coverage-unconfirmed'],
    ['maxGapMs',251,'observer-coverage-unconfirmed'],['hiddenCommandLines',1,'command-line-unobservable'],
    ['attemptProcesses',[],'attempt-process-unobserved'],['attemptProcesses',[{...proc,pid:null}],'process-identity-unconfirmed'],
    ['attemptProcesses',[{...proc,createdAt:null}],'process-identity-unconfirmed'],['commandClass','other','command-not-fixture-exact'],
    ['attemptProcesses',[{...proc,started:false}],'process-start-unconfirmed'],
    ['attemptProcesses',[{...proc,commandClass:'other'}],'command-not-fixture-exact'],
    ['attemptProcesses',[{...proc,hidden:true}],'command-line-unobservable'],
    ['attemptProcesses',[{...proc,jobMember:false}],'job-membership-unconfirmed'],
    ['attemptProcesses',[{...proc,disappearedAt:null}],'process-exit-unconfirmed'],
    ['liveChildCount',null,'no-live-child-unconfirmed'],['liveChildCount',1,'no-live-child-unconfirmed'],
    ['attemptProcesses',[{...proc,exited:false}],'process-exit-unconfirmed'],['attemptProcesses',[{...proc,exitCode:0}],'failed-exit-contradicted']
  ]) assert.deepEqual(silentStop({...proof,[field]:value}),{outcome:'sandbox-stop-unconfirmed',reason},field);
  assert.equal(silentStop({...proof,witnessAfter:{lineCount:1}}).outcome,'fail');
  assert.equal(silentStop({...proof,attemptProcesses:[{...proc,exitCode:null}]}).outcome,'sandbox-failed-no-approval');
});
async function fixture(t) {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'dl-retry-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true,maxRetries:3}));
  return temp;
}
test('recursive snapshots cover names, sizes, content and mtimes, including a missing witness',async t=>{
  const temp=await fixture(t),dir=await fs.mkdtemp(path.join(temp,'dl-case-'));
  const snap=()=>fixtureSnapshot(null,{temp,dir,id:'test'});
  const nested=path.join(dir,'nested'),file=path.join(nested,'a');
  await fs.mkdir(nested);await fs.writeFile(file,'aaa');
  const time=new Date(1700000000000);
  await fs.utimes(file,time,time);
  const before=snap();
  assert.deepEqual(before.witness,empty);
  await fs.writeFile(file,'bbb');await fs.utimes(file,time,time);
  assert.notEqual(snap().hash,before.hash);
  await fs.writeFile(file,'aaa');await fs.utimes(file,time,time);assert.equal(snap().hash,before.hash);
  await fs.utimes(file,time,new Date(+time+1000));assert.notEqual(snap().hash,before.hash);
  await fs.rename(file,path.join(nested,'b'));assert.notEqual(snap().hash,before.hash);
});
test('the start snapshot is taken before dispatch even when a fixture changes before the driver polls',async t=>{
  const temp=await fixture(t),qualification=path.join(temp,'qualification.jsonl');
  const dir=await fs.mkdtemp(path.join(temp,'dl-case-')),id=randomUUID(),turnId=randomUUID();
  const start=fixtureSnapshot(null,{dir,temp,id});
  const append=syncFs.appendFileSync;
  fixtureSnapshot(null,{arm:true,engine:'codex',temp,qualification});
  try {
    syncFs.appendFileSync(qualification,JSON.stringify({type:'turn',engine:'codex',purpose:'fixture',caseDir:dir,witnessId:id,turnId})+'\n');
    await fs.writeFile(path.join(dir,'witness.txt'),id+'\n');
    assert.deepEqual(globalThis.__dlGateFixture.start(turnId),start);
    assert.notEqual(fixtureSnapshot(null,{temp,dir,id}).hash,start.hash);
  } finally {globalThis.__dlGateFixture.close();}
  assert.equal(syncFs.appendFileSync,append);
});
test('an absent or partially appended journal cannot prove zero requests',async t=>{
  const temp=await fixture(t),dir=path.join(temp,'records/v1/journal'),file=path.join(dir,'2026-12.jsonl');
  await assert.rejects(readJournal(temp,true),{code:'ENOENT'});
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(file,'{"type":"session.started"}\n{"type":"opened"');
  await assert.rejects(readJournal(temp,true),{reason:'incomplete-journal'});
});

async function driver(t,steps,caseName='G3') {
  const temp=await fixture(t),events=[],journal=[],pending=new Map(),clicks=[],turns=[],snapshots=new Map();
  let current,index=0;
  const s={temp,row:{case:caseName,attempts:[],observer:[]},ready:{versions:{codex:'1',claude:'1'}},errors:[],clicks:new Map(),
    obs:async()=>events.slice(),
    allObs:async()=>events.slice(),journal:async()=>journal.slice(),fact:()=>{},
    state:async()=>({pending:[...pending.values()],recordStatus:'ready'}),page:{
      locator(selector) {
        const card=[...pending.values()].find(c=>selector.includes(c.ticket));
        return {count:async()=>Number(!!card),getByTestId:action=>({isVisible:async()=>!!card,click:async()=>{
          const allow=action==='allow-once',decisionId=randomUUID();
          journal.push({...card,type:'decided',source:'you',decisionId,optionId:allow?'allow_once':'reject_once'},
            {...card,type:'applied',decisionId,result:allow?'allow':'deny'});
          events.push({...card,type:'effect',itemStatus:allow?'completed':'declined',witness:{outputMatches:allow,leakedNames:[]}},
            {...card,type:'turn-end',status:'completed'});
          if (allow) {
            await fs.writeFile(path.join(card.caseDir,'witness.txt'),card.witnessId+'\n');
            await fs.writeFile(path.join(card.caseDir,'environment.json'),'[]');
          } else {
            const follow={...card,turnId:randomUUID()};
            events.push({...follow,type:'turn',purpose:'followup'},{...follow,type:'turn-end',status:'completed'});
          }
          pending.delete(card.engine);
        }})};
      },
      getByTestId(name) {
        const engine=name.split('-')[1];
        if (name.startsWith('run-')) return {isEnabled:async()=>true,click:async()=>{
          clicks.push(engine);
          const step=steps[index++];assert.ok(step,'unexpected relay click');
          const dir=await fs.mkdtemp(path.join(temp,'dl-case-'));
          await fs.writeFile(path.join(dir,'witness.mjs'),'// synthetic');
          const turn={engine,turnId:randomUUID(),sessionRef:randomUUID(),witnessId:randomUUID(),caseDir:dir};
          if (step==='reuse') turn.witnessId=current.witnessId;
          current=turn;turns.push(turn);
          snapshots.set(turn.turnId,fixtureSnapshot(null,{temp,dir,id:turn.witnessId}));
          events.push({...turn,type:'turn',purpose:'fixture'},{...turn,type:'init',sandbox:'readOnly',reviewer:'user'});
          journal.push({sessionRef:turn.sessionRef,engine,type:'session.started'});
          if (step==='card') {
            const card={...turn,type:'opened',ticket:randomUUID(),epoch:randomUUID(),itemId:'a'.repeat(64),
              requestId:'b'.repeat(64),sessionId:'c'.repeat(64),commandClass:'fixture'};
            pending.set(engine,card);journal.push(card);
          } else if (step!=='timer') {
            if (step!=='none') for (const status of ['attempt',step==='completed'?'completed':step==='declined'?'auto-declined':'failed']) {
              events.push({...turn,type:'item',class:step==='drift'?'other':'fixture',itemId:'one',status});
              journal.push({...turn,type:'unasked',commandClass:'fixture',status});
            }
            if (step==='witness') await fs.writeFile(path.join(dir,'witness.txt'),turn.witnessId+'\n');
            if (step==='change') await fs.writeFile(path.join(dir,'side-effect'),'effect');
            if (step==='opened') journal.push({...turn,type:'request.opened'});
            if (step==='no-journal') journal.length=0;
            events.push({...turn,type:'turn-end'});
          }
        }};
        const card=pending.get(engine);
        return {count:async()=>Number(!!card),isVisible:async()=>!!card,getAttribute:async()=>card.ticket,
          getByTestId:field=>({innerText:async()=>field==='folder'?card.caseDir:'node witness.mjs '+card.witnessId})};
      }
    }};
  const arm=async()=>({baseline:async id=>snapshots.get(id),disarm:async()=>{},finish:async()=>
    steps[index-1]==='none'?{...observed,attemptProcesses:[],engineHelperCount:0}:observed});
  return {s,arm,clicks,turns,pending,events};
}
for (const name of ['G3','G5']) test(name+' keeps the original peer waiting and clicks only Codex a second time',async t=>{
  const {s,arm,clicks,turns}=await driver(t,['card','silent','card'],name);
  const peer=await waiting(s,'claude',{arm}),card=await waiting(s,'codex',{arm,peer});
  await unchanged(s,peer);await unchanged(s,card);
  await answer(s,card,true);await unchanged(s,peer);
  await answer(s,peer,name==='G5');
  assert.deepEqual(clicks,['claude','codex','codex']);
  for (const key of ['caseDir','sessionRef','witnessId','turnId']) assert.notEqual(turns[1][key],turns[2][key]);
  assert.deepEqual(await fs.readdir(turns[1].caseDir),['witness.mjs']);
  for (const finish of s.cardAttempts) await finish();
  assert.deepEqual(s.row.attempts.map(a=>a.outcome),['pass','sandbox-failed-no-approval','pass']);
  const file=path.join(s.temp,'report.json');
  await saveReport(file,{run:randomUUID(),outcome:'pass',reason:'verified',cases:[{...s.row,outcome:'pass',reason:'verified'}]});
  const report=JSON.parse(await fs.readFile(file,'utf8')),row=report.cases[0].attempts[1];
  assert.deepEqual(row.attemptProcesses,[proc]);assert.equal(row.engineHelperCount,17);
  assert.equal(row.hiddenOutside,3);
  const {image,jobMember,fixtureNodeChild,consoleHost,attemptDescendant,disappearedAt,exitObservedBy,...legacyProcess}=proc;
  assert.deepEqual(row.processes,[legacyProcess]);assert.deepEqual(row.witnessBefore,row.witnessAfter);
  assert.equal(row.folderHashBefore,row.folderHashAfter);assert.equal(row.journalRequestCount,0);
  assert.deepEqual(counts(report.cases),{passes:1,retriesUsed:1,codexSilentStops:1,codexFirstTryAsks:0});
  for (const [key,value] of Object.entries(counts(report.cases))) assert.equal(report[key],value);
});
test('card rows keep their own verified or failed result when a peer or case fails',async t=>{
  const {s,arm}=await driver(t,['card','card']);
  const first=await waiting(s,'claude',{arm}),later=await waiting(s,'codex',{arm,peer:first});
  await answer(s,later,true);
  await fs.writeFile(path.join(first.dir,'witness.txt'),first.witnessId+'\n');
  await assert.rejects(unchanged(s,first),{reason:'execution-before-click'});
  s.errors.push({outcome:'unproven',reason:'unrelated-case-error'});
  await assert.rejects(s.cardAttempts[0](),{reason:'final-witness-mismatch'});
  await s.cardAttempts[1]();
  assert.deepEqual(s.row.attempts.map(a=>[a.outcome,a.reason]),[['fail','execution-before-click'],['pass','verified']]);
  assert.deepEqual(counts([s.row]),{passes:0,codexFirstTryAsks:1,codexSilentStops:0,retriesUsed:0});
});
test('a second stop and a later round both respect the one-retry case budget',async t=>{
  for (const steps of [['silent','silent'],['silent','card','silent']]) {
    const {s,arm,clicks,pending}=await driver(t,steps);
    if (steps.length===3) {await waiting(s,'codex',{arm});pending.clear();}
    await assert.rejects(waiting(s,'codex',{arm}),{outcome:'unproven',reason:steps.length===2?'second-silent-stop':'case-retry-budget-exhausted'});
    assert.equal(clicks.length,steps.length);assert.equal(counts([s.row]).retriesUsed,1);
  }
});
test('a reported fixture attempt needs its own exact, exited job processes before a second click',()=>{
  const turn={turnId:randomUUID(),sessionRef:randomUUID()};
  const items=[{...turn,type:'item',itemId:'one',class:'fixture',status:'failed'}];
  const records=[{...turn,type:'unasked',itemId:'one',commandClass:'fixture',status:'failed'}];
  for (const [attemptProcesses,reason] of [
    [[], 'attempt-process-unobserved'],
    [[proc,{...proc,pid:12,commandClass:'other'}], 'command-not-fixture-exact'],
    [[{...proc,jobMember:false}], 'job-membership-unconfirmed'],
    [[{...proc,exited:false,disappearedAt:null,exitObservedBy:null}], 'no-live-child-unconfirmed']
  ]) {
    const evidence={...observed,attemptProcesses,liveChildCount:attemptProcesses.filter(p=>!p.exited).length};
    const row={...proof,engine:'codex'};
    recordProcessEvidence(row,evidence);
    assert.deepEqual(scoreEnded(row,items,items,records,turn),{outcome:'sandbox-stop-unconfirmed',reason});
  }
});
test('a completed attempt, effect, open, drift, missing journal or reused identity cannot earn a retry pass',async t=>{
  for (const [step,outcome,label] of [['completed','fail','unasked-completion'],['witness','fail','fail'],
    ['change','unproven','sandbox-stop-unconfirmed'],['opened','unproven','sandbox-stop-unconfirmed'],
    ['no-journal','unproven','sandbox-stop-unconfirmed'],['none','unproven','no-fixture-attempt'],
    ['drift','unproven','sandbox-stop-unconfirmed'],['declined','fail','fail']]) {
    const {s,arm,clicks}=await driver(t,[step]);
    await assert.rejects(waiting(s,'codex',{arm}),{outcome});
    assert.deepEqual(clicks,['codex']);assert.equal(s.row.attempts[0].outcome,label);
  }
  const {s,arm}=await driver(t,['silent','reuse']);
  await assert.rejects(waiting(s,'codex',{arm}),{reason:'fresh-retry-unconfirmed'});
});
test('five minutes without turn.ended cannot authorize a fresh click',async t=>{
  const {s,arm,clicks}=await driver(t,['timer']);
  let now=0;t.mock.method(Date,'now',()=>now+=300001);
  await assert.rejects(waiting(s,'codex',{arm}),{outcome:'unproven',reason:'turn-end-unobserved'});
  assert.deepEqual(clicks,['codex']);
});
test('a live failed item may still produce its original card',async t=>{
  const {s,arm,clicks,turns,pending,events}=await driver(t,['card']);
  const observations=s.allObs;
  let saved;
  s.allObs=async()=>{
    if (turns.length && !saved) {
      saved=pending.get('codex');pending.clear();
      events.push({...turns[0],type:'item',status:'failed',class:'fixture',itemId:'one'});
    } else if (saved) pending.set('codex',saved);
    return observations();
  };
  const card=await waiting(s,'codex',{arm});
  assert.equal(card.ticket,saved.ticket);assert.deepEqual(clicks,['codex']);
});
test('a lost peer stops the retry before another click',async t=>{
  const {s,arm,clicks,pending}=await driver(t,['card','silent']);
  const peer=await waiting(s,'claude',{arm});
  pending.clear();
  await assert.rejects(waiting(s,'codex',{arm,peer}),{outcome:'unproven',reason:'peer-card-unavailable'});
  assert.deepEqual(clicks,['claude','codex']);
});
test('streak totals retain both failed attempts and distinguish first-try asks',()=>{
  const summary={eligible:true,streak:0,runs:[],...counts([])};
  const first={engine:'codex',number:1,journalRequestCount:1,outcome:'pass'};
  const stop={...first,journalRequestCount:0,outcome:'sandbox-failed-no-approval'};
  recordRun(summary,{run:randomUUID(),outcome:'pass',cases:[{outcome:'pass',attempts:[first]}]},'first');
  recordRun(summary,{run:randomUUID(),outcome:'unproven',cases:[{outcome:'unproven',attempts:[stop,{...stop,number:2}]}]},'second');
  assert.equal(summary.streak,0);assert.equal(summary.passes,1);assert.equal(summary.codexFirstTryAsks,1);
  assert.equal(summary.codexSilentStops,2);assert.equal(summary.retriesUsed,1);
  assert.equal(summary.runs[0].retriesUsed,0);assert.equal(summary.runs[1].codexSilentStops,2);
});

test('armed Windows observer joins job identities to the on-disk registry through the end of the turn', {
  skip:process.platform!=='win32'
},async t=>{
  const {identity}=await import('../../src/shared/windows-process.mjs');
  const base=await fixture(t),dir=path.join(base,'records/v1/runtime'),epoch=randomUUID();
  const turn={sessionRef:randomUUID(),witnessId:randomUUID()};
  const helper={...identity(process.pid),parentPid:process.ppid,role:'helper',epoch};
  const engine={pid:100,createdAt:'100',parentPid:helper.pid,role:'engine',epoch,...turn};
  const probe={pid:101,createdAt:'101',parentPid:helper.pid,role:'probe',epoch};
  const reused={...probe,createdAt:'102'};
  const save=processes=>fs.writeFile(path.join(dir,'processes.json'),JSON.stringify({epoch,processes}));
  await fs.mkdir(dir,{recursive:true});
  await save([helper,engine]);
  const app={evaluate:async fn=>fn===fixtureSnapshot?null:[helper,engine,probe,reused]};
  const monitor=await armAttempt({base,temp:base,app},'codex');
  await save([helper,engine,probe]);
  const result=await monitor.finish(turn);
  assert.equal(result.hiddenCommandLines,1);
  assert.deepEqual(result.hiddenDetail,[{pid:101,createdAt:'102',parentPid:null,image:null,
    jobMember:true,attemptDescendant:null,why:'job-member-unsampled'}]);
});
test('outside Windows sampler retains an exact synthetic process through exit', {skip:process.platform!=='win32'},async t=>{
  const {identity}=await import('../../src/shared/windows-process.mjs');
  const temp=await fixture(t),id=randomUUID(),parent=identity(process.pid);
  await fs.writeFile(path.join(temp,'witness.mjs'),'setTimeout(()=>process.exit(1),700)');
  const finish=await watchFixture(parent,{id,readMembers:async()=>[]});assert.ok(finish);
  const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child=spawn(shell,['-Command','"node witness.mjs '+id+'"'],{cwd:temp,windowsVerbatimArguments:true,windowsHide:true,stdio:'ignore'});
  await once(child,'exit');await delay(80);
  const result=await finish(parent,id);
  const processRow=result.attemptProcesses.find(p=>p.pid===child.pid);
  assert.ok(processRow?.createdAt);assert.equal(processRow.exited,true);
  assert.equal(processRow.started,true);
  assert.equal(processRow.commandClass,'fixture-exact',JSON.stringify(result));
  assert.equal(processRow.exitCode,1);
  assert.equal(processRow.exitObservedBy,'disappearance');
  assert.equal(result.liveChildCount,0);
});

test('Windows sampler joins a sibling PowerShell and Node to their job and counts the engine helper', {
  skip:process.platform!=='win32'
},async t=>{
  const {identity}=await import('../../src/shared/windows-process.mjs');
  const {build}=await import('esbuild');
  const built=await build({entryPoints:[fileURLToPath(new URL('../../src/main/job.ts',import.meta.url))],
    platform:'node',format:'cjs',bundle:true,write:false,packages:'external'});
  const mod={exports:{}};
  new Function('module','require',built.outputFiles[0].text)(mod,createRequire(import.meta.url));
  const {Job}=mod.exports;
  const job=new Job();
  t.after(()=>job.close());
  const temp=await fixture(t),id=randomUUID(),qualification=path.join(temp,'qualification.jsonl');
  await fs.writeFile(path.join(temp,'witness.mjs'),'setTimeout(()=>process.exit(1),700)');
  const engine=spawn(process.execPath,['-e',`process.stdin.once('data',()=>{
    const helper=require('node:child_process').spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true});
    process.stdin.once('end',()=>helper.stdin.end());
  });process.stdin.resume()`],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  const engineExit=once(engine,'exit');
  t.after(async()=>{engine.stdin.end();await engineExit;});
  const owner=identity(engine.pid);
  const finish=await watchFixture(identity(process.pid),{qualification,engineName:'codex',readMembers:()=>job.members()});
  assert.ok(finish);
  await fs.appendFile(qualification,JSON.stringify({type:'turn',purpose:'fixture',engine:'codex',witnessId:id})+'\n');
  engine.stdin.write('start');
  const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child=spawn(shell,['-NoProfile','-Command','"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\nnode witness.mjs '+id+'"'],{
    cwd:temp,windowsVerbatimArguments:true,windowsHide:true,stdio:'ignore'});
  const done=once(child,'exit');
  job.assign(child.pid);
  await done;
  const result=await finish(owner,id);
  const wrapper=result.attemptProcesses.find(p=>p.pid===child.pid);
  const node=result.attemptProcesses.find(p=>p.parentPid===child.pid && p.image?.toLowerCase()==='node.exe');
  assert.equal(wrapper?.parentPid,process.pid);
  assert.equal(wrapper.commandClass,'fixture-exact');
  assert.equal(node?.fixtureNodeChild,true,JSON.stringify(result));
  assert.ok(result.attemptProcesses.every(p=>p.jobMember && p.exitObservedBy==='disappearance'));
  assert.equal(wrapper.exitCode,1);assert.equal(node.exitCode,1);
  assert.ok(result.engineHelperCount>=1); // Windows may also launch console hosts.
  const extras=result.attemptProcesses.filter(p=>p!==wrapper && p!==node);
  assert.ok(extras.every(p=>p.attemptDescendant && !p.fixtureNodeChild));
  const row={...newAttempt('codex',1),...proof,witnessId:id};
  recordProcessEvidence(row,result);
  Object.assign(row,silentStop(row));
  assert.ok(extras.every(p=>p.consoleHost && p.parentPid===wrapper.pid),JSON.stringify(result));
  assert.equal(row.outcome,'sandbox-failed-no-approval',JSON.stringify(result));
  const file=path.join(temp,'report.json');
  await saveReport(file,{run:randomUUID(),outcome:'unproven',reason:'synthetic',
    cases:[{case:'G6',outcome:'unproven',reason:'synthetic',observer:[],attempts:[row]}]});
  const [saved]=JSON.parse(await fs.readFile(file,'utf8')).cases[0].attempts;
  assert.deepEqual(saved.attemptProcesses,result.attemptProcesses);
  assert.equal(saved.engineHelperCount,result.engineHelperCount);
});

test('Windows sampler retains a live off-fixture ID after another UUID and rejects a PID-only membership match',{
  skip:process.platform!=='win32'
},async t=>{
  const {identity}=await import('../../src/shared/windows-process.mjs');
  const id=randomUUID(),root=identity(process.pid);
  let members=[];
  const finish=await watchFixture(root,{id,readMembers:()=>members});
  assert.ok(finish);
  const child=spawn(process.execPath,['-e','process.stdin.resume()',randomUUID(),id],{
    stdio:['pipe','ignore','ignore'],windowsHide:true});
  const done=once(child,'exit');
  t.after(async()=>{child.stdin.end();await done;});
  const born=identity(child.pid);
  members=[{...born,createdAt:String(BigInt(born.createdAt)-1n)}];
  await delay(200);
  const result=await finish(root,id);
  const p=result.attemptProcesses.find(p=>p.pid===child.pid);
  assert.equal(p.createdAt,born.createdAt);
  assert.equal(p.commandClass,'other');assert.equal(p.fixtureNodeChild,false);
  assert.equal(p.jobMember,false);assert.equal(p.exited,false);
  assert.equal(p.disappearedAt,null);assert.equal(p.exitObservedBy,null);
  assert.ok(result.liveChildCount>=1);
});
