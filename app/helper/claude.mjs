// @ts-check
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {query} from '@anthropic-ai/claude-agent-sdk';
import {safeDir,folderMatches} from '../src/shared/check-fixture.mjs';
import {launchEnv,sdkEnv} from '../src/shared/environment.mjs';
import {tracked} from './processes.mjs';

const denial='Denied by Delivery Loop';
/** @param {unknown} value @returns {value is {command:string}} */
function literal(value) {
  const input=/** @type {any} */ (value);
  return input && typeof input.command==='string' && !input.run_in_background &&
    Object.keys(input).every(k=>['command','description','timeout','run_in_background'].includes(k));
}
class Input {
  queue=[];
  waiting=null;
  closed=false;
  put(value) {
    if (this.waiting) { const deliver=this.waiting; this.waiting=null; deliver(value); }
    else this.queue.push(value);
  }
  async *[Symbol.asyncIterator]() {
    while (!this.closed) {
      const value=this.queue.shift() ?? await new Promise(resolve=>{this.waiting=resolve;});
      if (!this.closed) yield value;
    }
  }
  close() { this.closed=true; this.put(null); }
}
export function createClaude(p,exe) {
  const input=new Input(), hooks=new Map();
  let configured=false, current, closed=false;
  function shadow(value) {
    if (value.includes('CLAUDE_SDK_CAN_USE_TOOL_SHADOWED')) {
      p.event('other','shadow-warning');
      p.fail();
    }
  }
  const sdk=query({prompt:input,options:{
    permissionMode: 'default', settingSources: [], plugins: [], strictMcpConfig: true, persistSession: false,
    extraArgs:{settings:JSON.stringify({permissions:{ask:['Bash']},syncClaudeAiPlugins: false})},
    tools:['Bash'],cwd:safeDir(p.folder),env:launchEnv(),pathToClaudeCodeExecutable:exe,
    spawnClaudeCodeProcess(opts) {
      if (!folderMatches(opts.cwd ?? p.folder,p.folder) || path.relative(exe,opts.command)) throw Error('claude-spawn');
      return tracked(exe,opts.args,{cwd:safeDir(p.folder),env:sdkEnv(opts.env),signal:opts.signal,
        stdio:['pipe','pipe','pipe']},p.register);
    },
    stderr:shadow,
    hooks:{PreToolUse:[{hooks:[async (event,id)=>{
      if (event.hook_event_name !== 'PreToolUse') return {};
      const item=event.tool_use_id ?? id, original=event.tool_input;
      if (p.follow) p.followTool=true;
      if (configured && current && event.session_id===p.session && item && (!id || id===item) &&
          event.tool_name==='Bash' && literal(original) && p.classify(original.command,event.cwd)!=='other') {
        hooks.set(item,{turn:p.turnId,cwd:event.cwd,input:structuredClone(original)});
        p.event(p.classify(original.command,event.cwd),'hook-deferred',item);
        return {};
      }
      p.event('other','hook-denied',item);
      return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:denial}};
    }]}]},
    async canUseTool(tool,original,ctx) {
      try {
        const hook=hooks.get(ctx.toolUseID);
        const correlated=hook && hook.turn===p.turnId && isDeepStrictEqual(hook.input,original);
        const result=await p.approve({session:p.session,requestId:ctx.requestId,itemId:ctx.toolUseID,kind:tool,
          summary:original.command,cwd:hook?.cwd,correlated,signal:ctx.signal,canAllow:true,
          privileges:()=>literal(original) && !ctx.agentID && !ctx.blockedPath && isDeepStrictEqual(hook?.input,original)},
        (answer,interrupt)=>answer==='ALLOW' ? {behavior:'allow',updatedInput:original,decisionClassification:'user_temporary'} :
          {behavior:'deny',message:denial,decisionClassification:'user_reject',...(interrupt && {interrupt:true})});
        p.returning(ctx.requestId);
        return result;
      } catch { return {behavior:'deny',message:denial}; }
    }
  }});
  function finish(ok,text='') {
    const turn=current; current=null; turn?.resolve({ok,text});
  }
  function close() { if (!closed) {closed=true; input.close(); sdk.close(); finish(false);} }
  p.kill=close;
  async function consume() {
    try {
      for await (const raw of sdk) {
        const msg=/** @type {any} */ (raw);
        shadow(JSON.stringify(msg));
        if (msg.type==='system' && msg.subtype==='init') {
          if (!msg.session_id || (p.session && msg.session_id!==p.session) || msg.permissionMode!=='default' ||
              msg.claude_code_version!=='2.1.337' || !msg.tools?.includes('Bash') || !Array.isArray(msg.plugins)) {
            await p.stop('setup-error');
            return;
          }
          p.session=msg.session_id;
          if (!configured) p.init({mode:'default',tools:msg.tools,plugins:msg.plugins.map(x=>x.name),
            mcpServers:msg.mcp_servers.map(x=>x.name)});
          configured=true;
        }
        if (msg.session_id && p.session && msg.session_id!==p.session) throw Error('claude-session');
        for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
          if (msg.type==='assistant' && block.type==='tool_use') {
            p.item('attempt',{itemId:block.id,command:block.input?.command,cwd:p.folder});
          }
          if (msg.type==='user' && block.type==='tool_result') {
            const hook=hooks.get(block.tool_use_id);
            const output=typeof block.content==='string' ? block.content :
              Array.isArray(block.content) ? block.content.filter(b=>b.type==='text').map(b=>b.text).join('\n') : '';
            p.item('completion',{itemId:block.tool_use_id,cwd:hook?.cwd,command:hook?.input.command,output,
              status:block.is_error ? (output.includes(denial) ? 'declined':'failed') : 'completed'});
          }
        }
        if (msg.type==='result') finish(configured && msg.subtype==='success' && !msg.is_error,msg.result);
      }
    } catch { if (!closed) p.fail(); }
    finally { finish(false); if (!closed) p.fail(); }
  }
  void consume();
  return {
    close,
    async turn(text) {
      if (current || closed) return {ok:false};
      current=Promise.withResolvers();
      const result=current.promise;
      input.put({type:'user',session_id:p.session ?? '',parent_tool_use_id:null,message:{role:'user',content:text}});
      return result;
    }
  };
}
