// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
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
  constructor({base,epoch,post,now=Date.now,rng=randomUUID,journal=new Journal({base,now})}) {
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
    try { previous = JSON.parse(await fs.promises.readFile(this.file,'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await this.journal.reconcile(await this.journal.readAll(),previous ? [previous] : []);
    this.#save();
  }
  register(role,pid,createdAt,parentPid,sessionRef) {
    this.processes.push({epoch:this.ports.epoch,role,pid,createdAt,parentPid,...(sessionRef && {sessionRef})});
    this.#save();
  }
  snapshot() {
    return {...super.snapshot(),recordStatus:this.journal.canAccept() ? 'ready':'write-error'};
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
  async finishQuit() {
    if (this.awaitingDelivery) await this.crash();
    if (!this.#incomplete) await this.journal.flush({type:'clean-quit',epoch:this.ports.epoch});
  }
}
