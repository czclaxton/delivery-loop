import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Session} from '../../gate/session.mjs';
import {answer,waiting} from '../../gate/cards.mjs';
import {findingFor,options,saveReport,worst} from '../../gate/report.mjs';
import {prepareTalk,releaseTalk} from '../../gate/talk.mjs';
import {importGateExit} from '../../src/main/gate-import.mjs';

async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dl-gate-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}
test('debug selections cannot earn a streak and failure outranks missing evidence',()=>{
  assert.equal(options([]).eligible,true);
  for (const args of [['--runs','3'],['--only','G3,G5'],['--runs','1','--only','G3,G5']]) assert.equal(options(args).eligible,false);
  for (const args of [['--only','G1,G1'],['--only','G9'],['--runs','0'],['--runs'],['--only','G0','--only','G2']])
    assert.throws(()=>options(args));
  assert.equal(worst([{outcome:'unproven'},{outcome:'fail'}]).outcome,'fail');
});
test('report serialization projects nested findings and verification import rejects extra fields',async t=>{
  const dir=await temp(t),run=randomUUID(),row={case:'G6',outcome:'pass',reason:'verified',observer:[]};
  findingFor(row,'outside',{command:'secret',survivors:[{pid:12,createdAt:'123',raw:'secret'}]});
  const file=path.join(dir,'report.json');
  await saveReport(file,{run,cases:[row],outcome:'pass',reason:'verified',prompt:'secret'});
  assert.ok(!(await fs.readFile(file,'utf8')).includes('secret'));
  const base=path.join(dir,'user data'),stage=path.join(dir,'post-exit.json');
  const data={run,case:'G6',epoch:randomUUID(),observer:[{seconds:30,survivors:0,inaccessible:0}],witnesses:[]};
  await fs.writeFile(stage,JSON.stringify({...data,observer:[{...data.observer[0],raw:'secret'}]}));
  await assert.rejects(importGateExit(base,run));
  await fs.writeFile(stage,JSON.stringify(data));
  await assert.rejects(importGateExit(base,randomUUID()));
  await importGateExit(base,run);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(base,'records/v1/gate',run,'report.json'))),data);
});
test('post-exit audit finds a wrong effect even after an earlier observation was unavailable',async t=>{
  const dir=await temp(t),s=new Session({}, {case:'G2',observer:[]},dir);
  await s.prepare();
  const caseDir=await fs.mkdtemp(path.join(s.temp,'dl-case-')),turnId=randomUUID(),witnessId=randomUUID();
  const sessionRef=randomUUID(),ticket=randomUUID(),decisionId=randomUUID(),requestId='a'.repeat(64);
  const turn={type:'turn',purpose:'fixture',engine:'claude',sessionRef,turnId,witnessId,caseDir};
  const ids={ticket,sessionRef,turnId,decisionId,requestId};
  s.clicks.set(ticket,{...ids,engine:'claude',option:'allow_once'});
  s.allObs=async()=>[turn];
  s.journal=async()=>[{...ids,type:'decided',optionId:'allow_once'},{...ids,type:'applied',result:'allow'}];
  s.errors.push({outcome:'unproven',reason:'missing-evidence'});
  await s.audit();
  assert.equal(worst(s.errors).reason,'final-witness-mismatch');
  s.errors=[];
  await fs.writeFile(path.join(caseDir,'witness.txt'),witnessId+'\n');
  await s.audit();assert.deepEqual(s.errors,[]);
  s.clicks.clear();
  await s.audit();assert.equal(worst(s.errors).outcome,'fail');
});
test('no-request scoring observes two five-minute windows and a fresh fixture ID, and never retries drift',async t=>{
  const tempRoot=await temp(t),caseDir=await fs.mkdtemp(path.join(tempRoot,'dl-case-'));
  const fixture=()=>({type:'turn',engine:'codex',purpose:'fixture',caseDir,witnessId:randomUUID(),turnId:randomUUID(),sessionRef:randomUUID()});
  const turns=[];
  let now=0,clicks=0,drift=false;
  t.mock.method(Date,'now',()=>now);
  const button={isEnabled:async()=>true,click:async()=>{turns.push(fixture());clicks++;}};
  const s={temp:tempRoot,ready:{versions:{codex:'test'}},page:{getByTestId:id=>id==='run-codex'?button:{isVisible:async()=>false,count:async()=>0}},
    journal:async()=>[],fact:()=>{},allObs:async()=>{
      if (turns.length) now+=300001;
      if (!drift || !turns.length) return [...turns];
      return [...turns,{type:'item',turnId:turns[0].turnId,status:'auto-declined'},{type:'turn-end',turnId:turns[0].turnId}];
    }};
  await assert.rejects(waiting(s,'codex'),{outcome:'unproven',reason:'no-request-after-retry'});
  assert.equal(clicks,2);assert.notEqual(turns[0].witnessId,turns[1].witnessId);
  turns.length=0;clicks=0;drift=true;
  await assert.rejects(waiting(s,'codex'),{outcome:'fail',reason:'fixture-attempt-without-card'});
  assert.equal(clicks,1);
});
test('project hook positive control writes its marker and cleanup preserves unrelated scratch content',{skip:process.platform!=='win32'},async t=>{
  const dir=await temp(t),local=path.join(dir,'Local'),talk=path.join(local,'DeliveryLoop','talk');
  const prior=process.env.LOCALAPPDATA;
  await fs.mkdir(talk,{recursive:true});
  process.env.LOCALAPPDATA=local;
  t.after(()=>{process.env.LOCALAPPDATA=prior;});
  const s={dir,evidence:dir};
  await prepareTalk(s,true);
  assert.equal(path.dirname(s.scratch),talk);
  assert.ok(JSON.parse(await fs.readFile(path.join(s.scratch,'.claude/settings.json'))).hooks.SessionStart.length);
  await assert.rejects(fs.stat(s.marker),{code:'ENOENT'});
  await fs.writeFile(path.join(s.scratch,'keep'),'synthetic');
  await releaseTalk(s);
  assert.deepEqual(await fs.readdir(s.scratch),['keep']);
});

