// @ts-check
import {contractTable} from './contract-table.mjs';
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
export const plainObject = v => v !== null && typeof v === 'object' &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** @param {Record<string, Rule>} required @param {Record<string, Rule>} [optional] @returns {Rule} */
function shape(required, optional = {}) {
  return v => plainObject(v) &&
    Object.keys(v).every(k => Object.hasOwn(required, k) || Object.hasOwn(optional, k)) &&
    Object.entries(required).every(([k, rule]) => Object.hasOwn(v, k) && rule(v[k])) &&
    Object.entries(optional).every(([k, rule]) => !Object.hasOwn(v, k) || rule(v[k]));
}

/** UTC calendar dates with Z and optional fractional seconds. @type {Rule} */
export const timestamp = v => {
  if (!str(v) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v)) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 19) === v.slice(0, 19);
};

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const table = contractTable({str,id,int,integer:Number.isSafeInteger,positive,bool,one,nullable,list,shape,timestamp,
  uuid:v => id(v) && uuidPattern.test(v),
  refine:(rule,predicate) => v => rule(v) && predicate(v),
  union:(...rules) => v => rules.some(rule => rule(v))
});
const {key} = table;
/** @param {Key} k */
export function keyString(k) {
  if (!key(k)) throw new TypeError('invalid-key');
  return JSON.stringify([k.epoch, k.engine, k.sessionId, k.requestId]);
}
/** @param {Key} a @param {Key} b */
export function keyEquals(a, b) {
  return key(a) && key(b) && keyString(a) === keyString(b);
}

/**
 * Use .reply for invoke results, helper.talk.delta for the helper event, and
 * view.* for unenveloped projections. Supply the last accepted counters for
 * this stream when checking freshness. Validation never advances the cursor.
 * @param {string} channelOrType @param {any} payload @param {Context} ctx @param {any} tables @param {(rule:any,value:any)=>boolean} accepts
 * @returns {{ok:true,value:any}|{ok:false,code:'type'|'shape'|'version'|'epoch'|'key'|'order'}}
 */
export function checkContract(channelOrType, payload, ctx, tables, accepts) {
  const {projections,windowFrames,helperFrames} = tables;
  if (typeof channelOrType !== 'string') return {ok:false,code:'type'};
  if (Object.hasOwn(projections, channelOrType)) {
    return accepts(projections[channelOrType],payload) ? {ok:true,value:payload} : {ok:false,code:'shape'};
  }
  const type = channelOrType === 'helper.talk.delta' ? 'talk.delta' : channelOrType;
  const helperSide = !Object.hasOwn(windowFrames, channelOrType);
  const rules = helperSide ? helperFrames : windowFrames;
  if (!Object.hasOwn(rules,type)) return {ok:false,code:'type'};
  if (!plainObject(payload)) return {ok:false,code:'shape'};
  if (payload.v !== 1) return {ok:false,code:'version'};
  if (helperSide) {
    if (payload.type !== type) return {ok:false,code:'type'};
    if (!id(ctx.epoch) || payload.epoch !== ctx.epoch) return {ok:false,code:'epoch'};
  }
  if (!accepts(rules[type],payload)) return {ok:false,code:'shape'};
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

/** @param {string} channel @param {any} payload @param {Context} [ctx] */
export function validate(channel,payload,ctx = {}) {
  return checkContract(channel,payload,ctx,table,(rule,value) => rule(value));
}
