import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {newTalkFolder,talkFolder} from '../../src/shared/check-fixture.mjs';
import {createClaude} from '../../helper/claude.mjs';
import {sessionRouter} from '../../helper/runtime.mjs';
import {temp,event,sdkStream,until} from './replay.mjs';

function localAppData(t) {
  const saved=process.env.LOCALAPPDATA,root=temp(t);
  process.env.LOCALAPPDATA=root;
  t.after(()=>{if(saved===undefined) delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=saved;});
  return root;
}
async function talk(t,overrides={}) {
  localAppData(t);
  const scratch=newTalkFolder(),sdk=sdkStream(),frames=[];
  const ref=randomUUID(),turnId=randomUUID(),session=randomUUID();
  const router=sessionRouter({epoch:'epoch',claude:p=>createClaude(p,'synthetic',sdk.query),
    codex:assert.fail,grandchild:assert.fail,send:(type,f)=>frames.push({type,...f})});
  const send=(type,fields)=>router.receive({type,sessionRef:ref,...fields});
  await send('session.start',{engine:'claude',profile:'talk',caseDir:scratch});
  const message=frame=>sdk.push({session_id:session,...frame});
  const result=send('turn.start',{purpose:'talk',turnId,text:'synthetic question'});
  await until(()=>sdk.prompts.length);
  message({...event('init'),session_id:session,claude_code_version:'2.1.337',tools:[],plugins:[{name:'managed'}],...overrides});
  t.after(()=>send('shutdown',{deadlineMs:5000}));
  return {scratch,sdk,frames,message,send,result,turnId,session};
}
test('talk defers no tools, streams identical text fragments once per event and discards final aggregates',async t=>{
  const r=await talk(t);
  const init=await until(()=>r.frames.find(f=>f.type==='session.started'));
  assert.deepEqual([init.mode,init.tools,init.mcpServers,init.plugins.length],['default',[],[],1]);
  const o=r.sdk.options;
  assert.deepEqual([o.permissionMode,o.settingSources,o.plugins,o.persistSession,o.strictMcpConfig,o.includePartialMessages,
    o.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,o.tools,o.debug],['default',[],[],false,true,true,'1',[],false]);
  assert.deepEqual(JSON.parse(o.extraArgs.settings),{syncClaudeAiPlugins:false});
  assert.equal(o.cwd,r.scratch);
  const hook=await o.hooks.PreToolUse[0].hooks[0](event('hook',{item:'x',cwd:r.scratch,command:'echo synthetic'}),'x');
  assert.equal(hook.hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await o.canUseTool('Bash',{command:'echo synthetic'},{requestId:'req',toolUseID:'x'})).behavior,'deny');
  for (const [uuid,text] of [['part-1','ha'],['part-1','ha'],['part-2','ha']]) {
    r.message({type:'stream_event',uuid,event:{type:'content_block_delta',delta:{type:'text_delta',text}}});
  }
  r.message({type:'assistant',message:{content:[{type:'text',text:'haha'}]}});
  r.message({type:'result',subtype:'success',result:'haha'});
  await r.result;
  assert.deepEqual(r.frames.filter(f=>f.type==='talk.delta').map(f=>[f.turnId,f.seq,f.text]),[[r.turnId,1,'ha'],[r.turnId,2,'ha']]);
  assert.equal(r.frames.at(-1).status,'completed');
  assert.ok(!r.frames.some(f=>f.type==='request.opened'));
  assert.deepEqual(fs.readdirSync(r.scratch),[]);
});
test('talk rejects non-default mode, missing or populated tool/MCP observations before emitting any text',async t=>{
  for (const fault of [{tools:['Bash']},{mcp_servers:[{name:'project'}]},{permissionMode:'plan'},{tools:null},{mcp_servers:null}]) {
    await t.test(JSON.stringify(fault),async sub=>{
      const r=await talk(sub,fault);
      await r.result;
      assert.deepEqual(r.frames.map(f=>[f.type,f.reason]),[['session.ended','setup-error']]);
    });
  }
});
test('talk scratch creation rejects a redirected ancestor before writing to its target',t=>{
  const local=localAppData(t),outside=temp(t);
  fs.symlinkSync(outside,path.join(local,'DeliveryLoop'),'junction');
  assert.throws(()=>newTalkFolder(),/talk-folder/);
  assert.deepEqual(fs.readdirSync(outside),[]);
  assert.throws(()=>talkFolder('C:\\Repos\\synthetic'),/Unsafe/);
});

