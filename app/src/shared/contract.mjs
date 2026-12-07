// @ts-check
/** @typedef {(value: any) => boolean} Rule */
/** @typedef {{epoch:string, engine:'claude'|'codex', sessionId:string, requestId:string|number}} Key */
/** @typedef {{epoch?:string, key?:Key, engine?:string, profile?:string, lastSeq?:number, lastRev?:number}} Context */

const str = /** @type {Rule} */ (v => typeof v === 'string');
const id = /** @type {Rule} */ (v => str(v) && v.length > 0);
const int = /** @type {Rule} */ (v => Number.isSafeInteger(v) && v >= 0);
const positive = /** @type {Rule} */ (v => int(v) && v > 0);
const bool = /** @type {Rule} */ (v => typeof v === 'boolean');
/** @param {...(number|string) } values @returns {Rule} */
const one = (...values) => v => values.includes(v);
/** @param {Rule} rule @returns {Rule} */
const nullable = rule => v => v === null || rule(v);
/** @param {Rule} rule @returns {Rule} */
const list = rule => v => Array.isArray(v) && Array.from(v).every(rule);
/** @type {Rule} */
const object = v => v !== null && typeof v === 'object' &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** @param {Record<string, Rule>} required @param {Record<string, Rule>} [optional] @returns {Rule} */
function shape(required, optional = {}) {
  return v => object(v) &&
    Object.keys(v).every(k => Object.hasOwn(required, k) || Object.hasOwn(optional, k)) &&
    Object.entries(required).every(([k, rule]) => Object.hasOwn(v, k) && rule(v[k])) &&
    Object.entries(optional).every(([k, rule]) => !Object.hasOwn(v, k) || rule(v[k]));
}

/** UTC calendar dates with Z and optional fractional seconds. @type {Rule} */
const timestamp = v => {
  if (!str(v) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v)) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 19) === v.slice(0, 19);
};
const engine = one('claude', 'codex');
const profile = one('talk', 'check');
const option = one('allow_once', 'reject_once');
/** @type {Rule} */
const options = v => list(option)(v) && v.includes('reject_once') && new Set(v).size === v.length;
const kind = one('Bash', 'command');
const result = one('allow', 'deny', 'deny-recheck');
const appliedEffect = one('empty', 'one-match', 'mismatch', 'unknown');
const keyShape = shape({epoch:id, engine, sessionId:id, requestId:v => id(v) || Number.isSafeInteger(v)});
/** @type {Rule} */
const key = v => keyShape(v) && (v.engine === 'codex' || id(v.requestId));
/** @param {Key} k */
export function keyString(k) {
  if (!key(k)) throw new TypeError('invalid-key');
  return JSON.stringify([k.epoch, k.engine, k.sessionId, k.requestId]);
}
/** @param {Key} a @param {Key} b */
export function keyEquals(a, b) {
  return key(a) && key(b) && keyString(a) === keyString(b);
}

const helper = shape({status:one('starting','ready','down'), runtime:nullable(id), nodeVersion:nullable(id)});
const engineView = shape({name:engine, version:nullable(id), mode:nullable(id), policy:nullable(id),
  sandbox:nullable(id), reviewer:nullable(id), pluginCount:nullable(int), status:one('unknown','ready','running','unavailable')});
const recent = shape({ticket:id, time:timestamp, engine, decision:nullable(option), source:nullable(one('you','quit','crash')),
  delivery:one('pending','applied','unknown','none'), result:nullable(result), effect:nullable(appliedEffect)});
const card = shape({ticket:id, shortId:id, engine, kind, command:str, cwd:id, openedAt:timestamp, options});
const line = shape({line:positive, text:str});
const entries = list(shape({label:str, line:positive, quotes:list(line)}));
const privateNote = shape({name:id, group:one('Private'), age:int});
const publicNote = shape({noteId:id, name:id, group:one('Dev','Fun','Learning'), age:int, stale:bool,
  lastUpdated:entries, dateMismatch:bool, phase:entries, nextAction:entries, missPreview:list(line),
  needsYou:entries, openItems:entries, blockers:entries, whereThingsStand:entries,
  companions:list(shape({name:id}, {latest:line}))});