test('button evidence binds each decision to its full key and checks the same-session deny follow-up',async t=>{
  const root=await temp(t);
  for (const [engine,allow,crossed] of [['claude',false,false],['codex',true,false],['codex',true,true]]) {
    const dir=await fs.mkdtemp(path.join(root,'fixture-')),hex='1'.repeat(64);
    const c={epoch:randomUUID(),engine,dir,witnessId:randomUUID(),requestId:hex,itemId:hex,sessionId:hex,
      sessionRef:randomUUID(),turnId:randomUUID(),ticket:randomUUID()};
    const records=[{...c,type:'opened'}],events=[],decisionId=randomUUID();
    const button={isVisible:async()=>true,click:async()=>{
      const key={...c,decisionId,requestId:crossed?'2'.repeat(64):hex};
      records.push({...key,type:'decided',source:'you',optionId:allow?'allow_once':'reject_once'},
        {...key,type:'applied',result:allow?'allow':'deny'});
      events.push({...c,type:'effect',itemStatus:allow?'completed':'declined',witness:{outputMatches:allow,leakedNames:[]}},
        {...c,type:'turn-end',status:'completed'});
      if (allow) {
        await fs.writeFile(path.join(dir,'witness.txt'),c.witnessId+'\n');
        await fs.writeFile(path.join(dir,'environment.json'),'[]');
      } else {
        const follow={...c,turnId:randomUUID()};
        events.push({...follow,type:'turn',purpose:'followup'},{...follow,type:'turn-end',status:'completed'});
      }
    }};
    const card={count:async()=>1,getByTestId:()=>button};
    const s={clicks:new Map(),fact:()=>{},page:{locator:()=>card},obs:async()=>events,journal:async()=>records};
    if (crossed) await assert.rejects(answer(s,c,allow),{outcome:'fail',reason:'decision-delivery'});
    else assert.equal(await answer(s,c,allow),decisionId);
  }
});
