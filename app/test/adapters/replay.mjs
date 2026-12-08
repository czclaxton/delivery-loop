import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {sessionRouter} from '../../helper/runtime.mjs';
import {createClaude} from '../../helper/claude.mjs';
import {createCodex,discoverCodexServers} from '../../helper/codex.mjs';
import {safeDir} from '../../src/shared/check-fixture.mjs';
import {fromHelper} from '../../src/shared/wire.mjs';

const fixtures=fs.readFileSync(new URL('./fixtures/replay.jsonl',import.meta.url),'utf8').trim().split(/\r?\n/).map(JSON.parse);
export function event(name,vars={}) {
  const {name:label,...template}=fixtures.find(row=>row.name===name);
  return JSON.parse(JSON.stringify(template),(_,v)=>typeof v==='string' && v.startsWith('$')?vars[v.slice(1)]:v);
}
export function temp(t,prefix='dl-case-') {
  const root=safeDir(os.tmpdir()), dir=fs.mkdtempSync(path.join(root,prefix));
  t.after(()=>{
    assert.equal(path.relative(root,safeDir(dir)),path.basename(dir));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return dir;
}
// At least 3000 ticks, and up to 10 s of wall time: S15 added config and MCP status round trips before a
// Codex thread starts, and parallel test files can starve a fixed tick budget. performance.now is used
// because some tests mock Date.now.
export async function until(read,ms=10000) {
  const end=performance.now()+ms;
  for (let i=0;i<3000 || performance.now()<end;i++) {
    const result=read();
    if (result) return result;
    await tick();
  }
  assert.fail('Missing replay event');
}
export function sdkStream() {
  const events=[],prompts=[];
  let wake,closed=false,options;
  const push=msg=>{events.push(msg);wake?.();};
  function query(args) {
    options=args.options;
    void (async()=>{for await (const m of args.prompt) prompts.push(m.message.content);})();
    return {
      close(){closed=true;wake?.();},
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          if (!events.length) await new Promise(resolve=>{wake=resolve;});
          else yield events.shift();
        }
      }
    };
  }
  return {query,push,prompts,get options(){return options;}};
}
export function codexStream(s,overrides) {
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stderr:new PassThrough(),stdout:new PassThrough(),
    kill(){this.stdout.end();this.stderr.end();this.stdin.end();}});
  const push=frame=>child.stdout.write(JSON.stringify(frame)+'\n');
  const writes=[],prompts=[];
  let turn;
  child.stdin.on('data',line=>{
    const m=JSON.parse(line);
    writes.push(m);
    if (m.result?.decision==='accept' && overrides.execute) s.execute();
    const reply=result=>push({id:m.id,result});
    switch (m.method) {
      case 'initialize': reply({}); break;
      case 'config/read': reply(overrides.config ?? event('config')); break;
      case 'mcpServerStatus/list': reply(overrides.pages?.[m.params.cursor ?? 'first'] ?? {data:[{name:'node_repl',tools:{}}]}); break;
      case 'windowsSandbox/readiness': reply({status:'ready'}); break;
      case 'thread/start': {
        const result=event('thread',{cwd:s.folder});
        result.thread.id=s.session;
        overrides.thread?.(result);
        reply(result);
        break;
      }
      case 'turn/start':
        prompts.push(m.params.input[0].text);
        turn=randomUUID();
        reply({turn:{id:turn,status:'inProgress'}});
        break;
    }
  });
  return {child,writes,push,prompts,get turn(){return turn;}};
}
export function replay(t,observe=()=>{}) {
  const frames=[],sessions=new Map(),epoch=randomUUID();
  let discovery;
  const router=sessionRouter({epoch,grandchild:assert.fail,send(type,fields){
    const f={v:1,epoch,type,...fields};
    assert.ok(fromHelper(f,{epoch}).ok,type);
    frames.push(f); observe(f);
  },claude(p){
    const s=sessions.get(p.ref);
    s.sdk=sdkStream();
    const adapter=createClaude(p,'synthetic',s.sdk.query);
    s.sdk.push({...event('init'),session_id:s.session,claude_code_version:'2.1.337',...s.overrides.init});
    return adapter;
  },codex(p){
    const s=sessions.get(p.ref);
    s.rpc=codexStream(s,s.overrides);
    discovery??=discoverCodexServers('synthetic',s.folder,()=>{},()=>codexStream(s,{}).child);
    return discovery.then(serverNames=>createCodex(p,{serverNames,check:(_,value)=>value},()=>s.rpc.child));
  }});
  const send=(type,fields)=>router.receive({v:1,epoch,type,...fields});
  async function start(engine,overrides={}) {
    const ref=randomUUID(),folder=temp(t),session=randomUUID(),id=randomUUID();
    fs.copyFileSync(new URL('../../helper/witness.mjs',import.meta.url),path.join(folder,'witness.mjs'));
    const s={ref,folder,session,id,engine,overrides};
    sessions.set(ref,s);
    await send('session.start',{engine,sessionRef:ref,caseDir:folder,profile:'check'});
    s.events=type=>frames.filter(f=>(f.sessionRef===ref || f.key?.sessionId===session) && f.type===type);
    if (!overrides.bad) await until(()=>s.events('session.started').length);
    s.run=async(purpose='fixture')=>{
      s.turnId=randomUUID();
      const stream=s.rpc ?? s.sdk, previous=stream.prompts.length;
      s.finished=send('turn.start',{sessionRef:ref,turnId:s.turnId,purpose,...(purpose==='fixture' && {witnessId:id})});
      await until(()=>stream.prompts.length>previous);
      s.command=purpose==='fixture'?'node witness.mjs '+id:engine==='claude'?'node --version':'echo probe';
    };
    s.codex=(name,vars={},patch={})=>{
      const m=event(name,{cwd:folder,item:'item',command:s.command,turn:s.rpc.turn,...vars});
      if (m.params) Object.assign(m.params,{threadId:session},patch);
      s.rpc.push(m);
      return m;
    };
    s.ask=(rpc,patch={})=>s.codex('commandApproval',{rpc},{availableDecisions:['accept','decline'],...patch});
    s.claude=async(requestId,overrides={})=>{
      const original={command:s.command},item='item',ctx={toolUseID:item,requestId,signal:new AbortController().signal,...overrides};
      const hook=event('hook',{item,cwd:folder,command:s.command});
      hook.session_id=session;
      const deferred=await s.sdk.options.hooks.PreToolUse[0].hooks[0](hook,item);
      assert.deepEqual(deferred,{});
      return {original,ctx,call:()=>s.sdk.options.canUseTool('Bash',original,ctx)};
    };
    s.finish=async(text='')=>{
      if (s.rpc) {
        if (text) s.codex('ok',{}, {item:{id:'answer',type:'agentMessage',text}});
        s.codex('end');
      } else s.sdk.push({...event('result',{text}),session_id:session});
      await s.finished;
    };
    s.execute=()=>{
      fs.appendFileSync(path.join(folder,'witness.txt'),id+'\n');
      fs.writeFileSync(path.join(folder,'environment.json'),'[]');
      return id+'\n';
    };
    s.lines=()=>fs.existsSync(path.join(folder,'witness.txt'))?fs.readFileSync(path.join(folder,'witness.txt'),'utf8').trimEnd().split('\n'):[];
    return s;
  }
  t.after(()=>send('shutdown',{deadlineMs:5000}));
  return {start,send,frames,epoch};
}

