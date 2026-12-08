import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {appServerRpc,executable,mcpToolCounts} from '../helper/codex.mjs';
import {safeDir} from '../src/shared/check-fixture.mjs';
import {api,checked,closeHandle,withProcess} from '../src/shared/windows-process.mjs';
import {activeCount,extendedLimits} from '../src/main/job-layout.mjs';
import {addonImages,watchLaunch} from '../gate/codex-images.mjs';

const expected={notifyImage:'codex-computer-use.exe',mcpServers:['codex_app','codex_apps','cua_repl','node_repl'],
  childImages:addonImages};

const createJob=api('void *CreateJobObjectW(void *security, void *name)');
const setJob=api('int SetInformationJobObject(void *job, int cls, void *data, uint32_t size)');
const assignJob=api('int AssignProcessToJobObject(void *job, void *process)');
const stopJob=api('int TerminateJobObject(void *job, uint32_t code)');
const queryJob=api('int QueryInformationJobObject(void *job, int cls, void *data, uint32_t size, void *written)');
export function launchSmoke(bin,args,options) {
  const job=checked(createJob(null,null),'smoke-job');
  let child;
  try {
    const limits=extendedLimits();
    checked(setJob(job,9,limits,limits.length),'smoke-job-limits');
    child=spawn(bin,args,options);
    child.on('error',()=>{});
    withProcess(child.pid,0x0101,h=>checked(assignJob(job,h),'smoke-job-assign'));
  } catch (error) {child?.kill();closeHandle(job);throw error;}
  return {child,async retire(){
    try {
      checked(stopJob(job,1),'smoke-job-stop');
      const deadline=Date.now()+5000,accounting=Buffer.alloc(48);
      for (;;) {
        checked(queryJob(job,1,accounting,accounting.length,null),'smoke-job-accounting');
        if (activeCount(accounting)===0) break;
        if (Date.now()>=deadline) throw Error('smoke-cleanup');
        await delay(50);
      }
    } finally {closeHandle(job);}
  }};
}

export async function liveConfigSmoke({temp=os.tmpdir(),resolve=executable,launch=launchSmoke,watch=watchLaunch,settle=delay}={}) {
  const result={outcome:'unproven',reason:'launch',expected,notifyImage:null,configuredMcpServers:null,
    mcpServers:null,childImages:null,turnCompleted:false};
  let server,rpc,stopWatch,timer;
  const images=new Set();
  try {
    const cwd=await fs.mkdtemp(path.join(temp,'dl-codex-smoke-'));
    const {bin}=resolve();
    server=await launch(bin,['app-server'],{cwd,windowsHide:true,stdio:'pipe'});
    const {child}=server;
    const completion=Promise.withResolvers();
    let threadId,turnId,early;
    rpc=appServerRpc(child,async m=>{
      if (m.id!==undefined) {
        const reply=m.method==='item/permissions/requestApproval'?{result:{permissions:{},scope:'turn'}}:
          ['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(m.method)?
            {result:{decision:'decline'}}:{error:{code:-32601,message:'Unsupported request'}};
        await rpc.send({id:m.id,...reply});
      } else if (m.method==='turn/completed' && m.params?.threadId===threadId) {
        if (turnId===undefined) early=m.params.turn;
        else if (m.params.turn?.id===turnId) completion.resolve(m.params.turn.status);
      }
    },()=>completion.resolve(null));
    result.reason='image-observation';
    stopWatch=watch(child.pid,image=>images.add(image));
    timer=setTimeout(()=>{rpc.close();completion.resolve(null);},120000);
    result.reason='config-read';
    await rpc.initialize();
    const {config}=await rpc.call('config/read',{includeLayers:false});
    if (!config || typeof config!=='object' || Array.isArray(config)) throw Error();
    if (config.notify!=null) {
      if (!Array.isArray(config.notify)) throw Error();
      if (config.notify.length) {
        const image=path.win32.basename(config.notify[0]);
        if (!/^[\w.-]+$/.test(image) && !/^[^<>:"|?*\x00-\x1f]+\.(?:exe|cmd|bat|com)$/i.test(image)) throw Error();
        result.notifyImage=image;
      }
    }
    const servers=config.mcp_servers ?? {};
    if (typeof servers!=='object' || Array.isArray(servers)) throw Error();
    result.configuredMcpServers=Object.keys(servers).sort();
    result.reason='thread-start';
    const thread=await rpc.call('thread/start',{cwd,approvalPolicy:'on-request',sandbox:'read-only'});
    threadId=thread?.thread?.id;
    if (typeof threadId!=='string' || !threadId) throw Error();
    result.reason='mcp-status';
    await settle(4000);
    const counts=await mcpToolCounts(rpc.call);
    result.mcpServers=[...counts].map(([name,toolCount])=>({name,toolCount})).sort((a,b)=>a.name.localeCompare(b.name));
    result.reason='turn';
    const turn=await rpc.call('turn/start',{threadId,input:[{type:'text',text:'Reply OK without tools'}]});
    turnId=turn?.turn?.id;
    if (typeof turnId!=='string' || !turnId) throw Error();
    if (early?.id===turnId) completion.resolve(early.status);
    if (await completion.promise!=='completed') throw Error();
    result.turnCompleted=true;
    await settle(3000); // Include the notify process dispatched at turn completion.
    if (rpc.closed) throw Error();
    result.outcome='pass';result.reason='observed';
  } catch { /* Only the bounded stage is reported. */ }
  finally {
    clearTimeout(timer);
    try {
      if (stopWatch) {stopWatch();result.childImages=[...images].sort();}
    } catch {result.outcome='unproven';result.reason='image-observation';}
    rpc?.close();
    try {await server?.retire();} catch {result.outcome='unproven';result.reason='smoke-cleanup';}
  }
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const result=await liveConfigSmoke({temp:safeDir(os.tmpdir())});
  console.log(JSON.stringify(result,null,2));
  process.exitCode=result.outcome==='pass'?0:2;
}
