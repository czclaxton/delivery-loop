// @ts-check
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {codexSetupReasons} from '../shared/contract-table.mjs';

/** @typedef {Record<string,any>} Event */
/** @typedef {{base:string,now?:()=>number|Date,fsImpl?:typeof fs}} JournalOptions */
const session = ['sessionId','sessionRef','engine','profile'];
const request = [...session,'requestId','turnId','itemId','ticket','kind'];
/** @type {Record<string,string[]>} */
const fields = {
  'session.started':[...session,'pluginCount','mcpToolCount','notify'], 'session.ended':[...session,'reason','setupReason'],
  unasked:[...session,'turnId','itemId','commandClass','status'],
  opened:[...request,'commandClass','commandHash'], decided:[...request,'decisionId','source','optionId','delivery'],
  applied:[...request,'decisionId','delivery','result'], unknown:[...request,'decisionId','delivery'],
  effect:[...request,'decisionId','effect'], cancelled:[...request,'reason','source','delivery'],
  recovered:['reason'], 'helper-crash':[], 'helper-replaced':['previousEpoch'], 'quit-unverified':['activeProcesses'], 'clean-quit':['reason']
};
const types = new Set(Object.keys(fields));
const enums = {
  notify:['off'],
  setupReason:codexSetupReasons,
  engine:['claude','codex'], profile:['check','talk'], kind:['Bash','command','file','permissions','other'],
  source:['you','quit','crash'], optionId:['allow_once','reject_once'], delivery:['none','pending','applied','unknown'],
  result:['allow','deny','deny-recheck'], effect:['empty','one-match','mismatch','unknown'],
  status:['auto-declined','hook-deferred','hook-denied','shadow-warning','attempt','completed','declined','failed','completion','unknown'],
  commandClass:['fixture','control','file','permissions','other','off-fixture'],
  reason:['answered','aborted','resolved','session-ended','stopped','completed','delivery-unknown','crash','quit',
    'setup-error','engine-crash','helper-crash','unflushed','unclean-exit','unverifiable']
};
/** @param {string} s */
const digest = s => createHash('sha256').update(s,'utf8').digest('hex');
/** App-generated identifiers are tokens. Engine IDs always cross a typed digest boundary.
 * @param {unknown} id */
const token = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
/** Keep generated tokens readable and preserve correlation for other opaque strings.
 * @param {string} value */
const appId = value => token(value) ? value : digest(JSON.stringify(['string',value]));

/** @param {Event} e @param {string} time @param {boolean} recovered */
function serialize(e,time,recovered) {
  if (!types.has(e.type) || typeof e.epoch !== 'string' || !e.epoch) throw new Error('invalid-event');
  /** @type {Event} */
  const out = {v:1,time,epoch:appId(e.epoch),type:e.type};
  const allowed = fields[e.type];
  for (const name of ['ticket','decisionId','sessionRef','turnId','previousEpoch']) {
    if (allowed.includes(name) && typeof e[name] === 'string' && e[name]) out[name] = appId(e[name]);
  }
  for (const name of ['sessionId','requestId','itemId']) {
    if (!allowed.includes(name)) continue;
    const value = e[name];
    if (recovered) {
      if (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) out[name] = value;
    } else if ((typeof value === 'string' && value.length) || Number.isSafeInteger(value)) {
      out[name] = digest(JSON.stringify([typeof value,value]));
    }
  }
  for (const [name,values] of Object.entries(enums)) {
    if (allowed.includes(name) && values.includes(e[name])) out[name] = e[name];
  }
  if (allowed.includes('pluginCount') && Number.isSafeInteger(e.pluginCount) && e.pluginCount>=0) out.pluginCount=e.pluginCount;
  if (allowed.includes('mcpToolCount') && Number.isSafeInteger(e.mcpToolCount) && e.mcpToolCount>=0) out.mcpToolCount=e.mcpToolCount;
  if (allowed.includes('activeProcesses') && Number.isSafeInteger(e.activeProcesses) && e.activeProcesses>=0)
    out.activeProcesses=e.activeProcesses;
  if (allowed.includes('commandHash') && typeof e.command === 'string') out.commandHash = digest(e.command);
  return out;
}

