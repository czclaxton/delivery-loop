// @ts-check
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { annotate, entries, fileMentions, leadingDate, localDate } from './matcher.mjs';

/** @typedef {'Dev'|'Fun'|'Learning'|'Private'} Group */
/** @typedef {Partial<Record<Group,string>>} Roots */
/** @typedef {{roots?:Roots, now?:number|Date, secret:string, fsImpl?:typeof fs}} Options */
/** @typedef {{dir:string,group:Group}} Root */
/** @typedef {{dir:string,group:Group,file:string,identity:string,mtime:number,direct:boolean,multiple:boolean}} Project */
const NOTE = 'RESUME-PROMPT.md';
const DAY = 86_400_000;
/** @type {Group[]} */
const groups = ['Dev','Fun','Learning','Private'];
const ignored = new Set(['.git','node_modules','.venv']);
/** @param {string} p */
const fold = p => path.normalize(p).toLowerCase();
/** @param {string} a @param {string} b */
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
/** @param {string} root @param {string} target */
function within(root,target) {
  const rel = path.relative(fold(root),fold(target));
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
/** @param {{dev:bigint,ino:bigint}} stat */
const identity = stat => [stat.dev,stat.ino].join(':');
/** @template T @param {()=>Promise<T>} op */
async function accessible(op) {
  try { return await op(); }
  catch (error) {
    if (['ENOENT','ENOTDIR','ELOOP','EACCES','EPERM','EINVAL'].includes(error.code)) return null;
    throw error;
  }
}

/** Discover metadata first, so a later Private alias can veto an earlier public candidate.
 * @param {Roots} roots @param {typeof fs} io */
async function discover(roots,io) {
  /** @type {Root[]} */
  const resolved = [];
  for (const group of groups) {
    const configured = roots[group];
    if (!configured || !path.isAbsolute(configured)) continue;
    const dir = await accessible(() => io.realpath(configured));
    if (dir) resolved.push({dir,group});
  }
  resolved.sort((a,b) => Number(b.group === 'Private') - Number(a.group === 'Private') || b.dir.length - a.dir.length);
  /** @param {string} file */
  const owner = file => resolved.find(root => within(root.dir,file));
  const visited = new Set();
  const privateIds = new Set();
  /** @type {Project[]} */
  const candidates = [];
  const queue = resolved.map(root => ({...root,depth:0}));
  for (const {dir,group,depth} of queue) {
    const root = owner(dir);
    if (!root || (group === 'Private' && root.group !== 'Private') || visited.has(fold(dir))) continue;
    const parts = path.relative(root.dir,dir).split(path.sep);
    if (parts.length > 4 || parts.some(p => ignored.has(p.toLowerCase()))) continue;
    visited.add(fold(dir));
    const file = await accessible(() => io.realpath(path.join(dir,NOTE)));
    const origin = file && owner(file);
    if (file && origin) {
      const relative = path.relative(origin.dir,file).split(path.sep);
      if (relative.length <= 5 && !relative.some(p => ignored.has(p.toLowerCase()))) {
        const st = await accessible(() => io.stat(file,{bigint:true}));
        if (st?.isFile()) {
          const fileId = identity(st);
          if (group === 'Private' || root.group === 'Private' || origin.group === 'Private') privateIds.add(fileId);
          const project = origin.group === 'Private' && root.group !== 'Private' ? path.dirname(file) : dir;
          candidates.push({dir:project, group:root.group,file,identity:fileId,multiple:st.nlink !== 1n,
            direct:fold(path.join(dir,NOTE)) === fold(file), mtime:Number(st.mtimeMs) + Number(st.mtimeNs % 1000000n)/1e6});
        }
      }
    }
    if (depth === 4) continue;
    const children = await accessible(() => io.readdir(dir,{withFileTypes:true}));
    for (const child of children ?? []) {
      if (ignored.has(child.name.toLowerCase()) || !(child.isDirectory() || child.isSymbolicLink())) continue;
      const target = await accessible(() => io.realpath(path.join(dir,child.name)));
      const dest = target && owner(target);
      if (target && dest && (root.group !== 'Private' || dest.group === 'Private') &&
          (await accessible(() => io.stat(target)))?.isDirectory()) queue.push({dir:target,group:dest.group,depth:depth+1});
    }
  }
  for (const p of candidates) if (privateIds.has(p.identity)) p.group = 'Private';
  /** @param {Project} a @param {Project} b */
  const order = (a,b) => cmp(a.group,b.group) || cmp(fold(a.dir),fold(b.dir));
  candidates.sort((a,b) => Number(b.direct)-Number(a.direct) || order(a,b));
  const dirs = new Set(), files = new Set();
  const projects = candidates.filter(p => {
    if (dirs.has(fold(p.dir)) || files.has(fold(p.file)) || (p.multiple && p.group !== 'Private')) return false;
    dirs.add(fold(p.dir));
    files.add(fold(p.file));
    return true;
  }).sort(order);
  return {projects,owner,privateIds};
}

/** Recheck both namespace and file identity; read through the verified handle.
 * @param {typeof fs} io @param {string} name @param {string} canonical
 * @param {string} expectedId @param {(p:string)=>boolean} safe */
async function readVerified(io,name,canonical,expectedId,safe) {
  return accessible(async () => {
    const check = async () => {
      const real = await io.realpath(name);
      return fold(real) === fold(canonical) && safe(real);
    };
    if (!await check()) return null;
    const st = await io.stat(canonical,{bigint:true});
    if (!st.isFile() || st.nlink !== 1n || identity(st) !== expectedId) return null;
    const handle = await io.open(canonical,'r');
    try {
      const current = await handle.stat({bigint:true});
      if (!current.isFile() || current.nlink !== 1n || identity(current) !== expectedId || !await check()) return null;
      return await handle.readFile('utf8');
    } finally { await handle.close(); }
  });
}

/** @typedef {Awaited<ReturnType<typeof discover>>} Discovery */
/** @param {Discovery} discovery @param {string} file */
function publicPath({owner},file) {
  const root = owner(file);
  return !!root && root.group !== 'Private';
}
/** @param {Project} p @param {Discovery} d @param {typeof fs} io */
function readNote(p,d,io) {
  if (p.group === 'Private' || d.privateIds.has(p.identity)) return null;
  return readVerified(io,path.join(p.dir,NOTE),p.file,p.identity,f => publicPath(d,f));
}

/** @param {import('./matcher.mjs').Row[]} rows @param {Project} p @param {Discovery} d @param {typeof fs} io */
async function companions(rows,p,d,io) {
  const found = new Map();
  /** @param {string} file */
  const safe = file => within(p.dir,file) && publicPath(d,file);
  for (const name of new Set(fileMentions(rows))) {
    const candidate = path.resolve(p.dir,name.replace(/[\\/]/g,path.sep));
    if (!safe(candidate)) continue;
    const file = await accessible(() => io.realpath(candidate));
    if (!file || !safe(file) || fold(file) === fold(p.file) || found.has(fold(file))) continue;
    const st = await accessible(() => io.stat(file,{bigint:true}));
    if (!st?.isFile() || st.nlink !== 1n || d.privateIds.has(identity(st))) continue;
    const item = {name:path.relative(p.dir,file)};
    if (path.basename(file).toLowerCase() === 'resume-history.md') {
      const content = await readVerified(io,candidate,file,identity(st),safe);
      if (content === null) continue;
      let latest = '';
      for (const row of annotate(content)) {
        if (row.date && row.date > latest) {
          item.latest = numbered(row);
          latest = row.date;
        }
      }
    }
    found.set(fold(file),item);
  }
  return [...found.values()];
}
/** @param {{number:number,raw:string}} row */
const numbered = row => ({line:row.number,text:row.raw});
/** @param {string} secret @param {Project} project */
function noteId(secret,project) {
  if (!secret) throw new Error('missing-secret');
  return createHmac('sha256',secret).update(fold(project.dir)).digest('hex');
}

/** @param {Options} options */
export async function listNotes({roots = {}, now = Date.now(), secret, fsImpl:io = fs}) {
  if (!groups.some(g => roots[g])) return {configured:false,rows:[]};
  const d = await discover(roots,io);
  const rows = [];
  for (const p of d.projects) {
    const elapsed = Number(now)-p.mtime;
    const base = {name:path.basename(p.dir),group:p.group,age:Math.max(0,Math.floor(elapsed/DAY))};
    if (p.group === 'Private') { rows.push(base); continue; }
    const content = await readNote(p,d,io);
    if (content === null) continue;
    const lines = annotate(content);
    const fields = entries(lines);
    /** @param {string} field */
    const project = field => fields[field].map(e => ({label:e.label,line:e.number,quotes:e.body.map(numbered)}));
    const date = leadingDate(fields['Last updated'][0]?.body[0].raw ?? '');
    rows.push({...base,noteId:noteId(secret,p),stale:elapsed > 14*DAY,lastUpdated:project('Last updated'),
      dateMismatch:date !== null && date !== localDate(p.mtime),phase:project('Current phase'),
      nextAction:project('Next action'),missPreview:fields['Next action'].length ? [] : lines.slice(0,40).map(numbered),
      needsYou:project('Needs you'),openItems:project('Open items'),blockers:project('Blockers'),
      whereThingsStand:project('Where things stand'),companions:await companions(lines,p,d,io)});
  }
  return {configured:true,rows};
}

/** Read-only lookup. Main routes explicit expansions through openRecordedNote.
 * @param {string} id @param {Options} options */
export async function openNote(id,{roots = {},secret,fsImpl:io = fs}) {
  if (!/^[0-9a-f]{64}$/.test(id)) return {status:'stale'};
  const d = await discover(roots,io);
  const p = d.projects.find(p => p.group !== 'Private' && noteId(secret,p) === id);
  if (!p) return {status:'stale'};
  const content = await readNote(p,d,io);
  if (content === null) return {status:'unavailable'};
  const detail = {noteId:id,lines:annotate(content).map(numbered),finalNewline:/[\r\n]$/.test(content)};
  return {status:'opened',detail};
}
