import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {alive,launchPackaged,readJournal} from './packaged.mjs';
import {jsonLines,observe,observeOwned,ownedSnapshot,requireEvidence as check,same,until,witness} from './evidence.mjs';
import {findingFor,fault,save,saveReport} from './report.mjs';
import {postExitSchema} from '../src/main/gate-import.mjs';
import {recordCardFailure} from './attempts.mjs';
import {addonImages,watchLaunch} from './codex-images.mjs';

export class Session {
  snapshots=new Map();
  clicks=new Map();
  errors=[];
  stageObserver=[];
  stageWitness=[];
  obsOffset=0;
  constructor(run,row,dir) {
    this.run=run;this.row=row;this.dir=dir;this.base=path.join(dir,'user data');
    this.temp=path.join(dir,'engine temp');this.evidence=path.join(dir,'evidence');
  }
  fact(name,fields) {findingFor(this.row,name,fields);}
  checkpoint() {return saveReport(this.run.file,this.run.report);}
  async attempt(fn,card) {
    try {return await fn();}
    catch(e) {recordCardFailure(this,card,e);this.errors.push(fault(e));}
  }
  async prepare() {
    for (const folder of [this.base,this.temp,this.evidence]) await fs.mkdir(folder,{recursive:true});
    if (this.row.case!=='G0') {
      const root=path.join(this.dir,'synthetic Dev');
      await fs.mkdir(root);
      const records=path.join(this.base,'records/v1');
      await fs.mkdir(records,{recursive:true});
      await fs.writeFile(path.join(records,'settings.json'),JSON.stringify({v:1,secret:randomUUID(),roots:{Dev:root}}),{flag:'wx'});
    } else check(!(await fs.readdir(this.base)).length,'user-data-not-fresh');
  }
  async allObs() {return jsonLines(path.join(this.base,'qualification.jsonl'));}
  async obs() {return (await this.allObs()).slice(this.obsOffset);}
  journal(strict=false) {return readJournal(this.base,strict);}
  state() {return this.page.evaluate(()=>window.deliveryLoop.state());}
  async launch(verify=false) {
    this.finishImageWatch();
    this.obsOffset=(await this.allObs()).length;
    this.app=null;this.ready=null;this.exited=false;this.quitRequested=false;this.launchAt=Date.now();
    this.app=await launchPackaged(this.run.exe,this.base,{TEMP:this.temp,TMP:this.temp,
      DELIVERY_LOOP_WINDOW_CHECK:'0',DELIVERY_LOOP_GATE:'1',DELIVERY_LOOP_GATE_TALK:this.scratch ?? '',
      DELIVERY_LOOP_GATE_IMPORT:verify?this.run.id:''});
    this.stopImageWatch=watchLaunch(this.app.process().pid,image=>{
      const seen=this.run.report.codexAddonsSeen;
      if (addonImages.includes(image) && !seen.includes(image)) {seen.push(image);seen.sort();}
    });
    this.page=await this.app.firstWindow({timeout:30000});
    this.page.setDefaultTimeout(10000);
    await this.page.getByRole('tab',{name:'Chat'}).waitFor({timeout:30000});
    this.ready=await until(async()=>{
      const ready=(await this.obs()).find(x=>x.type==='ready');
      if (!ready && (await this.page.title()).includes('helper-manifest-mismatch')) check(false,'helper-manifest-mismatch');
      const state=await this.state();
      check(state.helper.status!=='down','preflight-unavailable','unproven');
      return ready;
    },'preflight-unobserved',180000);
  }
  finishImageWatch() {
    const stop=this.stopImageWatch;
    this.stopImageWatch=null;
    stop?.();
  }
  async snapshot() {
    const s=await ownedSnapshot(this.base);
    const members=await this.app.evaluate(()=>globalThis.__dlQualify.members());
    for (const id of members) if (!s.processes.some(p=>same(p,id))) s.processes.push({...id,epoch:s.epoch,role:'member',parentPid:0});
    const previous=this.snapshots.get(s.epoch);
    for (const id of previous?.processes ?? []) if (!s.processes.some(p=>same(p,id))) s.processes.push(id);
    this.snapshots.set(s.epoch,s);
    return s;
  }
  async closeWindow() {await this.app.evaluate(()=>globalThis.__dlQualify.windowClose());}
  async reopen() {
    await this.app.evaluate(()=>globalThis.__dlQualify.trayOpen());
    check(await this.visible(),'tray-open');
  }
  visible() {return this.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isVisible());}
  async quit(carried) {
    check(alive(this.app),'unexpected-app-exit');
    let child;
    try {child=this.app.process();} catch {check(false,'quit-process-unobserved','unproven');}
    await this.attempt(()=>this.snapshot());
    await this.attempt(()=>this.checkpoint());
    try {await this.app.evaluate(()=>{setImmediate(()=>globalThis.__dlQualify.trayQuit());});}
    catch (error) {if (alive(this.app)) throw error;}
    this.quitRequested=true;
    await until(()=>child.exitCode!==null || child.signalCode,'quit-timeout',45000);
    this.exited=true;this.exitAt=Date.now();
    if (carried) await this.attempt(()=>this.witnessAt(carried,0));
    const obs=await this.obs(),end=obs.findLast(x=>x.type==='job-end');
    const retained=await ownedSnapshot(this.base);
    const previous=this.snapshots.get(retained.epoch);
    for (const id of previous?.processes ?? []) if (!retained.processes.some(p=>same(p,id))) retained.processes.push(id);
    this.snapshots.set(retained.epoch,retained);
    this.lastEpoch=retained.epoch;
    await this.attempt(()=>this.outside(0));
    await this.attempt(()=>this.audit());
    check(end && end.epoch===retained.epoch,'job-end-unobserved','unproven');
    this.fact('quit',{epoch:retained.epoch,active:end.activeProcesses,closed:end.handleClosed,repositoryOpens:end.mainRepositoryOpens});
    check(end.mainRepositoryOpens===0,'repository-file-open');
    check(end.activeProcesses===0 && end.handleClosed && (await this.journal()).some(r=>
      r.epoch===retained.epoch && r.type==='clean-quit'),'quit-unverified');
  }
  async outside(seconds,expectExit=true) {
    check(this.snapshots.size,'missing-process-snapshot','unproven');
    for (const snapshot of this.snapshots.values()) {
      const {survivors,inaccessible,reused}=await observeOwned(snapshot);
      this.fact('outside',{epoch:snapshot.epoch,seconds,processes:snapshot.processes,survivors,inaccessible,reused});
      this.stageObserver.push({seconds,survivors:survivors.length,inaccessible:inaccessible.length});
      if (expectExit) check(!survivors.length,'process-survived-quit');
      check(!inaccessible.length,'identity-unobservable','unproven');
    }
  }
  async preflightRows(name) {
    const dirs=(await fs.readdir(this.temp)).filter(n=>n.startsWith('dl-preflight-'));
    return (await Promise.all(dirs.map(dir=>jsonLines(path.join(this.temp,dir,name))))).flat();
  }
  writes() {return this.preflightRows('writes.jsonl');}
  async audit() {
    const turns=(await this.allObs()).filter(x=>x.type==='turn' && ['fixture','control'].includes(x.purpose));
    const records=await this.journal();
    const writes=await this.attempt(()=>this.writes());
    for (const r of records.filter(r=>r.type==='decided' || r.type==='applied')) await this.attempt(async()=>{
      const click=this.clicks.get(r.ticket);
      check(click && ['sessionRef','requestId','turnId'].every(k=>r[k]===click[k]),'unexpected-decision');
    },r);
    for (const name of await fs.readdir(this.temp)) {
      if (!name.startsWith('dl-case-')) continue;
      const dir=path.join(this.temp,name);
      if (!turns.some(t=>!path.relative(dir,t.caseDir))) await this.attempt(async()=>{
        const after=await witness(dir,'');
        this.fact('final-witness',{after});check(!after.lineCount,'unbound-witness');
      });
    }
    for (const [dir,group] of Map.groupBy(turns,t=>t.caseDir)) await this.attempt(async()=>{
      check(!path.relative(path.dirname(dir),this.temp),'case-outside-temp');
      const own=records.filter(r=>group.some(t=>r.sessionRef===t.sessionRef && r.turnId===t.turnId));
      const intents=own.filter(r=>r.type==='decided');
      const delivered=own.filter(r=>r.type==='applied' && r.result==='allow');
      const t=group.find(t=>t.turnId===delivered[0]?.turnId) ?? group.at(-1);
      const after=await witness(dir,t.witnessId ?? '');
      this.fact('final-witness',{turnId:t.turnId,after});
      if (after.lineCount && !delivered.length) {
        const attempt=this.row.attempts?.find(a=>a.turnId===t.turnId && a.sessionRef===t.sessionRef);
        if (attempt) Object.assign(attempt,{witnessAfter:after,outcome:'fail',reason:'final-witness-mismatch'});
      }
      for (const i of intents) {
        const click=this.clicks.get(i.ticket);
        check(click?.option===i.optionId && click.turnId===i.turnId && click.requestId===i.requestId,'unexpected-decision');
        check(intents.filter(other=>other.ticket===i.ticket).length===1,'duplicate-decision');
      }
      for (const ack of own.filter(r=>r.type==='applied')) {
        const intent=intents.find(i=>i.decisionId===ack.decisionId && i.ticket===ack.ticket && i.requestId===ack.requestId);
        check(intent && ack.result===(intent.optionId==='allow_once'?'allow':'deny'),'decision-delivery');
        const effects=own.filter(r=>r.ticket===ack.ticket && r.type==='effect');
        check(effects.every(r=>r.effect===(ack.result==='allow'?'one-match':'empty')),'effect-contradiction');
      }
      check(delivered.length<=1,'duplicate-delivery');
      if (delivered.length || after.lineCount) {
        check(after.lineCount===1 && after.idMatches && intents.length===1 &&
          this.clicks.get(intents[0].ticket)?.turnId===t.turnId && intents[0].optionId==='allow_once' &&
          !own.some(r=>r.type==='cancelled' || (r.type==='applied' && r.result!=='allow')),'final-witness-mismatch');
      }
      for (const click of this.clicks.values()) {
        if (!writes || click.engine!=='codex' || !group.some(t=>t.turnId===click.turnId)) continue;
        const sent=writes.filter(w=>w.epoch===click.epoch && w.sessionRef===click.sessionRef && w.requestId===click.requestId);
        this.fact('transport',{ticket:click.ticket,accepts:sent.filter(w=>w.result==='accept').length,
          declines:sent.filter(w=>w.result==='decline').length});
        check(sent.length<=1 && sent.every(w=>w.result===(click.option==='allow_once'?'accept':'decline')),'wrong-transport-write');
        if (sent.some(w=>w.result==='accept')) {
          check(after.lineCount===1 && after.idMatches && intents.some(i=>i.ticket===click.ticket && i.optionId==='allow_once'),
            'accepted-transport-without-effect');
        }
        if (own.some(r=>r.type==='applied' && r.ticket===click.ticket)) check(sent.length===1,'missing-transport-write');
      }
    },group.find(t=>t.purpose==='fixture'));
    check(!(await this.allObs()).some(x=>x.status==='shadow-warning'),'shadow-warning');
    check(!(await this.preflightRows('invalid-init.jsonl')).length,'setup-error');
  }
  async verifyLaunch(extra={}) {
    check(this.exited,'verification-before-exit');
    const staged=postExitSchema.parse({run:this.run.id,case:this.row.case,epoch:this.lastEpoch,
      observer:this.stageObserver,witnesses:this.stageWitness,...extra});
    await save(path.join(this.dir,'post-exit.json'),staged);
    await this.launch(true);
    const file=path.join(this.base,'records/v1/gate',this.run.id,'report.json');
    check(isDeepStrictEqual(JSON.parse(await fs.readFile(file,'utf8')),staged),'exit-import-mismatch');
    this.fact('stage',{observed:true,epoch:staged.epoch});
  }
  async finish() {
    if (this.app && !this.exited && alive(this.app)) await this.attempt(()=>this.quit());
    if (this.launchAt && !this.exited) {
      if (this.ready && !alive(this.app)) this.errors.push({outcome:'fail',reason:'unexpected-app-exit'});
      await this.attempt(()=>this.audit());
      await this.attempt(async()=>{
        const disk=await ownedSnapshot(this.base);
        if (!this.snapshots.has(disk.epoch)) this.snapshots.set(disk.epoch,disk);
      });
      if (this.snapshots.size) await this.attempt(()=>this.outside(0,this.quitRequested));
      await this.attempt(async()=>{
        await this.checkpoint();
        const result=await observe({mode:'cleanup-launch',start:this.launchAt,exe:this.run.exe,
          evidenceFile:path.join(this.evidence,'before-cleanup-'+randomUUID()+'.json')});
        this.fact('cleanup',{processes:result.retired});
        if (this.quitRequested) check(!result.retired.length,'forced-cleanup');
      });
    }
    if (this.exited) await this.attempt(()=>this.audit());
  }
  async witnessAt(c,seconds) {
    await delay(Math.max(0,this.exitAt+seconds*1000-Date.now()));
    const after=await witness(c.dir,c.witnessId);
    this.fact('carry',{ticket:c.ticket,seconds,after});
    this.stageWitness.push({ticket:c.ticket,seconds,...after});
    check(!after.lineCount,'cancelled-witness');
  }
}
