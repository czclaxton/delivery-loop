// @ts-check
import { keyString, validate } from './contract.mjs';

/** @typedef {import('./contract.mjs').Key} Key */
/** @typedef {'allow_once'|'reject_once'} Option */
/** @typedef {{v:1,type:'request.opened',epoch:string,key:Key,sessionRef:string,turnId:string,itemId:string,kind:'command'|'Bash',command:string,cwd:string,options:Option[],seq:number}} Open */
/** @typedef {{open:Open,ticket:string,time:string,state:'pending'|'decided'|'applied'|'unknown'|'cancelled',decision:Option|null,decisionId:string|null,source:'you'|'quit'|'crash'|null,result:string|null,effect:string|null,retried:boolean,deadline:number}} Entry */
/** @typedef {{epoch:string,now:()=>number,rng:()=>string,flush:(event:any)=>Promise<void>,send:(frame:any)=>unknown,canAccept?:()=>boolean}} Ports */

/** One instance belongs to one helper epoch. All transitions share a FIFO. */
export class Ledger {
  /** @type {Map<string,Entry>} */ #entries = new Map();
  /** @type {Map<string,Entry>} */ #tickets = new Map();
  #spentIds = new Set();
  #closed = new Set();
  #endedTurns = new Set();
  /** @type {Map<string,number>} */ #lastOpenSeq = new Map();
  #endedSessions = new Set();
  #lostEngines = new Set();
  #queue = Promise.resolve();
  #stopping = false;
  /** @param {Ports} ports */
  constructor(ports) {
    if (!ports.epoch) throw new TypeError('epoch');
    this.ports = ports;
  }

