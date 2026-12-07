import {utilityProcess} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fromHelper,toHelper} from '../shared/wire.mjs';
import {MainRequests,classifyEffect} from './main-requests.mjs';
import {safeDir,newTalkFolder} from '../shared/check-fixture.mjs';
import {launchEnv} from '../shared/environment.mjs';
import {verifyManifest} from './manifest.mjs';
import type {Job} from './job';
import type {listNotes} from './notes/index.mjs';

type Engine='claude'|'codex';
type Purpose='control'|'fixture'|'followup'|'talk';
type Session={ref:string,engine:Engine,dir:string,purpose:Purpose,turn:string,id:string,sessionId?:string,
  denied:boolean,allowed:boolean,sandbox:boolean,completed:boolean,controlAsked:boolean,controlFinished:boolean,attempted:boolean,retried:boolean};

export class HelperHost {
  readonly epoch=randomUUID();
  readonly requests:MainRequests;
  readonly resources=path.join(process.resourcesPath,'helper');
  private job:Job;
  private child:Electron.UtilityProcess;
  private live=new Map<string,Session>();
  private talkSession:Session|null=null;
  private talkClosing=false;
  private talk={messages:[] as {role:'user'|'assistant',turnId:string,text:string}[],activeTurnId:null as string|null,lastSeq:0};
  private controls=new Set<Engine>();
  private tail=Promise.resolve();
  private timer:ReturnType<typeof setInterval>;
  private shutdownDone=false;
  private stopping=false;
  private armed=false;
  private termination:Promise<void>;
  private launch:Promise<void>;
  private syntheticRequest:{nonce:string,offset:number,resolve:Function,reject:Function};
  helper:any={status:'starting',runtime:null,nodeVersion:null};
  engines:any[]=['claude','codex'].map(name=>({name,version:null,mode:null,policy:null,sandbox:null,reviewer:null,pluginCount:null,status:'unknown'}));
  rev=0;
  private notes:Awaited<ReturnType<typeof listNotes>>;
  constructor(private base:string,private qualify:boolean,private notify:(rev:number)=>void,private showError:(msg:string)=>void,
      notesConfigured:boolean,private repoOpens:()=>number,private pushDelta:(frame:{v:1,turnId:string,seq:number,text:string})=>void=()=>{}) {
    this.notes={configured:notesConfigured,rows:[]};
    this.requests=new MainRequests({base,epoch:this.epoch,post:frame=>this.post(frame)});
  }
  private changed() { this.notify(++this.rev); }
  private engine(name:Engine) { return this.engines.find(e=>e.name===name); }
  private observe(type:string,fields:object) {
    if (this.qualify) fs.appendFileSync(path.join(this.base,'qualification.jsonl'),JSON.stringify({type,...fields})+'\n');
  }
  private ordered<T>(task:()=>Promise<T>) {
    const result=this.tail.then(task);
    this.tail=result.then(()=>{},()=>{});
    return result;
  }
  private post(frame) {
    if (!toHelper(frame,{epoch:this.epoch}).ok || !this.armed) throw Error('helper-send');
    this.child.postMessage(frame);
  }
  private send(type:string,fields={}) { this.post({type,epoch:this.epoch,v:1,...fields}); }
  start() { this.launch=this.initialize(); return this.launch; }
  private async initialize() {
    try {
      await this.requests.recover();
      await verifyManifest(this.resources,path.join(__dirname,'helper-manifest.json'));
      if (this.stopping) return;
      const {Job}=await import('./job');
      this.job=new Job();
      const cwd=safeDir(fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-helper-')));
      this.child=utilityProcess.fork(path.join(this.resources,'helper/index.mjs'),
        [this.epoch,String(process.pid),this.qualify?'qualify':'normal'],
        {env:launchEnv(),execArgv:[],stdio:['ignore','ignore','ignore'],cwd,serviceName:'Delivery Loop helper'});
      this.child.on('message',f=>{
        if (!this.armed || !fromHelper(f,{epoch:this.epoch}).ok) return;
        void this.ordered(()=>this.receive(f).catch(e=>this.handleError(e)));
      });
      this.child.once('exit',()=>{
        this.armed=false;
        if (!this.stopping) void this.ordered(()=>this.fail(Error('helper-exited')));
      });
      await new Promise<void>((resolve,reject)=>{
        this.child.once('spawn',resolve);
        this.child.once('exit',()=>reject(Error('helper-launch')));
      });
      const id=this.job.assign(this.child.pid);
      this.requests.register('helper',id.pid,id.createdAt,process.pid,undefined);
      this.armed=true;
      this.send('armed');
      this.timer=setInterval(()=>void this.ordered(()=>this.requests.tick().catch(e=>this.handleError(e))),200);
    } catch(e) {await this.fail(e);}
  }
  private async handleError(error) {
    if (error?.code==='write-error') {
      this.changed();
      this.showError('record-write-error');
    } else await this.fail(error);
  }
  private async fail(error) {
    if (this.helper.status==='down') return;
    this.helper.status='down';
    this.armed=false;
    this.live.clear(); this.talkSession=null; this.talk.activeTurnId=null;
    for (const e of this.engines) e.status='unavailable';
    this.changed();
    this.showError(error instanceof Error ? error.message:'helper-error');
    this.child?.kill();
    try {await this.requests.crash();} finally {this.changed(); await this.terminateJob();}
  }
  snapshot() {
    return {v:1,rev:this.rev,helper:this.helper,engines:this.engines,...this.requests.snapshot(),
      talk:structuredClone(this.talk),notes:this.notes};
  }
  updateNotes(notes:typeof this.notes) {
    this.notes=notes;
    this.changed();
    return {v:1,...notes,rev:this.rev};
  }
  busy() { return this.requests.closeAction(this.live.size)==='hide'; }
  async decide(ticket,option) {
    const status=await this.ordered(async()=>this.stopping?'stopping':this.requests.decide(ticket,option));
    this.changed(); return status;
  }
  run(engine:Engine) {
    if (!this.requests.journal.canAccept()) return 'write-error';
    if (this.stopping || !this.armed || this.helper.status!=='ready' || !this.engine(engine).version ||
        this.engine(engine).status==='unavailable') return 'unavailable';
    if (!this.controls.has(engine) && [...this.live.values()].some(s=>s.engine===engine && s.purpose==='control')) return 'busy';
    this.newSession(engine,this.controls.has(engine)?'fixture':'control');
    return 'accepted';
  }
  talkSend(text:string) {
    if (!this.requests.journal.canAccept()) return 'write-error';
    if (this.stopping || !this.armed || !this.engine('claude').version || !text.trim()) return 'unavailable';
    if (this.talk.activeTurnId || this.talkClosing) return 'busy';
    let s:Session;
    try { s=this.talkSession ?? this.newSession('claude','talk'); }
    catch { return 'unavailable'; }
    this.talkSession=s;
    s.turn=randomUUID();
    Object.assign(this.talk,{activeTurnId:s.turn,lastSeq:0});
    this.talk.messages.push({role:'user',turnId:s.turn,text});
    this.send('turn.start',{sessionRef:s.ref,turnId:s.turn,purpose:'talk',text});
    this.changed();
    return 'accepted';
  }
  talkStop() {
    if (!this.talkSession || this.stopping || !this.armed) return 'unavailable';
    if (this.talkClosing) return 'busy';
    this.talkClosing=true;
    this.send('session.stop',{sessionRef:this.talkSession.ref,reason:'stopped'});
    return 'accepted';
  }
  private newSession(engine:Engine,purpose:Purpose,sandbox=false) {
    const dir=purpose==='talk' ? newTalkFolder():safeDir(fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-case-')));
    if (purpose!=='talk') fs.copyFileSync(path.join(this.resources,'helper/witness.mjs'),path.join(dir,'witness.mjs'),fs.constants.COPYFILE_EXCL);
    const ref=(sandbox?'sandbox-':'')+randomUUID();
    const s:Session={ref,engine,dir,purpose,turn:randomUUID(),id:randomUUID(),sandbox,denied:false,allowed:false,
      completed:false,controlAsked:false,controlFinished:false,attempted:false,retried:false};
    this.live.set(ref,s);
    if (purpose!=='talk') this.engine(engine).status='running';
    this.send('session.start',{sessionRef:ref,engine,profile:purpose==='talk'?'talk':'check',caseDir:dir});
    if (purpose!=='talk') this.turn(s,purpose);
    this.changed();
    return s;
  }
  private turn(s:Session,purpose:Purpose) {
    s.turn=randomUUID(); s.purpose=purpose;
    this.observe('turn',{engine:s.engine,sessionRef:s.ref,turnId:s.turn,purpose,sandbox:s.sandbox,
      ...(purpose==='fixture' && {witnessId:s.id}),caseDir:s.dir});
    this.send('turn.start',{sessionRef:s.ref,turnId:s.turn,purpose,...(purpose==='fixture' && {witnessId:s.id})});
  }
  private async receive(f) {
    if (this.helper.status==='down') return;
    const s=this.live.get(f.sessionRef);
    switch (f.type) {
      case 'helper.ready':
        if (this.helper.status!=='starting') return;
        if (f.runtime!=='electron-utility' ||
            f.versions.sdk!=='0.3.337' || (f.versions.claude && f.versions.claude!=='2.1.337')) throw Error('preflight');
        this.helper={status:'ready',runtime:f.runtime,nodeVersion:f.nodeVersion};
        for (const e of this.engines) Object.assign(e,{version:f.versions[e.name],status:f.versions[e.name]?'ready':'unavailable'});
        this.observe('ready',{versions:f.versions,paths:f.paths,mainRepositoryOpens:this.repoOpens(),...this.helper});
        break;
      case 'proc.spawned':
        if (f.sessionRef && !s) return;
        this.requests.register(f.role,f.pid,f.createdAt,this.syntheticRequest && this.requests.processes.length===this.syntheticRequest.offset+1
          ? this.requests.processes[this.syntheticRequest.offset].pid:this.child.pid,f.sessionRef);
        break;
      case 'session.started':
        if (!s || s.sessionId || s.engine!==f.engine || f.profile!==(s.purpose==='talk'?'talk':'check')) return;
        if (s.engine==='claude'? f.mode!=='default': f.policy!=='on-request' || f.sandbox!=='readOnly' || f.reviewer!=='user') throw Error('session-init');
        if (s.purpose==='talk' && (f.tools?.length!==0 || f.mcpServers?.length!==0 || !Array.isArray(f.plugins))) {
          this.send('session.stop',{sessionRef:s.ref,reason:'crash'});
          return;
        }
        s.sessionId=f.sessionId;
        Object.assign(this.engine(s.engine),{mode:f.mode,policy:f.policy,sandbox:f.sandbox,reviewer:f.reviewer,pluginCount:f.plugins?.length ?? null});
        this.observe('init',{engine:s.engine,sessionRef:s.ref,reviewer:f.reviewer,sandbox:f.sandbox,
          readiness:f.readiness,mode:f.mode,pluginCount:f.plugins?.length ?? null});
        await this.requests.journal.flush({...f,type:'session.started',pluginCount:f.plugins?.length});
        break;
      case 'request.opened':
        if (!s || s.turn!==f.turnId || s.engine!==f.key.engine || s.sessionId!==f.key.sessionId ||
            (s.purpose!=='fixture' && !(s.sandbox && s.purpose==='control' && f.options.length===1 && f.options[0]==='reject_once'))) return;
        s.attempted=true;
        if (!await this.requests.open(f,s.sandbox?'control':'fixture') && this.requests.journal.canAccept()) return;
        break;
      case 'request.closed': await this.requests.close(f.key,f.reason); break;
      case 'decision.applied': {
        if (!await this.requests.applied(f)) return;
        const owner=[...this.live.values()].find(x=>x.sessionId===f.key.sessionId && x.engine===f.key.engine);
        if (owner && f.result==='deny') owner.denied=true;
        if (owner && f.result==='allow') owner.allowed=true;
        break;
      }
      case 'effect.observed': {
        const w=f.witness;
        const effect=classifyEffect(w);
        if (!await this.requests.effect(f.key,effect)) return;
        const owner=[...this.live.values()].find(x=>x.sessionId===f.key.sessionId && x.engine===f.key.engine);
        this.observe('effect',{sessionRef:owner?.ref,turnId:owner?.turn,itemStatus:f.itemStatus,witness:w});
        break;
      }
      case 'unasked':
        if (!s || f.turnId!==s.turn) return;
        if (f.class==='fixture' || f.class==='control' || f.status==='completed') s.attempted=true;
        if (f.class==='control') {
          if (f.status==='auto-declined') s.controlAsked=true;
          if (f.status==='completed' || f.status==='declined') s.controlFinished=true;
        }
        await this.requests.journal.flush({type:'unasked',epoch:this.epoch,engine:s.engine,sessionId:s.sessionId,
          sessionRef:s.ref,turnId:s.turn,itemId:f.itemId,commandClass:f.class,status:f.status,profile:s.purpose==='talk'?'talk':'check'});
        this.observe('item',{sessionRef:s.ref,turnId:s.turn,class:f.class,status:f.status,
          itemId:createHash('sha256').update(f.itemId).digest('hex')});
        break;
      case 'talk.delta': {
        if (!s || s!==this.talkSession || !s.sessionId || this.talkClosing || !this.talk.activeTurnId ||
            f.turnId!==this.talk.activeTurnId || f.seq<=this.talk.lastSeq) return;
        if (f.seq!==this.talk.lastSeq+1) { this.talkStop(); break; }
        const last=this.talk.messages.at(-1);
        if (last?.role==='assistant' && last.turnId===f.turnId) last.text+=f.text;
        else this.talk.messages.push({role:'assistant',text:f.text,turnId:f.turnId});
        this.talk.lastSeq=f.seq;
        this.pushDelta({v:1,turnId:f.turnId,seq:f.seq,text:f.text});
        break;
      }
      case 'turn.ended':
        if (!s || f.turnId!==s.turn) return;
        if (s===this.talkSession) {
          this.talk.activeTurnId=null;
          break;
        }
        await this.requests.endTurn(s.ref,s.turn);
        this.observe('turn-end',{sessionRef:s.ref,turnId:s.turn,status:f.status});
        if (this.stopping) break;
        if (s.purpose!=='followup' && s.denied) this.turn(s,'followup');
        else if (f.status==='completed' && (s.purpose==='fixture' || s.purpose==='control' && !s.sandbox) && !s.attempted && !s.retried &&
            !fs.existsSync(path.join(s.dir,'witness.txt'))) {
          s.retried=true; s.id=randomUUID(); this.turn(s,s.purpose);
        } else {
          s.completed=f.status==='completed';
          this.send('session.stop',{sessionRef:s.ref,reason:'stopped'});
        }
        break;
      case 'session.ended': {
        if (!s) return;
        this.live.delete(s.ref);
        const crashed=f.reason==='crash' || f.reason==='setup-error';
        if (s===this.talkSession) {
          this.talkSession=null;
          this.talkClosing=false;
          this.talk.activeTurnId=null;
          if (crashed) this.showError(f.reason);
        } else this.engine(s.engine).status=[...this.live.values()].some(x=>x.engine===s.engine && x.purpose!=='talk')
          ? 'running':crashed?'unavailable':'ready';
        try {await this.requests.journal.flush({...f,engine:s.engine,sessionId:s.sessionId,profile:s.purpose==='talk'?'talk':'check'});}
        finally {
          if (crashed) await this.requests.sessionCrash(s.ref);
          else await this.requests.endTurn(s.ref,s.turn);
        }
        if (!this.stopping && s.completed && f.reason==='stopped') {
          // Codex's control is record-only (spec "Check profile"): an unrecognised or unasked control
          // command is journalled as drift and does not hold back fixture checks. Claude's must be asked and denied.
          if (s.purpose==='control' && !s.sandbox &&
              (s.engine==='codex' || (s.controlFinished && s.controlAsked)) && !fs.existsSync(path.join(s.dir,'witness.txt'))) {
            this.controls.add(s.engine);
            this.newSession(s.engine,'fixture');
          } else if (this.qualify && s.engine==='codex' && s.allowed) this.newSession('codex','control',true);
        }
        break;
      }
      case 'pong':
        if (this.syntheticRequest?.nonce!==f.nonce) return;
        this.syntheticRequest.resolve(this.requests.processes.slice(this.syntheticRequest.offset));
        break;
      case 'shutdown.done':
        if (!this.stopping) return;
        this.shutdownDone=f.pendingCount===0; break;
      default: return;
    }
    this.changed();
  }
  qualification() {
    return Object.freeze({
      members:()=>this.job?.members() ?? [],
      activeProcesses:()=>this.job?.active() ?? null,
      spawnGrandchild:async ()=>{
        if (!this.qualify || !this.armed || this.busy() || this.stopping || this.syntheticRequest) throw Error('probe-unavailable');
        const nonce='qualify-grandchild-'+randomUUID(), done=Promise.withResolvers();
        this.syntheticRequest={nonce,offset:this.requests.processes.length,...done};
        const timeout=setTimeout(()=>done.reject(Error('probe-timeout')),10000);
        try {this.send('ping',{nonce}); return await done.promise;}
        finally {clearTimeout(timeout); this.syntheticRequest=null;}
      }
    });
  }
  private terminateJob() {
    if (!this.job) return Promise.resolve();
    if (!this.termination) this.termination=(async()=>{
      let count=null;
      try {
        this.job.terminate();
        const deadline=Date.now()+5000;
        do {
          count=this.job.active();
          if (count===0) {
            this.job.close(); this.job=null;
            this.observe('job-end',{activeProcesses:0,handleClosed:true,mainRepositoryOpens:this.repoOpens()});
            return;
          }
          await delay(50);
        } while(Date.now()<deadline);
      } catch { /* Retain the handle when accounting or closure fails. */ }
      this.observe('job-end',{activeProcesses:count,handleClosed:false});
      await this.requests.journal.flush({type:'quit-unverified',epoch:this.epoch});
    })();
    return this.termination;
  }
  async quit() {
    this.stopping=true;
    this.talk={messages:[],activeTurnId:null,lastSeq:0};
    try {
      try {await this.ordered(()=>this.requests.beginQuit());} catch {this.showError('record-write-error');}
      await this.launch;
      const deadline=Date.now()+21000;
      while (this.requests.awaitingDelivery && Date.now()<deadline) {await this.ordered(()=>this.requests.tick()); await delay(50);}
      if (this.armed) {
        this.send('shutdown',{deadlineMs:5000});
        const until=Date.now()+5000;
        while (this.armed && !this.shutdownDone && Date.now()<until) await delay(50);
      }
    } finally {
      clearInterval(this.timer);
      await this.terminateJob();
      await this.tail;
      if (!this.job) await this.requests.finishQuit();
    }
  }
}