const noteRows = {configured:bool, rows:list(v => privateNote(v) || publicNote(v))};
const notes = shape(noteRows);
const detail = shape({noteId:id, lines:list(line), finalNewline:bool});
const talk = shape({messages:list(shape({role:one('user','assistant'), text:str, turnId:id})), activeTurnId:nullable(id), lastSeq:int});
/** Standalone projections have no message envelope. @type {Record<string,Rule>} */
const projections = {'view.helper':helper, 'view.engine':engineView, 'view.recent':recent, 'view.pending':card,
  'view.note.private':privateNote, 'view.note.public':publicNote, 'view.note.detail':detail, 'view.talk':talk, 'view.notes':notes};

/** @param {Record<string,Rule>} fields */
const windowFrame = fields => shape({v:one(1), ...fields});
const empty = windowFrame({});
const runReply = windowFrame({status:one('accepted','busy','unavailable','write-error')});
/** @type {Record<string,Rule>} */
const windowFrames = {
  'state.get':empty, 'state.get.reply':windowFrame({rev:int, helper, engines:list(engineView), pending:list(card),
    recent:v => list(recent)(v) && v.length <= 10, talk, notes, recordStatus:one('ready','write-error')}),
  'request.decide':windowFrame({ticket:id, optionId:option}),
  'request.decide.reply':windowFrame({status:one('accepted','already-decided','stale','stopping','write-error')}),
  'check.run':windowFrame({engine}), 'check.run.reply':runReply, 'talk.send':windowFrame({text:str}),
  'talk.send.reply':runReply, 'talk.stop':empty, 'talk.stop.reply':runReply,
  'notes.list':empty, 'notes.list.reply':windowFrame({...noteRows, rev:int}), 'note.open':windowFrame({noteId:id}),
  'note.open.reply':v => windowFrame({status:one('opened'), detail})(v) ||
    windowFrame({status:one('stale','unavailable','write-error')})(v),
  'state.changed':windowFrame({rev:int}), 'talk.delta':windowFrame({turnId:id, seq:int, text:str})
};

const sessionTurn = {sessionRef:id, turnId:id};
const cancelReason = one('quit','helper-crash','engine-crash','stopped','aborted');
const stopReason = one('stopped','delivery-unknown','crash','quit');
const uuid = /** @type {Rule} */ (v => id(v) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v));
/** @param {string} type @param {Record<string,Rule>} fields @param {Record<string,Rule>} [optional] */
const frame = (type, fields, optional) => shape({v:one(1), type:one(type), epoch:id, ...fields}, optional);
/** @type {Record<string,Rule>} */
const helperFrames = {
  armed:frame('armed',{}),
  'session.start':frame('session.start',{sessionRef:id,engine,profile,caseDir:id}),
  'turn.start':v => frame('turn.start',{...sessionTurn,purpose:one('fixture'),witnessId:uuid})(v) ||
    frame('turn.start',{...sessionTurn,purpose:one('control','followup')})(v) ||
    frame('turn.start',{...sessionTurn,purpose:one('talk'),text:str})(v),
  decision:frame('decision',{key,decisionId:id,optionId:option}),
  'request.cancel':frame('request.cancel',{key,reason:cancelReason}),
  'session.stop':frame('session.stop',{sessionRef:id,reason:stopReason}), ping:frame('ping',{nonce:id}),
  shutdown:frame('shutdown',{deadlineMs:one(5000)}),
  'helper.ready':frame('helper.ready',{runtime:id,nodeVersion:id,
    versions:shape({sdk:nullable(id),claude:nullable(id),codex:nullable(id)}),
    paths:shape({claude:nullable(id),codex:nullable(id)})}),
  'proc.spawned':frame('proc.spawned',{role:one('engine','probe'),pid:positive,
    createdAt:v => id(v) && /^\d+$/.test(v)}, {sessionRef:id}),
  'session.started':frame('session.started',{sessionRef:id,sessionId:id,engine,profile,mode:nullable(id),
    policy:nullable(id),sandbox:nullable(id),reviewer:nullable(id),readiness:nullable(id),
    tools:nullable(list(id)),plugins:nullable(list(id)),mcpServers:nullable(list(id))}),
  'request.opened':frame('request.opened',{key,...sessionTurn,itemId:id,kind,command:str,cwd:id,options,seq:int}),
  'request.closed':frame('request.closed',{key,reason:one('answered','aborted','resolved','session-ended')}),
  'decision.applied':frame('decision.applied',{key,decisionId:id,wrote:bool,result}),
  'effect.observed':frame('effect.observed',{key,itemStatus:nullable(id),witness:shape({lineCount:nullable(int),
    idMatches:nullable(bool),outputMatches:nullable(bool),leakedNames:nullable(list(id))})}),
  unasked:frame('unasked',{...sessionTurn,itemId:id,class:one('fixture','control','file','permissions','other'),status:id}),
  'talk.delta':frame('talk.delta',{...sessionTurn,seq:int,text:str}),
  'turn.ended':frame('turn.ended',{...sessionTurn,status:one('completed','stopped','failed')}),
  'session.ended':frame('session.ended',{sessionRef:id,reason:one('completed','stopped','crash','quit','setup-error','delivery-unknown')}),
  pong:frame('pong',{nonce:id}), 'shutdown.done':frame('shutdown.done',{pendingCount:int})
};

