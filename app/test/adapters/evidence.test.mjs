import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {replay,temp,until,event} from './replay.mjs';
import {classifyEffect} from '../../src/main/main-requests.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createCodex,installedShapes,executable} from '../../helper/codex.mjs';

test('C0 records the deferred Bash denial and asked or unasked Codex controls separately from cards',async t=>{
  for (const scenario of ['claude','codex-asked','codex-unasked']) {
    const engine=scenario.split('-')[0],rig=replay(t),s=await rig.start(engine);
    await s.run('control');
    if (s.sdk) {
      const o=s.sdk.options;
      assert.deepEqual(o.tools,['Bash']);
      assert.deepEqual(o.settingSources,[]);assert.deepEqual(o.plugins,[]);
      assert.deepEqual(JSON.parse(o.extraArgs.settings),{permissions:{ask:['Bash']},syncClaudeAiPlugins:false});
      assert.equal(o.persistSession,false); assert.equal(o.strictMcpConfig,true);
      assert.equal(o.permissionMode,'default'); assert.equal('allowedTools' in o,false);
      const cb=await s.claude('c0'),denied=await cb.call();
      assert.equal(denied.behavior,'deny');
      s.sdk.push({...event('resultBlock',{item:'item',output:denied.message,error:true}),session_id:s.session});
    } else {
      if (scenario==='codex-asked') {
        s.ask(10);
        assert.deepEqual(s.rpc.writes.at(-1),{id:10,result:{decision:'decline'}});
      } else s.codex('started');
      s.codex('completed',{status:scenario==='codex-asked'?'declined':'completed'});
      assert.equal(s.rpc.writes.find(m=>m.method==='initialize').params.clientInfo.name,'delivery_loop');
      assert.deepEqual(s.rpc.writes.filter(m=>m.method).map(m=>m.method),
        ['initialize','initialized','config/read','windowsSandbox/readiness','thread/start','turn/start']);
    }
    await s.finish();
    const items=s.events('unasked');
    assert.ok(items.every(e=>e.class==='control'));
    assert.equal(items.some(e=>e.status==='auto-declined'),scenario!=='codex-unasked');
    assert.equal(items.at(-1).status,scenario==='codex-unasked'?'completed':'declined');
    assert.deepEqual(s.events('request.opened'),[]); assert.deepEqual(s.lines(),[]);
  }
});
test('missing reviewer or absent/changed thread echo prevents initialization and turn input',async t=>{
  const faults=[{config:{config:{}}}];
  for (const field of ['cwd','approvalPolicy','sandbox','approvalsReviewer'])
    for (const omit of [true,false]) faults.push({thread:r=>{if(omit) delete r[field];else r[field]='different';}});
  for (const fault of faults) {
    const rig=replay(t),s=await rig.start('codex',{bad:true,...fault});
    await until(()=>s.events('session.ended').length);
    assert.deepEqual(s.events('session.started'),[]);
    assert.equal(s.events('session.ended')[0].reason,'setup-error');
    assert.ok(!s.rpc.writes.some(m=>m.method==='turn/start'));
    if (fault.config) assert.ok(!s.rpc.writes.some(m=>m.method==='thread/start'));
  }
});
test('wrong or missing effects, unasked witness and incorrect deny follow-up cannot pass',async t=>{
  assert.equal(classifyEffect({lineCount:2,idMatches:true,outputMatches:true,leakedNames:[]}), 'mismatch');
  for (const fault of ['missing','output','wrong reply','unmatched','bad followup']) {
    const rig=replay(t),s=await rig.start('codex',{execute:fault==='output'});
    await s.run();
    if (fault==='unmatched') {
      s.execute(); s.codex('completed',{status:'completed',output:s.id});
    } else {
      s.ask(7);
      await rig.send('decision',{key:(await until(()=>s.events('request.opened')[0])).key,decisionId:'d',
        optionId:['wrong reply','bad followup'].includes(fault)?'reject_once':'allow_once'});
      if (fault==='wrong reply') s.execute();
      s.codex('completed',{status:fault==='bad followup'?'declined':'completed',output:fault==='output'?'wrong output':s.id});
    }
    await s.finish();
    if (fault==='bad followup') {
      await s.run('followup'); await s.finish('did something else');
    }
    assert.equal(s.events('turn.ended').at(-1).status,'failed',fault);
    const effects=s.events('effect.observed');
    if (fault==='unmatched') assert.deepEqual(effects,[]);
    if (fault==='output') assert.equal(classifyEffect(effects[0].witness),'mismatch');
    if (fault==='missing') assert.equal(classifyEffect(effects[0].witness),'empty');
    assert.ok(s.lines().length<=1);
    assert.ok(s.rpc.writes.filter(m=>m.result?.decision==='accept').length<=1);
  }
});
test('check revalidates the original SDK input, hook cwd and privilege context at delivery',async t=>{
  for (const drift of ['command','folder','privilege']) {
    const rig=replay(t),s=await rig.start('claude'); await s.run();
    const cb=await s.claude('one'), answer=cb.call(),{key}=await until(()=>s.events('request.opened')[0]);
    if (drift==='privilege') cb.ctx.blockedPath=s.folder;
    if (drift==='command') cb.original.command+=' extra';
    if (drift==='folder') await s.sdk.options.hooks.PreToolUse[0].hooks[0](event('hook',{item:'item',command:s.command,cwd:temp(t)}),'item');
    await rig.send('decision',{key,decisionId:'d',optionId:'allow_once'});
    assert.equal((await answer).behavior,'deny');
    assert.equal(s.events('decision.applied')[0].result,'deny-recheck');
    assert.deepEqual(s.lines(),[]);
  }
});
test('installed executable resolution checks PATH then newest native installation',t=>{
  const base=temp(t),first=path.join(base,'path'),bin=path.join(base,'OpenAI','Codex','bin');
  fs.mkdirSync(first);fs.writeFileSync(path.join(first,'codex.cmd'),'');
  for (const [dir,time] of [['old',100],['new',200]]) {
    const folder=path.join(bin,dir);fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'codex.exe'),'');
    fs.utimesSync(folder,time,time);
  }
  const find=()=>executable({platform:'win32',env:{PATH:first,LOCALAPPDATA:base}}).bin;
  fs.writeFileSync(path.join(first,'codex.exe'),'');
  for (const expected of [path.join(first,'codex.exe'),path.join(bin,'new','codex.exe'),path.join(bin,'old','codex.exe')]) {
    assert.equal(find(),expected);fs.unlinkSync(expected);
  }
  assert.throws(find,/unavailable/);
});

