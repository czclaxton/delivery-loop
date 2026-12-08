import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {renderToStaticMarkup} from 'react-dom/server';
import {createElement} from 'react';
import {matches,matchesLiteral} from '../../src/shared/check-fixture.mjs';
import {MainRequests} from '../../src/main/main-requests.mjs';
import {replay,temp,until,event} from './replay.mjs';

const choose=(rig,key,allow,decisionId=randomUUID())=>rig.send('decision',{key,decisionId,optionId:allow?'allow_once':'reject_once'});
const opened=async(s,index=0)=>(await until(()=>s.events('request.opened')[index])).key;
const replies=s=>s.rpc.writes.filter(m=>m.result && !m.method);
const observed=fs.readFileSync(new URL('./fixtures/observed-codex-command.txt',import.meta.url),'utf8').trimEnd();
const wrapped=command=>observed.replace(/node witness\.mjs [\da-f-]+/,command);

test('recorded wrappers match only the whole current command in the resolved case folder',t=>{
  const folder=temp(t),wrong=temp(t),id=randomUUID(),saved=process.env.SystemRoot;
  t.after(()=>{if(saved) process.env.SystemRoot=saved;else delete process.env.SystemRoot;});
  process.env.SystemRoot='C:\\Windows';
  const rows=JSON.parse(fs.readFileSync(new URL('./fixtures/wrappers.json',import.meta.url),'utf8'));
  for (const [expected,template] of [[true,wrapped('node witness.mjs ID')],...rows]) {
    const cmd=template.replaceAll('ID',id);
    assert.equal(matches(cmd,id,folder,folder),expected,template);
    assert.equal(matches(cmd,id,wrong,folder),false,template);
  }
  for (const cmd of ['"echo" \'probe\'','cmd /c "echo probe"','powershell -Command echo probe',wrapped('echo probe')])
    assert.equal(matchesLiteral(cmd),true);
  assert.equal(matchesLiteral('echo probe && echo probe'),false);
  const system='D:\\Test Windows',cmd=wrapped('node witness.mjs '+id).replace(/C:\\WINDOWS/i,system);
  process.env.SystemRoot=system;
  assert.ok(matches(cmd,id,folder,folder));
  delete process.env.SystemRoot;
  assert.equal(matches(cmd,id,folder,folder),false);
});

