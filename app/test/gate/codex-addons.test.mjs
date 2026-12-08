import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {codexStream} from '../adapters/replay.mjs';
import {liveConfigSmoke,launchSmoke} from '../../scripts/codex-live-config-smoke.mjs';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {watchCodexImages} from '../../gate/codex-images.mjs';

test('live-config smoke makes one unmodified launch and records names and counts even when the expected names differ',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'dl-smoke-test-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const fake=codexStream({session:'thread',folder:temp},{config:{config:{
    notify:['C:\\private\\alternate.exe','secret argument'],mcp_servers:{other:{command:'secret command'}}}},
    pages:{first:{data:[{name:'other',tools:{secretTool:{}}}]}}});
  fake.child.stdin.on('data',line=>{
    if (JSON.parse(line).method==='turn/start') fake.push({method:'turn/completed',params:{
      threadId:'thread',turn:{id:fake.turn,status:'completed'}}});
  });
  const result=await liveConfigSmoke({temp,resolve:()=>({bin:'fake'}),launch:(bin,args,opts)=>{
    assert.equal(bin,'fake');assert.deepEqual(args,['app-server']);assert.equal(path.dirname(opts.cwd),temp);
    return {child:fake.child,retire:async()=>{}};
  },watch:(_pid,seen)=>{seen('other.exe');return ()=>seen('late.exe');},settle:async()=>{}});
  assert.equal(result.outcome,'pass');
  assert.equal(result.turnCompleted,true);assert.equal(result.notifyImage,'alternate.exe');
  assert.deepEqual(result.configuredMcpServers,['other']);
  assert.deepEqual(result.mcpServers,[{name:'other',toolCount:1}]);
  assert.deepEqual(result.childImages,['late.exe','other.exe']);
  assert.deepEqual(fake.prompts,['Reply OK without tools']);
  assert.doesNotMatch(JSON.stringify(result),/secret|private|Reply OK/);
  assert.deepEqual(fake.writes.filter(m=>m.method).map(m=>m.method),
    ['initialize','initialized','config/read','thread/start','mcpServerStatus/list','turn/start']);
});

test('image sampling follows only owned Codex descendants, including across parent exit and PID reuse',()=>{
  const row=(pid,parentPid,at,image)=>({pid,parentPid,createdAt:String(at),image});
  const root=row(1,0,10,'DeliveryLoop.exe'),codex=row(2,1,20,'codex.exe'),node=row(3,2,30,'node_repl.exe');
  const external=row(4,0,40,'codex.exe'),unrelated=row(5,4,50,'other.exe'),seen=[];
  let rows=[unrelated,node,external,codex,root];
  const stop=watchCodexImages(root,image=>seen.push(image),()=>rows);
  rows=[row(6,2,31,'codex-computer-use.exe'),row(2,4,70,'codex.exe'),row(7,2,80,'outside.exe'),node,root,external];
  stop();
  assert.deepEqual(seen,['node_repl.exe','codex-computer-use.exe']);
});

test('smoke cleanup waits for its Windows job, including a still-running child',async()=>{
  const server=launchSmoke(process.execPath,['-e',`process.stdin.once('data',()=>{const child=require('node:child_process').spawn(process.execPath,
    ['-e','setInterval(()=>{},60000)'],{stdio:'ignore',windowsHide:true});
    console.log(child.pid);});`],{stdio:'pipe',windowsHide:true});
  const lines=createInterface({input:server.child.stdout});
  let pid;
  try {
    server.child.stdin.write('start\n');
    const [line]=await once(lines,'line');
    pid=Number(line);
    assert.ok(Number.isSafeInteger(pid) && pid>0);
    process.kill(pid,0);
  } finally {await server.retire();lines.close();}
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
