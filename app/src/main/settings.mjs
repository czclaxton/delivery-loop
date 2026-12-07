// @ts-check
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

/** @typedef {import('./notes/index.mjs').Roots} Roots */
/** @typedef {{v:1,secret:string,roots:Roots}} Settings */
/** @type {Map<string,Promise<unknown>>} */
const queues = new Map();
/** @template T @param {string} base @param {(file:string)=>Promise<T>} op */
function serial(base,op) {
  const file = path.resolve(base,'records','v1','settings.json');
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => op(file));
  queues.set(key,next);
  return next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
}

/** @param {any} input @returns {Settings} */
function checked(input) {
  const roots = input?.roots === undefined ? {} : input.roots;
  if (input?.v !== 1 || typeof input.secret !== 'string' || !input.secret ||
      !roots || typeof roots !== 'object' || Array.isArray(roots) ||
      !Object.entries(roots).every(([g,p]) => ['Dev','Fun','Learning','Private'].includes(g) &&
        typeof p === 'string' && path.isAbsolute(p))) throw new Error('invalid-settings');
  return {v:1,secret:input.secret,roots:{...roots}};
}
/** @param {string} file @param {Settings} settings */
async function replace(file,settings) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const tmp = file+'.'+randomUUID()+'.tmp';
  const h = await fs.open(tmp,'wx',0o600);
  try {
    try {
      await h.writeFile(JSON.stringify(settings)+'\n','utf8');
      await h.sync();
    } finally { await h.close(); }
    await fs.rename(tmp,file);
  } finally { await fs.rm(tmp,{force:true}); }
  return settings;
}

/** Create the installation identity exactly once, on first use. @param {string} base */
export function readSettings(base) {
  return serial(base,async file => {
    try { return checked(JSON.parse(await fs.readFile(file,'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return replace(file,checked({v:1,secret:randomBytes(32).toString('hex')}));
  });
}
/** @param {string} base @param {Settings} settings */
export function writeSettings(base,settings) {
  const value = checked(settings);
  return serial(base,file => replace(file,value));
}