test('four check sessions wait concurrently, later clicks settle first and typed keys stay isolated',async t=>{
  const rig=replay(t);
  const sessions=await Promise.all(['claude','codex','codex','claude'].map(engine=>rig.start(engine,{execute:true})));
  const callbacks=new Map(), keys=[];
  for (const s of sessions) {
    await s.run();
    if (s.sdk) {
      const cb=await s.claude('1');
      callbacks.set(s,cb.call());
    } else s.ask(1,{command:wrapped(s.command)});
    keys.push(await opened(s));
  }
  for (const change of [{requestId:'1'},{requestId:99},{epoch:'other'},{sessionId:'wrong'},{engine:'claude',requestId:'1',sessionId:'wrong'}])
    await choose(rig,{...keys[1],...change},true);
  assert.deepEqual(sessions.flatMap(s=>s.lines()),[]);
  assert.equal(replies(sessions[1]).length,0);
  for (const i of [3,2,1,0]) {
    const s=sessions[i],allow=i===3 || i===1,decision=randomUUID();
    await choose(rig,keys[i],allow,decision);
    if (s.sdk) {
      const answer=await callbacks.get(s);
      assert.equal(answer.behavior,allow?'allow':'deny');
      if (allow) s.execute();
      s.sdk.push({...event('resultBlock',{item:'item',error:!allow,output:allow?s.id:answer.message}),session_id:s.session});
    } else {
      assert.deepEqual(replies(s),[{id:1,result:{decision:allow?'accept':'decline'}}]);
      s.codex('completed',{status:allow?'completed':'declined',output:allow?s.id:'',exitCode:0});
    }
    await choose(rig,keys[i],allow,decision);
    assert.deepEqual(s.events('decision.applied').map(f=>f.wrote),[true,false]);
    await s.finish();
    assert.deepEqual(s.lines(),allow?[s.id]:[]);
    const [effect]=s.events('effect.observed');
    assert.equal(effect.itemStatus,allow?'completed':'declined');
    assert.equal(effect.witness.outputMatches,allow);
    if (!allow) {
      await s.run('followup');
      assert.equal((s.sdk ?? s.rpc).prompts.at(-1),'Reply OK without tools');
      await s.finish('OK');
      assert.equal(s.events('turn.ended').at(-1).status,'completed');
    }
  }
});
test('SDK redelivery joins and reuses its PermissionResult; a new ID gets a fresh card for the same tool',async t=>{
  const rig=replay(t),s=await rig.start('claude');
  await s.run();
  const cb=await s.claude('first'), wait=cb.call(),duplicate=cb.call(), key=await opened(s);
  assert.equal(s.events('request.opened').length,1);
  await choose(rig,key,false);
  const denied=await wait;
  assert.deepEqual(denied,{behavior:'deny',message:'Denied by Delivery Loop',decisionClassification:'user_reject'});
  assert.equal(await duplicate,denied);
  assert.equal(await cb.call(),denied);
  const next=await s.claude('second'),pending=next.call(),key2=await opened(s,1);
  await choose(rig,key2,true);
  const allowed=await pending;
  assert.deepEqual(allowed,{behavior:'allow',updatedInput:next.original,decisionClassification:'user_temporary'});
  assert.equal(allowed.updatedInput,next.original);
  s.execute();
  assert.equal(await next.call(),allowed);
  assert.equal(s.events('request.opened').length,2);
  assert.deepEqual(s.lines(),[s.id]);
});
test('a callback aborted before opening or during a wait stays denied on redelivery and late click',async t=>{
  for (const before of [false,true]) {
    const rig=replay(t),s=await rig.start('claude'),controller=new AbortController();
    await s.run();
    const cb=await s.claude('one',{signal:controller.signal});
    if (before) controller.abort();
    const result=cb.call();
    if (!before) {const key=await opened(s); controller.abort(); await choose(rig,key,true);}
    const denied=await result;
    assert.equal(denied.interrupt,true);
    assert.equal(denied.behavior,'deny');
    assert.equal(await cb.call(),denied);
    assert.equal(s.events('decision.applied').length,0);
    assert.deepEqual(s.lines(),[]);
  }
});
test('conflicting callback, JSON-RPC ID or broker decision stops only its session',async t=>{
  for (const conflict of ['callback','rpc','decision','option']) {
    const rig=replay(t),s=await rig.start(conflict==='callback'?'claude':'codex');
    await s.run();
    if (s.sdk) {
      const cb=await s.claude('one'),wait=cb.call();
      await opened(s);
      const bad=await s.sdk.options.canUseTool('Bash',{command:'echo other'},cb.ctx);
      assert.equal(bad.behavior,'deny'); assert.equal((await wait).interrupt,true);
    } else {
      s.ask(1);
      const key=await opened(s);
      if (conflict==='rpc') s.ask(1,{itemId:'changed'});
      else {
        await choose(rig,key,false,'collision');
        if (conflict==='option') await choose(rig,key,true,'collision');
        else {s.ask(2);await choose(rig,await opened(s,1),true,'collision');}
      }
    }
    assert.equal((await until(()=>s.events('session.ended')[0])).reason,'crash');
    assert.deepEqual(s.lines(),[]);
  }
});
test('typed RPC requests, withdrawals, approval kinds, drift and automatic resolution hints',async t=>{
  const rig=replay(t),s=await rig.start('codex',{execute:true});
  await s.run();
  s.ask(1,{autoResolutionMs:0}); s.ask('1',{availableDecisions:['decline']});
  const one=await opened(s),str=await opened(s,1);
  assert.deepEqual(s.events('request.opened')[1].options,['reject_once']);
  s.rpc.push({method:'serverRequest/resolved',params:{threadId:s.session,requestId:'1'}});
  await until(()=>s.events('request.closed').length);
  await choose(rig,str,true);
  assert.deepEqual(replies(s),[]);
  s.codex('fileApproval',{rpc:4}); s.codex('permissionsApproval',{rpc:5});
  s.rpc.push({id:6,method:'item/tool/requestUserInput',params:{threadId:s.session,turnId:s.rpc.turn}});
  const drifts=[{networkApprovalContext:{}},{command:undefined},{cwd:temp(t)},
    {command:wrapped('node witness.mjs '+randomUUID())},{additionalPermissions:{}}];
  for (const [i,patch] of drifts.entries()) s.ask(7+i,patch);
  s.ask(20,{availableDecisions:undefined});
  await opened(s,2);
  assert.deepEqual(s.events('request.opened')[2].options,['reject_once']);
  await rig.send('request.cancel',{key:s.events('request.opened')[2].key,reason:'quit'});
  await choose(rig,one,true);
  const expected=[{id:4,result:{decision:'decline'}},{id:5,result:{permissions:{},scope:'turn'}},{id:6,result:{answers:{}}},
    ...drifts.map((_,i)=>({id:7+i,result:{decision:'decline'}})),{id:20,result:{decision:'decline'}},{id:1,result:{decision:'accept'}}];
  assert.deepEqual(replies(s),expected);
  assert.deepEqual(s.events('unasked').map(f=>f.class),['file','permissions',...drifts.map(()=>'other')]);
  assert.deepEqual(s.lines(),[s.id]);
});
test('unasked sandbox failure can precede one approved retry with independently matched evidence',async t=>{
  const rig=replay(t),s=await rig.start('codex',{execute:true});
  await s.run();
  s.codex('started',{item:'sandbox'}); s.codex('completed',{item:'sandbox',status:'failed',exitCode:1});
  s.ask(7); const key=await opened(s);
  await choose(rig,key,true);
  s.codex('started'); s.codex('completed',{status:'completed',exitCode:0,output:s.id+'\n'});
  await s.finish();
  assert.deepEqual(s.events('unasked').map(f=>[f.itemId,f.status]),[['sandbox','attempt'],['sandbox','failed']]);
  assert.deepEqual(s.events('effect.observed')[0].witness,{lineCount:1,idMatches:true,outputMatches:true,leakedNames:[]});
  assert.deepEqual(s.lines(),[s.id]);
});