export class Journal {
  #tail = Promise.resolve();
  #blocked = false;
  /** @type {{file:string,size:number}|null} */ #rollback = null;
  /** @param {JournalOptions} options */
  constructor({base,now = Date.now,fsImpl = fs}) {
    this.dir = path.join(base,'records','v1','journal');
    this.now = now;
    this.io = fsImpl;
  }
  canAccept() { return !this.#blocked; }
  /** @param {string} month */
  #file(month) {
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) throw new Error('invalid-month');
    return path.join(this.dir,month+'.jsonl');
  }
  async #repair() {
    if (!this.#rollback) return;
    const {file,size} = this.#rollback;
    const h = await this.io.open(file,'r+');
    try {
      await h.truncate(size);
      await h.sync();
      this.#rollback = null;
    } finally { await h.close(); }
  }
  /** @param {Event} event */
  flush(event) { return this.#append(event,false); }

  /** @param {Event} event @param {boolean} recovered */
  #append(event,recovered) {
    const time = new Date(this.now()).toISOString();
    const row = serialize(event,time,recovered);
    const file = this.#file(time.slice(0,7));
    const write = this.#tail.then(async () => {
      try {
        await this.#repair();
        await this.io.mkdir(this.dir,{recursive:true});
        const h = await this.io.open(file,'a+');
        try {
          const {size} = await h.stat();
          let prefix = '';
          if (size) {
            const byte = Buffer.alloc(1);
            await h.read(byte,0,1,size-1);
            if (byte[0] !== 10) prefix = '\n';
          }
          this.#rollback = {file,size};
          await h.writeFile(prefix+JSON.stringify(row)+'\n','utf8');
          await h.sync();
        } finally { await h.close(); }
        this.#rollback = null;
        this.#blocked = false;
      } catch (cause) {
        this.#blocked = true;
        try { await this.#repair(); } catch { /* Retry repair before the next append. */ }
        throw Object.assign(new Error('write-error',{cause}),{code:'write-error'});
      }
    });
    this.#tail = write.catch(() => {});
    return write;
  }
  /** @param {string} month @returns {Promise<Event[]>} */
  async readEvents(month) {
    await this.#tail;
    let data;
    try { data = await this.io.readFile(this.#file(month),'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const rows = [];
    for (const line of data.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; } // A preserved torn append.
      if (row?.v === 1 && types.has(row.type) && token(row.epoch)) rows.push(row);
    }
    return rows;
  }

  async readAll() {
    await this.#tail;
    let names;
    try { names = await this.io.readdir(this.dir); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const rows = [];
    for (const name of names.sort()) {
      if (/^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/.test(name))
        for (const row of await this.readEvents(name.slice(0,7))) rows.push(row);
    }
    return rows;
  }

  /** @param {Event[]} events chronological, across all relevant months
   * @param {{epoch:string,quitting?:boolean}[]} [processes] retained epoch snapshots */
  async reconcile(events,processes = []) {
    const finished = new Set(events.filter(e => e.type==='recovered' && !e.reason ||
      e.type==='clean-quit' && e.reason!=='unflushed').map(e => e.epoch));
    const quitting = new Set(processes.filter(p => p.quitting).map(p => appId(p.epoch)));
    const epochs = new Map();
    for (const e of events) {
      if (finished.has(e.epoch)) continue;
      if (!epochs.has(e.epoch)) epochs.set(e.epoch,new Map());
      const tickets = epochs.get(e.epoch);
      if (e.type === 'opened' || e.type === 'decided') tickets.set(e.ticket,e);
      if (['cancelled','applied','unknown'].includes(e.type)) tickets.delete(e.ticket);
    }
    for (const [epoch,tickets] of epochs) {
      for (const phase of ['opened','decided']) for (const e of tickets.values()) {
        if (e.type !== phase) continue;
        const {ticket,decisionId,engine,sessionId,sessionRef,turnId,itemId,requestId} = e;
        const ids = {epoch,ticket,decisionId,engine,sessionId,sessionRef,turnId,itemId,requestId};
        if (phase === 'opened') {
          await this.#append({...ids,type:'cancelled',reason:quitting.has(epoch) ? 'unflushed' : 'unclean-exit',
            delivery:'none',source:quitting.has(epoch) ? 'quit' : 'crash'},true);
        } else await this.#append({...ids,type:'unknown',delivery:'unknown'},true);
      }
      await this.flush({epoch,type:'recovered'});
    }
    return {pending:[]};
  }
}
/** @param {Journal} journal @param {Event[]} events @param {{epoch:string,quitting?:boolean}[]} [snapshots] */
export const reconcile = (journal,events,snapshots) => journal.reconcile(events,snapshots);
