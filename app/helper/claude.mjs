// @ts-check
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {query as sdkQuery} from '@anthropic-ai/claude-agent-sdk';
import {safeDir,folderMatches,talkFolder} from '../src/shared/check-fixture.mjs';
import {launchEnv,sdkEnv} from '../src/shared/environment.mjs';
import {tracked} from './processes.mjs';

const denial='Denied by Delivery Loop';
/** @param {unknown} value @returns {value is {command:string}} */
function literal(value) {
  const input=/** @type {any} */ (value);
  return input && typeof input.command==='string' &&
    (input.run_in_background===undefined || input.run_in_background===false) &&
    (input.description===undefined || typeof input.description==='string') &&
    (input.timeout===undefined || Number.isSafeInteger(input.timeout) && input.timeout>0) &&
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
export function createClaude(p,exe,query=sdkQuery,onInvalidInit=()=>{}) {
  const talk=p.profile==='talk';
  const folder=()=>talk ? talkFolder(p.folder):safeDir(p.folder);
  const callbacks=new Map(), fragments=new Set();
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
    extraArgs:{settings:JSON.stringify({...(!talk && {permissions:{ask:['Bash']}}),syncClaudeAiPlugins: false})},
    tools:talk ? []:['Bash'],includePartialMessages:talk,debug:false,cwd:folder(),
    env:{...launchEnv(),...(talk && {CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1'})},pathToClaudeCodeExecutable:exe,
    spawnClaudeCodeProcess(opts) {
      if (!folderMatches(opts.cwd ?? p.folder,p.folder) || path.relative(exe,opts.command)) throw Error('claude-spawn');
      return tracked(exe,opts.args,{cwd:folder(),env:sdkEnv(opts.env),signal:opts.signal,
        stdio:['pipe','pipe','pipe']},p.register);
    },
    stderr:shadow,
    hooks:{PreToolUse:[{hooks:[async (event,id)=>{
      if (event.hook_event_name !== 'PreToolUse') return {};
      const item=event.tool_use_id ?? id, original=event.tool_input;
      const previous=hooks.get(item);
      if (p.follow) p.followTool=true;
      if (!talk && configured && current && event.session_id===p.session && item && (!id || id===item) &&
          event.tool_name==='Bash' && literal(original) && p.classify(original.command,event.cwd)!=='other') {
        if (previous && (previous.turn!==p.turnId || previous.cwd!==event.cwd || !isDeepStrictEqual(previous.input,original))) {
          hooks.delete(item);
          p.fail();
        } else {
          hooks.set(item,{turn:p.turnId,cwd:event.cwd,input:structuredClone(original)});
          p.event(p.classify(original.command,event.cwd),'hook-deferred',item);
          return {};
        }
      }
      hooks.delete(item);
      p.event('other','hook-denied',item);
      return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:denial}};
    }]}]},
    async canUseTool(tool,original,ctx) {
      try {
        const hook=hooks.get(ctx.toolUseID);
        if (talk) return {behavior:'deny',message:denial};
        if (p.ended) return {behavior:'deny',message:denial,interrupt:true};
        const {signal,...context}=ctx;
        const binding={tool,original,context,session:p.session,turn:hook?.turn ?? p.turnId,cwd:hook?.cwd};
        const prior=callbacks.get(ctx.requestId);
        if (prior) {
          if (!isDeepStrictEqual(prior.binding,binding)) {
            p.fail();
            return {behavior:'deny',message:denial,interrupt:true};
          }
          const abort=()=>prior.controller.abort();
          if (signal?.aborted) abort();
          signal?.addEventListener('abort',abort,{once:true});
          try {
            const result=await prior.answer;
            return signal?.aborted && result.behavior==='allow' ? {behavior:'deny',message:denial,interrupt:true} : result;
          }
          finally { signal?.removeEventListener('abort',abort); }
        }
        const snapshot=structuredClone(binding);
        const controller=new AbortController();
        const correlated=hook && hook.turn===p.turnId && isDeepStrictEqual(hook.input,original);
        const answer=p.approve({session:p.session,requestId:ctx.requestId,itemId:ctx.toolUseID,kind:tool,
          summary:original.command,cwd:hook?.cwd,correlated,signal:AbortSignal.any([controller.signal,ctx.signal]),canAllow:true,
          privileges:()=>literal(original) && !ctx.agentID && !ctx.blockedPath && !ctx.mcpServer &&
            hooks.get(ctx.toolUseID)?.turn===p.turnId && isDeepStrictEqual(hooks.get(ctx.toolUseID)?.input,original)},
        (answer,interrupt)=>answer==='ALLOW' ? {behavior:'allow',updatedInput:original,decisionClassification:'user_temporary'} :
          {behavior:'deny',message:denial,decisionClassification:'user_reject',...(interrupt && {interrupt:true})});
        callbacks.set(ctx.requestId,{binding:snapshot,controller,answer});
        const result=await answer;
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
        if (!talk) shadow(JSON.stringify(msg));
        if (msg.type==='system' && msg.subtype==='init') {
          if (!msg.session_id || (p.session && msg.session_id!==p.session) || msg.permissionMode!=='default' ||
              msg.claude_code_version!=='2.1.337' || !Array.isArray(msg.tools) || !Array.isArray(msg.mcp_servers) ||
              (talk ? msg.tools.length!==0 || msg.mcp_servers.length!==0 : !msg.tools.includes('Bash')) || !Array.isArray(msg.plugins)) {
            onInvalidInit();
            await p.stop('setup-error');
            return;
          }
          p.session=msg.session_id;
          if (!configured) p.init({mode:'default',tools:msg.tools,plugins:msg.plugins.map(x=>x.name),
            mcpServers:msg.mcp_servers.map(x=>x.name)});
          configured=true;
        }
        if (msg.session_id && p.session && msg.session_id!==p.session) throw Error('claude-session');
        if (talk && configured && current && msg.session_id===p.session && !msg.parent_tool_use_id &&
            msg.type==='stream_event' && msg.event?.type==='content_block_delta' &&
            msg.event.delta?.type==='text_delta' && typeof msg.event.delta.text==='string' && !fragments.has(msg.uuid)) {
          if (msg.uuid) fragments.add(msg.uuid);
          p.delta(msg.event.delta.text);
        }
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
        if (msg.type==='result') {
          if (!configured) { await p.stop('setup-error'); return; }
          finish(msg.subtype==='success' && !msg.is_error,talk ? '' : msg.result);
        }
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