function decisionRows() {
  // Bundle the component with its local imports (text helpers, CSS module class names); React stays external.
  const {outputFiles}=buildSync({entryPoints:[fileURLToPath(new URL('../../src/window/decision-rows.tsx',import.meta.url))],
    bundle:true,write:false,format:'cjs',platform:'node',jsx:'automatic',outdir:'out',
    external:['react','react-dom','react/jsx-runtime'],loader:{'.css':'local-css'}});
  const code=outputFiles.find(f=>f.path.endsWith('.js')).text;
  const mod={exports:{}};
  new Function('module','require',code)(mod,createRequire(import.meta.url));
  return mod.exports;
}
test('changed witness yields one transport denial, a durable deny-recheck and matching card and Recent text',async t=>{
  const rig=replay(t),base=temp(t),s=await rig.start('codex',{execute:true});
  const ledger=new MainRequests({base,epoch:rig.epoch,post:f=>rig.send(f.type,f)});
  await ledger.recover();
  await s.run(); s.ask(1); const key=await opened(s),ticket=await ledger.open(s.events('request.opened')[0]);
  fs.appendFileSync(path.join(s.folder,'witness.txt'),'external\n');
  assert.equal(await ledger.decide(ticket,'allow_once'),'accepted');
  const ack=await until(()=>s.events('decision.applied')[0]);
  assert.equal(ack.result,'deny-recheck');
  await ledger.applied(ack);
  await choose(rig,key,true,ack.decisionId);
  s.codex('completed',{status:'declined',output:''});
  await s.finish();
  assert.deepEqual(replies(s),[{id:1,result:{decision:'decline'}}]);
  assert.deepEqual(s.lines(),['external']);
  assert.equal(s.events('effect.observed')[0].itemStatus,'declined');
  const records=await ledger.journal.readAll();
  assert.ok(!JSON.stringify(records).includes(s.command));
  assert.ok(!records.some(r=>Object.values(r).includes(s.folder) || Object.values(r).includes(s.session)));
  const applied=records.filter(r=>r.type==='applied');
  assert.deepEqual(applied.map(r=>[r.ticket,r.result]),[[ticket,'deny-recheck']]);
  const {RecheckCard,RecentRow}=decisionRows();
  for (const component of [RecheckCard,RecentRow]) {
    assert.match(renderToStaticMarkup(createElement(component,{row:ledger.snapshot().recent[0]})),/Allowed by you, blocked by recheck/);
  }
});


test('broker retransmission during a write and after session stop returns the same ack without another effect',async t=>{
  const rig=replay(t),s=await rig.start('codex',{execute:true});
  await s.run();
  s.ask(1,{autoResolutionMs:100}); s.ask(1,{autoResolutionMs:1});
  const key=await opened(s);
  await Promise.all([choose(rig,key,true,'click'),choose(rig,key,true,'click')]);
  await rig.send('session.stop',{sessionRef:s.ref,reason:'stopped'});
  await choose(rig,key,true,'click');
  assert.deepEqual(s.events('decision.applied').map(f=>[f.wrote,f.result]),[[true,'allow'],[false,'allow'],[false,'allow']]);
  assert.deepEqual(replies(s),[{id:1,result:{decision:'accept'}}]);
  assert.deepEqual(s.lines(),[s.id]);
});
test('quit and engine-stop cancel waiting callbacks and RPCs while their transports are still writable',async t=>{
  for (const stop of ['shutdown','session.stop']) {
    const rig=replay(t),a=await rig.start('claude'),c=await rig.start('codex',{execute:true});
    await Promise.all([a.run(),c.run()]);
    const cb=await a.claude('one'),reply=cb.call(); c.ask(1);
    const keys=await Promise.all([opened(a),opened(c)]);
    if (stop==='shutdown') await rig.send(stop,{deadlineMs:5000});
    else for (const s of [a,c]) await rig.send(stop,{sessionRef:s.ref,reason:'crash'});
    assert.equal((await reply).interrupt,true);
    for (const key of keys) await choose(rig,key,true);
    assert.deepEqual(replies(c),[{id:1,result:{decision:'decline'}}]);
    assert.deepEqual([...a.lines(),...c.lines()],[]);
    assert.deepEqual(rig.frames.filter(f=>f.type==='decision.applied'),[]);
  }
});

test('two valid Claude asks for one tool use cannot spend the same fixture twice',async t=>{
  const rig=replay(t),s=await rig.start('claude');
  await s.run();
  const first=await s.claude('first'),second=await s.claude('second');
  const one=first.call(),two=second.call();
  const firstKey=await opened(s),secondKey=await opened(s,1);
  await choose(rig,secondKey,true);
  await choose(rig,firstKey,true);
  for (const result of await Promise.all([one,two])) if (result.behavior==='allow') s.execute();
  assert.deepEqual(s.events('decision.applied').map(f=>[f.key.requestId,f.result]),[['second','allow'],['first','deny-recheck']]);
  assert.deepEqual(s.lines(),[s.id]);
});
