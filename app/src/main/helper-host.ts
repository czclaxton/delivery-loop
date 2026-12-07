import {utilityProcess} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {validate} from '../shared/contract.mjs';
import {Ledger} from '../shared/ledger.mjs';
import {safeDir} from '../shared/check-fixture.mjs';
import {launchEnv} from '../shared/environment.mjs';
import {Journal} from './journal.mjs';
import {verifyManifest} from './manifest.mjs';
import type {Job} from './job';

type Engine='claude'|'codex';
type Purpose='control'|'fixture'|'followup';
type Session={ref:string,engine:Engine,dir:string,purpose:Purpose,turn:string,id:string,sessionId?:string,
  denied:boolean,allowed:boolean,sandbox:boolean,completed:boolean,controlAsked:boolean,controlFinished:boolean,attempted:boolean,retried:boolean};

export class HelperHost {
  readonly epoch=randomUUID();
  readonly journal:Journal;
  readonly ledger:Ledger;
  readonly resources=path.join(process.resourcesPath,'helper');
  private job:Job;
  private child:Electron.UtilityProcess;
  private live=new Map<string,Session>();
  private controls=new Set<Engine>();
  private processes=[];
  private outstanding=new Set<string>();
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
  constructor(private base:string,private qualify:boolean,private notify:(rev:number)=>void,private showError:(msg:string)=>void,
      private notesConfigured:boolean,private repoOpens:()=>number) {
    this.journal=new Journal({base});
    this.ledger=new Ledger({epoch:this.epoch,now:Date.now,rng:randomUUID,flush:async e=>{
      await this.journal.flush(e);
      if (e.type==='decided') this.outstanding.add(e.ticket);
      if (e.type==='applied' || e.type==='unknown') this.outstanding.delete(e.ticket);
    },send:f=>this.post(f),canAccept:()=>this.journal.canAccept()});
  }
  private changed() { this.notify(++this.rev); }
  private engine(name:Engine) { return this.engines.find(e=>e.name===name); }
  private observe(type:string,fields:object) {
    if (this.qualify) fs.appendFileSync(path.join(this.base,'qualification.jsonl'),JSON.stringify({type,...fields})+'\n');
  }
  private registry() {
    const dir=path.join(this.base,'records/v1/runtime');
    fs.mkdirSync(dir,{recursive:true});
    const file=path.join(dir,'processes.json'), temp=file+'.tmp';
    fs.writeFileSync(temp,JSON.stringify({epoch:this.epoch,quitting:this.stopping,processes:this.processes}),{flush:true});
    fs.renameSync(temp,file);
  }
  private register(role:string,pid:number,createdAt:string,parentPid:number,sessionRef?:string) {
    this.processes.push({epoch:this.epoch,role,pid,createdAt,parentPid,...(sessionRef && {sessionRef})});
    this.registry();
  }
  private post(frame) {
    if (!validate(frame.type,frame,{epoch:this.epoch}).ok || !this.armed) throw Error('helper-send');
    this.child.postMessage(frame);
  }
  private send(type:string,fields={}) { this.post({type,epoch:this.epoch,v:1,...fields}); }
  start() { this.launch=this.initialize(); return this.launch; }
  private async initialize() {
    try {
      await verifyManifest(this.resources,path.join(__dirname,'helper-manifest.json'));
      if (this.stopping) return;
      const {Job}=await import('./job');
      this.job=new Job();
      const cwd=safeDir(fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-helper-')));
      this.child=utilityProcess.fork(path.join(this.resources,'helper/index.mjs'),
        [this.epoch,String(process.pid),this.qualify?'qualify':'normal'],
        {env:launchEnv(),execArgv:[],stdio:['ignore','ignore','ignore'],cwd,serviceName:'Delivery Loop helper'});
      this.child.on('message',f=>{
        this.tail=this.tail.then(()=>this.receive(f)).catch(e=>this.fail(e));
      });
      this.child.once('exit',()=>{
        this.armed=false;
        if (!this.stopping) this.tail=this.tail.then(()=>this.fail(Error('helper-exited')));
      });
      await new Promise<void>((resolve,reject)=>{
        this.child.once('spawn',resolve);
        this.child.once('exit',()=>reject(Error('helper-launch')));
      });
      const id=this.job.assign(this.child.pid);
      this.register('helper',id.pid,id.createdAt,process.pid);
      this.armed=true;
      this.send('armed');
      this.timer=setInterval(()=>void this.ledger.tick().catch(e=>this.fail(e)),200);
    } catch(e) {await this.fail(e);}
  }
  private async fail(error) {
    if (this.helper.status==='down') return;
    this.helper.status='down';
    this.armed=false;
    this.live.clear();
    for (const e of this.engines) e.status='unavailable';
    this.changed();
    this.showError(error instanceof Error ? error.message:'helper-error');
    this.child?.kill();
    try {await this.ledger.crash();} finally {await this.terminateJob();}
  }
  snapshot() {
    return {v:1,rev:this.rev,helper:this.helper,engines:this.engines,...this.ledger.snapshot(),
      talk:{messages:[],activeTurnId:null,lastSeq:0},notes:{configured:this.notesConfigured,rows:[]},
      recordStatus:this.journal.canAccept()?'ready':'write-error'};
  }
  busy() { return this.live.size>0 || this.outstanding.size>0 || this.ledger.snapshot().pending.length>0; }
  async decide(ticket,option) {
    const status=this.stopping?'stopping':await this.ledger.decide(ticket,option);
    this.changed(); return status;
  }
  run(engine:Engine) {
    if (!this.journal.canAccept()) return 'write-error';
    if (this.stopping || this.helper.status!=='ready' || !this.engine(engine).version ||
        this.engine(engine).status==='unavailable') return 'unavailable';
    if ([...this.live.values()].some(s=>s.engine===engine)) return 'busy';
    this.newSession(engine,this.controls.has(engine)?'fixture':'control');
    return 'accepted';
  }
  private newSession(engine:Engine,purpose:Purpose,sandbox=false) {
    const dir=safeDir(fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-case-')));
    fs.copyFileSync(path.join(this.resources,'helper/witness.mjs'),path.join(dir,'witness.mjs'),fs.constants.COPYFILE_EXCL);
    const ref=(sandbox?'sandbox-':'')+randomUUID();
    const s:Session={ref,engine,dir,purpose,turn:randomUUID(),id:randomUUID(),sandbox,denied:false,allowed:false,
      completed:false,controlAsked:false,controlFinished:false,attempted:false,retried:false};
    this.live.set(ref,s);
    this.engine(engine).status='running';
    this.send('session.start',{sessionRef:ref,engine,profile:'check',caseDir:dir});
    this.turn(s,purpose);
    this.changed();
  }
  private turn(s:Session,purpose:Purpose) {
    s.turn=randomUUID(); s.purpose=purpose;
    this.observe('turn',{engine:s.engine,sessionRef:s.ref,turnId:s.turn,purpose,sandbox:s.sandbox,
      ...(purpose==='fixture' && {witnessId:s.id}),caseDir:s.dir});
    this.send('turn.start',{sessionRef:s.ref,turnId:s.turn,purpose,...(purpose==='fixture' && {witnessId:s.id})});
  }
  private async receive(f) {
    if (!f || !validate(f.type,f,{epoch:this.epoch}).ok) throw Error('helper-frame');
    const s=this.live.get(f.sessionRef);
    switch (f.type) {
      case 'helper.ready':
        if (!this.armed || this.helper.status!=='starting' || f.runtime!=='electron-utility' ||
            f.versions.sdk!=='0.3.337' || (f.versions.claude && f.versions.claude!=='2.1.337')) throw Error('preflight');
        this.helper={status:'ready',runtime:f.runtime,nodeVersion:f.nodeVersion};
        for (const e of this.engines) Object.assign(e,{version:f.versions[e.name],status:f.versions[e.name]?'ready':'unavailable'});
        this.observe('ready',{versions:f.versions,paths:f.paths,mainRepositoryOpens:this.repoOpens(),...this.helper});
        break;
      case 'proc.spawned':
        this.register(f.role,f.pid,f.createdAt,this.syntheticRequest && this.processes.length===this.syntheticRequest.offset+1
          ? this.processes[this.syntheticRequest.offset].pid:this.child.pid,f.sessionRef);
        break;
      case 'session.started':
        if (!s || s.sessionId || s.engine!==f.engine || f.profile!=='check' ||
            (s.engine==='claude'? f.mode!=='default': f.policy!=='on-request' || f.sandbox!=='readOnly' || f.reviewer!=='user')) throw Error('session-init');
        s.sessionId=f.sessionId;
        Object.assign(this.engine(s.engine),{mode:f.mode,policy:f.policy,sandbox:f.sandbox,reviewer:f.reviewer,pluginCount:f.plugins?.length ?? null});
        this.observe('init',{engine:s.engine,sessionRef:s.ref,reviewer:f.reviewer,sandbox:f.sandbox,
          readiness:f.readiness,mode:f.mode,pluginCount:f.plugins?.length ?? null});
        await this.journal.flush({...f,type:'session.started'});
        break;
      case 'request.opened':
        if (!s || s.turn!==f.turnId || s.engine!==f.key.engine || s.sessionId!==f.key.sessionId ||
            (s.purpose!=='fixture' && !(s.sandbox && s.purpose==='control' && f.options.length===1 && f.options[0]==='reject_once'))) throw Error('request-binding');
        if (!await this.ledger.open(f,s.sandbox?'control':'fixture')) this.send('request.cancel',{key:f.key,reason:this.stopping?'quit':'aborted'});
        break;
      case 'request.closed': await this.ledger.close(f.key,f.reason); break;
      case 'decision.applied': {
        if (await this.ledger.applied(f)) {
          const owner=[...this.live.values()].find(x=>x.sessionId===f.key.sessionId && x.engine===f.key.engine);
          if (owner && f.result==='deny') owner.denied=true;
          if (owner && f.result==='allow') owner.allowed=true;
        }
        break;
      }
      case 'effect.observed': {
        const w=f.witness;
        const effect=w.lineCount===null?'unknown':w.lineCount===0?'empty':
          w.lineCount===1 && w.idMatches && w.outputMatches && w.leakedNames?.length===0?'one-match':'mismatch';
        await this.ledger.effect(f.key,effect);
        const owner=[...this.live.values()].find(x=>x.sessionId===f.key.sessionId && x.engine===f.key.engine);
        this.observe('effect',{sessionRef:owner?.ref,turnId:owner?.turn,itemStatus:f.itemStatus,witness:w});
        break;
      }
      case 'unasked':
        if (!s || f.turnId!==s.turn) break;
        s.attempted=true;
        if (f.class==='control') {
          if (f.status==='auto-declined') s.controlAsked=true;
          if (f.status==='completed' || f.status==='declined') s.controlFinished=true;
        }
        this.observe('item',{sessionRef:s.ref,turnId:s.turn,class:f.class,status:f.status,
          itemId:createHash('sha256').update(f.itemId).digest('hex')});
        break;
      case 'turn.ended':
        if (!s || f.turnId!==s.turn) throw Error('turn-binding');
        await this.ledger.endTurn(s.ref,s.turn);
        this.observe('turn-end',{sessionRef:s.ref,turnId:s.turn,status:f.status});
        if (this.stopping) break;
        if (f.status==='completed' && s.purpose==='fixture' && s.denied) this.turn(s,'followup');
        else if (f.status==='completed' && s.purpose==='fixture' && !s.attempted && !s.retried &&
            !fs.existsSync(path.join(s.dir,'witness.txt'))) {
          s.retried=true; s.id=randomUUID(); this.turn(s,'fixture');
        } else {
          s.completed=f.status==='completed';
          this.send('session.stop',{sessionRef:s.ref,reason:'stopped'});
        }
        break;
      case 'session.ended':
        if (!s) break;
        this.live.delete(s.ref);
        await this.journal.flush({...f,engine:s.engine,sessionId:s.sessionId,profile:'check'});
        this.engine(s.engine).status='ready';
        if (f.reason==='crash' || f.reason==='setup-error') {
          await this.ledger.crash(s.engine);
          this.engine(s.engine).status='unavailable';
        }
        if (!this.stopping && s.completed && f.reason==='stopped') {
          if (s.purpose==='control' && !s.sandbox && s.controlFinished &&
              (s.engine!=='claude' || s.controlAsked) && !fs.existsSync(path.join(s.dir,'witness.txt'))) {
            this.controls.add(s.engine);
            this.newSession(s.engine,'fixture');
          } else if (this.qualify && s.engine==='codex' && s.allowed) this.newSession('codex','control',true);
        }
        break;
      case 'pong':
        if (this.syntheticRequest?.nonce===f.nonce) this.syntheticRequest.resolve(this.processes.slice(this.syntheticRequest.offset));
        break;
      case 'shutdown.done': this.shutdownDone=f.pendingCount===0; break;
      default: throw Error('helper-frame-direction');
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
        this.syntheticRequest={nonce,offset:this.processes.length,...done};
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
      await this.journal.flush({type:'quit-unverified',epoch:this.epoch});
    })();
    return this.termination;
  }
  async quit() {
    this.stopping=true;
    try {
      try {this.registry();} catch {this.showError('process-registry-write');}
      try {await this.ledger.stop();} catch { /* Ledger still sends every cancellation. */ }
      await this.launch;
      const deadline=Date.now()+21000;
      while (this.outstanding.size && Date.now()<deadline) {await this.ledger.tick(); await delay(50);}
      if (this.armed) {
        this.send('shutdown',{deadlineMs:5000});
        const until=Date.now()+5000;
        while (this.armed && !this.shutdownDone && Date.now()<until) await delay(50);
      }
    } finally {
      clearInterval(this.timer);
      await this.terminateJob();
      await this.tail;
      if (!this.job) {
        if (this.outstanding.size) await this.ledger.crash();
        await this.journal.flush({type:'clean-quit',epoch:this.epoch});
      }
    }
  }
}
