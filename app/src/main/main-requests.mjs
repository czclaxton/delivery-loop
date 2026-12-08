// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateRetained} from './recovery.mjs';
import {Ledger} from '../shared/ledger.mjs';
import {Journal} from './journal.mjs';

export function classifyEffect(witness) {
  if (witness.lineCount===null) return 'unknown';
  if (witness.lineCount===0) return 'empty';
  return witness.lineCount===1 && witness.idMatches && witness.outputMatches && witness.leakedNames?.length===0
    ? 'one-match':'mismatch';
}

/** Main owns one request ledger and one process snapshot per helper epoch. */
export class MainRequests extends Ledger {
  processes = [];
  quitting = false;
  #recovery;
  #incomplete = false;
  #history = [];
  constructor({base,epoch,post,now=Date.now,rng=randomUUID,journal=new Journal({base,now}),sweep=async snapshot=>false}) {
    // A later successful append may clear write-error. An omitted terminal
    // record still needs reconciliation, even if storage recovers during quit.
    super({epoch,now,rng,canAccept:() => journal.canAccept(),flush:async event => {
      try { await journal.flush(event); }
      catch (error) {
        if (['cancelled','applied','unknown'].includes(event.type)) this.#incomplete = true;
        throw error;
      }
    },send:post});
    this.journal = journal;
    this.sweep = sweep;
    this.file = path.join(base,'records/v1/runtime/processes.json');
  }
  #save() {
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    const temp = this.file+'.tmp';
    fs.writeFileSync(temp,JSON.stringify({epoch:this.ports.epoch,quitting:this.quitting,processes:this.processes}),{flush:true});
    fs.renameSync(temp,this.file);
  }
  recover() {
    return this.#recovery ??= this.#recover();
  }
  async #recover() {
    let previous;
    let unverifiable=false;
    try {
      const snapshot=JSON.parse(await fs.promises.readFile(this.file,'utf8'));
      validateRetained(snapshot);
      previous=snapshot;
    } catch (error) { unverifiable=error.code!=='ENOENT'; }
    await this.journal.reconcile(await this.journal.readAll(),previous ? [previous] : []);
    if (previous) {
      try {unverifiable=await this.sweep(previous);}
      catch {unverifiable=true;}
    }
    if (unverifiable) await this.journal.flush({epoch:this.ports.epoch,type:'recovered',reason:'unverifiable'});
    const history = new Map();
    for (const e of await this.journal.readAll()) {
      if (e.type==='opened') history.set(e.ticket,{ticket:e.ticket,time:e.time,engine:e.engine,
        decision:null,source:null,delivery:'none',result:null,effect:null});
      const row=history.get(e.ticket);
      if (!row) continue;
      if (e.type==='decided') row.decision=e.optionId;
      for (const field of ['source','delivery','result','effect']) if (e[field]) row[field]=e[field];
    }
    this.#history=[...history.values()].filter(row=>row.engine).slice(-10).reverse();
    this.#save();
  }
  register(role,pid,createdAt,parentPid,sessionRef) {
    this.processes.push({epoch:this.ports.epoch,role,pid,createdAt,parentPid,...(sessionRef && {sessionRef})});
    this.#save();
  }
  snapshot() {
    const {pending,recent}=super.snapshot();
    return {pending,recent:[...recent,...this.#history].slice(0,10),recordStatus:this.journal.canAccept() ? 'ready':'write-error'};
  }
  closeAction(liveSessions) {
    return liveSessions || this.awaitingDelivery || this.snapshot().pending.length ? 'hide':'quit';
  }
  async beginQuit() {
    await this.recover();
    this.quitting = true;
    try { this.#save(); }
    finally { await this.stop(); }
  }
  async finishQuit(activeProcesses=undefined) {
    if (activeProcesses!==0) return;
    if (this.awaitingDelivery) throw Error('unresolved-quit');
    // Job verification and durability are independent. Keep the recovery
    // obligation when the final append succeeds after an earlier write failed.
    await this.journal.flush({type:'clean-quit',epoch:this.ports.epoch,...(this.#incomplete && {reason:'unflushed'})});
  }
}