/**
 * Use .reply for invoke results, helper.talk.delta for the helper event, and
 * view.* for unenveloped projections. Supply the last accepted counters for
 * this stream when checking freshness. Validation never advances the cursor.
 * @param {string} channelOrType @param {any} payload @param {Context} [ctx]
 * @returns {{ok:true,value:any}|{ok:false,code:'type'|'shape'|'version'|'epoch'|'key'|'order'}}
 */
export function validate(channelOrType, payload, ctx = {}) {
  if (Object.hasOwn(projections, channelOrType)) {
    return projections[channelOrType](payload) ? {ok:true,value:payload} : {ok:false,code:'shape'};
  }
  const type = channelOrType === 'helper.talk.delta' ? 'talk.delta' : channelOrType;
  const helperSide = !Object.hasOwn(windowFrames, channelOrType);
  const rules = helperSide ? helperFrames : windowFrames;
  if (!Object.hasOwn(rules,type)) return {ok:false,code:'type'};
  if (!object(payload)) return {ok:false,code:'shape'};
  if (payload.v !== 1) return {ok:false,code:'version'};
  if (helperSide) {
    if (payload.type !== type) return {ok:false,code:'type'};
    if (!id(ctx.epoch) || payload.epoch !== ctx.epoch) return {ok:false,code:'epoch'};
  }
  if (!rules[type](payload)) return {ok:false,code:'shape'};
  if (helperSide && payload.key && payload.key.epoch !== ctx.epoch) return {ok:false,code:'epoch'};
  if (helperSide && ctx.key && payload.key && !keyEquals(ctx.key,payload.key)) return {ok:false,code:'key'};
  if ((payload.profile === 'talk' || payload.purpose === 'talk') && (payload.engine ?? ctx.engine) === 'codex')
    return {ok:false,code:'shape'};
  if (type === 'turn.start' && ctx.profile && (ctx.profile === 'talk') !== (payload.purpose === 'talk'))
    return {ok:false,code:'shape'};
  if (type === 'request.opened' && (ctx.profile === 'talk' ||
      (payload.key.engine === 'claude') !== (payload.kind === 'Bash'))) return {ok:false,code:'shape'};
  for (const [field, previous] of [['seq',ctx.lastSeq], ['rev',ctx.lastRev]]) {
    if (typeof previous === 'number' && typeof field === 'string' && Object.hasOwn(payload,field) &&
        payload[field] <= previous) return {ok:false,code:'order'};
  }
  return {ok:true,value:payload};
}