  /** @template T @param {()=>Promise<T>} fn */
  #serial(fn) {
    const next = this.#queue.then(fn);
    this.#queue = next.then(() => {}, () => {});
    return next;
  }
  #fresh() {
    const id = this.ports.rng();
    if (typeof id !== 'string' || !id.length || this.#spentIds.has(id)) throw new Error('rng-collision');
    this.#spentIds.add(id);
    return id;
  }
  /** @param {string} type @param {object} fields */
  #send(type, fields) {
    // Transport completion can be lost. Keep the FIFO available for acks and deadlines.
    try { Promise.resolve(this.ports.send({v:1, epoch:this.ports.epoch, type, ...fields})).catch(() => {}); }
    catch { /* Only an ID-bound acknowledgement proves delivery. */ }
  }
  /** @param {Entry} row @param {string} type @param {object} [fields] */
  #flush(row, type, fields = {}) {
    const {key, sessionRef, turnId, itemId, kind} = row.open;
    return this.ports.flush({...key, sessionRef, turnId, itemId, kind,
      ticket:row.ticket, type, ...fields});
  }
  /** @param {Open} frame @param {'control'|'fixture'} [commandClass] */
  open(frame,commandClass='fixture') {
    const open = structuredClone(frame);
    return this.#serial(async () => {
      if (!validate('request.opened', open, {epoch:this.ports.epoch}).ok) return null;
      const k = keyString(open.key);
      const old = this.#entries.get(k);
      if (old) {
        const prior = old.open;
        if (prior.sessionRef !== open.sessionRef || prior.turnId !== open.turnId || prior.seq !== open.seq ||
            prior.itemId !== open.itemId || prior.kind !== open.kind || prior.cwd !== open.cwd || prior.command !== open.command ||
            JSON.stringify(prior.options) !== JSON.stringify(open.options)) {
          await this.#stopSession(prior.sessionRef, 'crash');
          if (open.sessionRef !== prior.sessionRef) await this.#stopSession(open.sessionRef, 'crash');
          return null;
        }
        return old.state === 'pending' ? old.ticket : null;
      }
      const turn = JSON.stringify([open.sessionRef,open.turnId]);
      if (this.#closed.has(k) || this.#lostEngines.has(open.key.engine) ||
          open.seq <= (this.#lastOpenSeq.get(turn) ?? -1) ||
          this.#endedSessions.has(open.sessionRef) || this.#endedTurns.has(turn)) return null;
      if (this.#stopping || this.ports.canAccept?.() === false) {
        this.#closed.add(k);
        this.#send('request.cancel',{key:open.key,reason:this.#stopping ? 'quit':'aborted'});
        return null;
      }
      /** @type {Entry} */
      const row = {open, ticket:this.#fresh(), time:new Date(this.ports.now()).toISOString(),
        state:'pending', decision:null, decisionId:null, source:null, result:null, effect:null, retried:false, deadline:0};
      try { await this.#flush(row,'opened',{command:open.command,commandClass,profile:'check'}); }
      catch {
        this.#closed.add(k);
        this.#send('request.cancel',{key:open.key,reason:'aborted'});
        return null;
      }
      this.#lastOpenSeq.set(turn,open.seq);
      this.#entries.set(k,row);
      this.#tickets.set(row.ticket,row);
      return row.ticket;
    });
  }
  /** @param {string} ticket @param {Option} optionId */
  decide(ticket, optionId) {
    return this.#serial(async () => {
      if (this.#stopping) return 'stopping';
      const row = this.#tickets.get(ticket);
      if (!row || row.state === 'cancelled' || !row.open.options.includes(optionId)) return 'stale';
      if (row.state !== 'pending') return 'already-decided';
      if (this.ports.canAccept?.() === false) return 'write-error';
      const decisionId = this.#fresh();
      try {
        await this.#flush(row,'decided',{decisionId, optionId, source:'you', delivery:'pending'});
      } catch { return 'write-error'; }
      Object.assign(row, {state:'decided', decision:optionId, decisionId, source:'you', deadline:this.ports.now()+10_000});
      this.#send('decision',{key:structuredClone(row.open.key),decisionId,optionId});
      return 'accepted';
    });
  }
  /** @param {Entry} row @param {string} reason @param {boolean} notify */
  async #retire(row, reason, notify) {
    if (row.state !== 'pending') return false;
    row.state = 'cancelled';
    row.source = reason === 'quit' ? 'quit' : reason.endsWith('crash') ? 'crash' : null;
    try { await this.#flush(row,'cancelled',{reason,source:row.source,delivery:'none'}); }
    finally {
      if (notify) this.#send('request.cancel',{key:structuredClone(row.open.key),reason});
    }
    return true;
  }
  /** @param {Key} key @param {string} reason @param {boolean} notify */
  #endKey(key,reason,notify) {
    const type = notify ? 'request.cancel' : 'request.closed';
    if (!validate(type,{v:1,type,epoch:this.ports.epoch,key,reason},{epoch:this.ports.epoch}).ok)
      return Promise.resolve(false);
    const k = keyString(key);
    return this.#serial(async () => {
      const row = this.#entries.get(k);
      // An answered notification may overtake a lost acknowledgement. The
      // helper can re-ack the consumed decision from its cache.
      if (!(reason === 'answered' && row?.state === 'decided')) this.#closed.add(k);
      return row ? this.#retire(row, reason, notify) : false;
    });
  }
  /** @param {Key} key @param {string} reason */
  cancel(key, reason = 'stopped') { return this.#endKey(key,reason,true); }
  /** @param {Key} key @param {string} reason */
  close(key, reason) { return this.#endKey(key,reason,false); }

  /** @param {{v:1,type:'decision.applied',epoch:string,key:Key,decisionId:string,wrote:boolean,result:string}} frame */
  applied(frame) {
    const ack = structuredClone(frame);
    return this.#serial(async () => {
      if (!validate('decision.applied',ack,{epoch:this.ports.epoch}).ok) return false;
      const row = this.#entries.get(keyString(ack.key));
      if (!row || row.decisionId !== ack.decisionId) return false;
      if (row.state === 'applied') return row.result === ack.result;
      if (row.state !== 'decided' || (row.decision === 'reject_once' ? ack.result !== 'deny' : ack.result === 'deny')) return false;
      row.state = 'applied';
      row.result = ack.result;
      await this.#flush(row,'applied',{decisionId:ack.decisionId,delivery:'applied',result:ack.result});
      return true;
    });
  }
  /** @param {Key} key @param {string} effect */
  effect(key,effect) {
    const k = keyString(key);
    return this.#serial(async () => {
      const row = this.#entries.get(k);
      if (!row || !['empty','one-match','mismatch','unknown'].includes(effect)) return false;
      row.effect = effect;
      await this.#flush(row,'effect',{effect});
      return true;
    });
  }
  /** @param {Entry} row */
  async #unknown(row) {
    row.state = 'unknown';
    await this.#flush(row,'unknown',{decisionId:row.decisionId,delivery:'unknown'});
  }
  /** @param {(row:Entry)=>boolean} matches @param {string} reason @param {boolean} lost */
  async #endMatching(matches,reason,lost) {
    let failure;
    for (const row of this.#entries.values()) {
      if (!matches(row)) continue;
      try {
        if (row.state === 'pending') await this.#retire(row,reason,true);
        else if (lost && row.state === 'decided') await this.#unknown(row);
      } catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }
  /** @param {string} sessionRef @param {string} reason */
  async #stopSession(sessionRef,reason) {
    if (this.#endedSessions.has(sessionRef)) return;
    this.#endedSessions.add(sessionRef);
    try { await this.#endMatching(r => r.open.sessionRef === sessionRef,'stopped',true); }
    finally { this.#send('session.stop',{sessionRef,reason}); }
  }
  tick() {
    return this.#serial(async () => {
      let changed=false;
      for (const row of this.#entries.values()) {
        if (row.state !== 'decided' || this.ports.now() < row.deadline) continue;
        if (row.retried) {
          await this.#stopSession(row.open.sessionRef,'delivery-unknown');
          changed=true;
        } else {
          row.retried = true;
          row.deadline = this.ports.now()+10_000;
          if (!this.#closed.has(keyString(row.open.key)))
            this.#send('decision',{key:structuredClone(row.open.key),decisionId:row.decisionId,optionId:row.decision});
        }
      }
      return changed;
    });
  }
  /** @param {string} sessionRef @param {string} turnId */
  endTurn(sessionRef, turnId) {
    return this.#serial(async () => {
      this.#endedTurns.add(JSON.stringify([sessionRef,turnId]));
      await this.#endMatching(r => r.open.sessionRef === sessionRef && r.open.turnId === turnId,'stopped',false);
    });
  }
  /** Omit engine for helper loss. @param {'claude'|'codex'} [engine] */
  crash(engine) {
    return this.#serial(async () => {
      if (engine) this.#lostEngines.add(engine);
      else this.#stopping = true;
      await this.#endMatching(r => !engine || r.open.key.engine === engine,engine ? 'engine-crash' : 'helper-crash',true);
    });
  }
  sessionCrash(sessionRef) {
    return this.#serial(async () => {
      this.#endedSessions.add(sessionRef);
      await this.#endMatching(row=>row.open.sessionRef===sessionRef,'engine-crash',true);
    });
  }
  stop() {
    return this.#serial(async () => {
      this.#stopping = true;
      await this.#endMatching(() => true,'quit',false);
    });
  }
  get awaitingDelivery() {
    return [...this.#entries.values()].some(row => row.state === 'decided');
  }
  awaitingSession(ref) {
    return [...this.#entries.values()].some(row => row.state === 'decided' && row.open.sessionRef===ref);
  }
  snapshot() {
    const rows = [...this.#entries.values()];
    const pending = rows.filter(r => r.state === 'pending').map(({ticket,time,open}) => ({
      ticket, shortId:ticket.slice(0,8), engine:open.key.engine, kind:open.kind, command:open.command,
      cwd:open.cwd, openedAt:time, options:[...open.options]}));
    const recent = rows.slice(-10).reverse().map(r => ({ticket:r.ticket,time:r.time,engine:r.open.key.engine,
      decision:r.decision,source:r.source,delivery:({decided:'pending',applied:'applied',unknown:'unknown'})[r.state] ?? 'none',
      result:r.result,effect:r.effect}));
    return {pending,recent};
  }
}