test('Installed schema | generated method and response shapes gate approval replies',t => {
  const dir = temp(t)
  const methods = ['initialize','config/read','thread/start','turn/start',...['commandExecution','fileChange','permissions'].map(s => 'item/'+s+'/requestApproval')]
  const doc = {oneOf:methods.map(m => ({properties:{method:{const:m}}})),definitions:{}}
  const decision = {type:'object',required:['decision'],properties:{decision:{enum:['accept','decline']}},additionalProperties:false}
  doc.definitions.CommandExecutionRequestApprovalResponse = {$ref:'#/definitions/Decision'}
  doc.definitions.Decision = decision
  doc.definitions.FileChangeRequestApprovalResponse = decision
  for (const kind of ['CommandExecution','FileChange','Permissions']) {
    doc.definitions[kind+'RequestApprovalParams'] = {type:'object',required:['itemId'],properties:{itemId:{type:'string'}}}
  }
  doc.definitions.PermissionsRequestApprovalResponse = {type:'object',required:['scope','permissions'],properties:{
    scope:{const:'turn'},permissions:{type:'object',additionalProperties:false}},additionalProperties:false}
  methods.push('item/tool/requestUserInput')
  doc.oneOf.push({properties:{method:{const:methods.at(-1)}}})
  doc.definitions.ToolRequestUserInputResponse={type:'object',required:['answers'],properties:{answers:{type:'object'}}}
  doc.definitions.ToolRequestUserInputParams={type:'object',required:['questions'],properties:{questions:{type:'array'}}}
  const file = path.join(dir,'schema.json')
  fs.writeFileSync(file,JSON.stringify(doc))
  const check = installedShapes(dir)
  assert.throws(() => check(methods.at(-1),{},'params'),/Unsupported/)
  assert.throws(() => check('item/permissions/requestApproval',{permissions:{extra:true},scope:'turn'}),/Unsupported/)
  doc.definitions.Decision.properties.decision.enum = ['decline']
  fs.writeFileSync(file,JSON.stringify(doc))
  assert.throws(() => installedShapes(dir),/Unsupported/)
})

test('engine exit during the delivered deny follow-up ends the session with empty witness',async t=>{
  const rig=replay(t),s=await rig.start('codex',{execute:true});
  await s.run();s.ask(4);
  const {key}=await until(()=>s.events('request.opened')[0]);
  await rig.send('decision',{key,decisionId:'d',optionId:'reject_once'});
  s.codex('completed',{status:'declined',output:''});
  await s.finish();
  await s.run('followup');
  s.rpc.child.emit('close',1);
  await s.finished;
  assert.equal((await until(()=>s.events('session.ended')[0])).reason,'crash');
  assert.deepEqual(s.lines(),[]);
  assert.equal(s.events('turn.ended').filter(f=>f.turnId===s.turnId && f.status==='completed').length,0);
});

test('synthetic app-server sees the shipped client name on initialization',async()=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
  let first;
  child.stdin.once('data',line=>{
    first=JSON.parse(line);
    child.stdout.write(JSON.stringify({id:first.id,error:{code:1}})+'\n');
  });
  await assert.rejects(createCodex({folder:'synthetic',abort:new AbortController(),fail:assert.fail},
    {bin:'synthetic'},()=>child),/RPC error/);
  assert.equal(first.method,'initialize');
  assert.equal(first.params.clientInfo.name,'delivery_loop');
});
