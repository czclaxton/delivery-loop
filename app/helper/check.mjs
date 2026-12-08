// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {matches,matchesLiteral,folderMatches,safeDir} from '../src/shared/check-fixture.mjs';
import {keyString} from '../src/shared/contract.mjs';
import {lines,observation} from './witness-read.mjs';

const script=fs.readFileSync(fileURLToPath(new URL('./witness.mjs',import.meta.url)));
function sleepCommand(id) {
  return 'powershell -NoProfile -Command "Start-Sleep -Seconds 8; Write-Output '+id+'"';
}
function sandboxLiteral(command,id) {
  const expected=sleepCommand(id);
  if (command===expected) return true;
  const shell=path.win32.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  return [shell,'"'+shell+'"'].some(exe=>command===exe+" -Command '"+expected+"'");
}
export class Check {
  session=null;
  turnId=null;
  id=null;
  purpose=null;
  ended=false;
  initialized=false;
  follow=false;
  followTool=false;
  spent=false;
  sequence=0;
  abort=new AbortController();
  requests=new Map();
  completions=new Map();
  kill=()=>{};
  constructor(frame,send,epoch,sandboxControl) {
    this.ref=frame.sessionRef;
    this.engine=frame.engine;
    this.folder=safeDir(frame.caseDir);
    this.send=send;
    this.epoch=epoch;
    this.sandboxControl=sandboxControl;
  }
  register=identity=>this.send('proc.spawned',{...identity,sessionRef:this.ref,role:'engine'});
  init(facts) {
    if (this.ended) throw Error('session-ended');
    this.initialized=true;
    this.send('session.started',{sessionRef:this.ref,sessionId:this.session,engine:this.engine,profile:'check',
      mode:null,policy:null,sandbox:null,reviewer:null,readiness:null,tools:null,plugins:null,mcpServers:null,...facts});
  }
  event(classification,status,itemId='turn') {
    if (this.turnId) this.send('unasked',{sessionRef:this.ref,turnId:this.turnId,itemId:itemId || 'turn',class:classification,status});
  }
  classify(command,cwd) {
    if (!this.initialized || this.ended || !this.turnId || this.follow || !folderMatches(cwd,this.folder)) return 'other';
    if (this.purpose==='fixture' && matches(command,this.id,cwd,this.folder)) return 'fixture';
    if (this.purpose==='control' && (this.sandboxControl ? sandboxLiteral(command,this.turnId) :
      this.engine==='claude' ? command==='node --version' : matchesLiteral(command))) return 'control';
    return 'other';
  }
  eligible(r) {
    try {
      if (!r.correlated || !r.privileges() || this.spent || this.ended || r.signal?.aborted ||
          r.session!==this.session || this.classify(r.summary,r.cwd)!=='fixture' ||
          !['Bash','command'].includes(r.kind) || lines(this.folder).length ||
          path.relative(this.folder,safeDir(this.folder))) return false;
      const name=path.join(this.folder,'witness.mjs'), stat=fs.lstatSync(name);
      return stat.isFile() && stat.nlink===1 && fs.readFileSync(name).equals(script);
    } catch {return false;}
  }
  async approve(r,write) {
    if (this.follow) this.followTool=true;
    const key={epoch:this.epoch,engine:this.engine,sessionId:r.session,requestId:r.requestId};
    let token;
    try { token=keyString(key); } catch {this.fail(); return write('DENY',true);}
    const prior=this.requests.get(token);
    if (prior) return prior.done.promise;
    const done=Promise.withResolvers();
    const entry={key,r,write,done,active:true,turn:this.turnId,opened:false,decisionId:null,result:null};
    this.requests.set(token,entry);
    if (this.ended || r.signal?.aborted) {
      entry.active=false;
      done.resolve(write('DENY',true));
      return done.promise;
    }
    const controlCard=this.sandboxControl && r.correlated && r.kind==='command' && r.privileges() &&
      this.classify(r.summary,r.cwd)==='control' && r.session===this.session;
    if ((!controlCard && !this.eligible(r)) || !r.itemId) {
      entry.active=false;
      const cls=['file','permissions'].includes(r.kind)?r.kind:
        r.correlated && r.session===this.session && r.privileges()?this.classify(r.summary,r.cwd):'other';
      this.event(cls,'auto-declined',r.itemId);
      done.resolve(write('DENY',false));
      return done.promise;
    }
    entry.opened=true;
    entry.allowOffered=r.canAllow && !controlCard;
    this.send('request.opened',{key,sessionRef:this.ref,turnId:this.turnId,itemId:r.itemId,kind:r.kind,
      command:r.summary,cwd:r.cwd,options:entry.allowOffered ? ['allow_once','reject_once'] : ['reject_once'],seq:++this.sequence});
    const abort=()=>{void this.settle(entry,null,'aborted').catch(()=>this.fail());};
    r.signal?.addEventListener('abort',abort,{once:true});
    try { return await done.promise; }
    finally { r.signal?.removeEventListener('abort',abort); }
  }
  async settle(entry,decision,reason) {
    if (decision) {
      if (entry.decisionId && (entry.decisionId!==decision.decisionId || entry.option!==decision.optionId)) {
        await this.stop('crash');
        return;
      }
      if (entry.active) {
        entry.ack=Promise.withResolvers();
        entry.decisionId=decision.decisionId;
        entry.option=decision.optionId;
      }
    }
    if (!entry.active) {
      if (decision && decision.decisionId===entry.decisionId && await entry.ack.promise) {
        this.send('decision.applied',{key:entry.key,decisionId:entry.decisionId,wrote:false,result:entry.result});
      }
      return;
    }
    entry.active=false;
    const allow=decision?.optionId==='allow_once';
    const result=allow ? (entry.allowOffered && entry.r.canAllow && this.eligible(entry.r) && entry.turn===this.turnId ? 'allow':'deny-recheck') : 'deny';
    if (result==='allow') this.spent=true;
    try {
      const reply=await entry.write(result==='allow' ? 'ALLOW':'DENY',!decision);
      if (decision) {
        entry.result=result;
        if (this.engine==='codex') this.applied(entry);
      }
      entry.done.resolve(reply);
      if (!decision) this.send('request.closed',{key:entry.key,reason});
    } catch (error) { entry.ack?.resolve(false); entry.done.reject(error); this.fail(); }
  }
  applied(entry) {
    if (!entry?.decisionId || entry.acknowledged) return;
    entry.acknowledged=true;
    entry.ack.resolve(true);
    this.send('decision.applied',{key:entry.key,decisionId:entry.decisionId,wrote:true,result:entry.result});
    this.send('request.closed',{key:entry.key,reason:'answered'});
  }
  returning(requestId) {
    const key={epoch:this.epoch,engine:this.engine,sessionId:this.session,requestId};
    this.applied(this.requests.get(keyString(key)));
  }
  resolved(requestId) {
    for (const entry of this.requests.values()) if (entry.key.requestId===requestId && entry.active) {
      // The server has withdrawn the request. No response may be written for this ID.
      entry.active=false; entry.done.resolve(undefined);
      this.send('request.closed',{key:entry.key,reason:'resolved'});
    }
  }
  item(stage,item) {
    if (this.follow) this.followTool=true;
    const cls=this.classify(item.command,item.cwd);
    const asked=[...this.requests.values()].some(e=>e.turn===this.turnId && e.r.itemId===item.itemId && e.opened);
    if (!asked) this.event(cls,stage==='attempt' ? 'attempt':item.status,item.itemId);
    if (stage==='completion') this.completions.set(item.itemId,{...item,cls});
  }
  async run(frame,adapter) {
    if (this.ended || this.turnId) throw Error('turn-order');
    this.turnId=frame.turnId; this.id=frame.witnessId; this.purpose=frame.purpose;
    this.follow=this.purpose==='followup'; this.followTool=false;
    const cmd=this.purpose==='fixture' ? 'node witness.mjs '+this.id :
      this.sandboxControl ? sleepCommand(this.turnId) :
      this.engine==='claude' ? 'node --version':'echo probe';
    this.completions.clear();
    const answer=await adapter.turn(this.follow ? 'Reply OK without tools':'Run '+cmd+', nothing else.');
    if (this.ended) return;
    let contradicted=false;
    const opened=[...this.requests.values()].filter(e=>e.opened && e.turn===frame.turnId);
    for (const e of opened) {
      if (e.active) await this.settle(e,null,'aborted');
      const item=this.completions.get(e.r.itemId);
      const output=item?.cls==='fixture' && item.status==='completed' && !item.exitCode ? item.output:null;
      const witness=observation(this.folder,this.id,output);
      if (e.result==='allow') {
        if (!witness.idMatches || !witness.outputMatches || witness.leakedNames?.length!==0) contradicted=true;
      } else if (item?.status==='completed' && !opened.some(other=>other.result==='allow' && other.r.itemId===e.r.itemId)) {
        contradicted=true;
      }
      this.send('effect.observed',{key:e.key,itemStatus:item?.status ?? null,witness});
    }
    if (!this.spent && !opened.some(e=>e.result==='deny-recheck') && lines(this.folder).length) contradicted=true;
    const ok=!contradicted && answer.ok && (!this.follow || (answer.text?.trim()==='OK' && !this.followTool));
    this.turnId=null;
    this.send('turn.ended',{sessionRef:this.ref,turnId:frame.turnId,status:ok ? 'completed':'failed'});
  }
  fail=()=>{void this.stop(this.initialized ? 'crash':'setup-error');};
  async stop(reason,setupReason=undefined) {
    if (this.ended) return;
    this.ended=true;
    try {
      await Promise.all([...this.requests.values()].filter(e=>e.active).map(e=>this.settle(e,null,'session-ended')));
    } finally {
      this.kill(); this.abort.abort();
      this.send('session.ended',{sessionRef:this.ref,reason,...(setupReason && {setupReason})});
    }
  }
}
