// @ts-check
import {z} from 'zod';
import {contractTable} from './contract-table.mjs';
import {checkContract,plainObject,timestamp,uuidPattern} from './contract.mjs';

function shape(required, optional = {}) {
  const fields = {...required};
  for (const [key,schema] of Object.entries(optional)) fields[key] = schema.optional();
  // Electron structured clone can deliver non-JSON values, including an explicit undefined.
  return z.custom(value => typeof value === 'object' && plainObject(value) &&
    Object.keys(required).every(key => Object.hasOwn(value,key)) &&
    Object.keys(value).every(key => Object.hasOwn(fields,key) && value[key] !== undefined)).pipe(z.object(fields).strict());
}

const table = contractTable({
  str:z.string(), id:z.string().min(1), integer:z.int(), int:z.int().nonnegative(), positive:z.int().positive(),
  bool:z.boolean(), timestamp:z.string().refine(timestamp), uuid:z.string().regex(uuidPattern),
  one:(...values) => z.literal(values), nullable:s => s.nullable(), list:s => z.array(s), shape,
  refine:(s,rule) => s.refine(rule), union:(...schemas) => z.union(schemas)
});

/** @param {string} channel @param {any} payload @param {import('./contract.mjs').Context} [ctx] */
export function validateWire(channel,payload,ctx = {}) {
  return checkContract(channel,payload,ctx,table,(schema,value) => schema.safeParse(value).success);
}

function directional(schemas,frame,ctx) {
  const type = frame?.type;
  if (typeof type !== 'string' || !Object.hasOwn(schemas,type)) return {ok:false,code:'type'};
  return validateWire(type === 'talk.delta' ? 'helper.talk.delta' : type,frame,ctx);
}
export const fromHelper = (frame,ctx) => directional(table.fromHelper,frame,ctx);
export const toHelper = (frame,ctx) => directional(table.toHelper,frame,ctx);
