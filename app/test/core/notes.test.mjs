// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { listNotes, openNote } from '../../src/main/notes/index.mjs';
import { openRecordedNote } from '../../src/main/notes/note-opens.mjs';
import { validate } from '../../src/shared/contract.mjs';

const NOTE = 'RESUME-PROMPT.md';
const DAY = 86_400_000;
const mtime = new Date(2025, 4, 15, 12);
const secret = 'synthetic-installation-secret';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  assert.ok(!/^c:[\\/]repos(?:[\\/]|$)/i.test(temp), 'Fixtures require a temporary directory outside C:/Repos');
  const base = await fs.mkdtemp(path.join(temp, 'whereami-test-'));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const roots = Object.fromEntries(['Dev', 'Fun', 'Learning', 'Private'].map(group => [group, path.join(base, group)]));
  await Promise.all(Object.values(roots).map(dir => fs.mkdir(dir)));
  /** @param {string} relative @param {string} content */
  async function write(relative, content) {
    const file = path.join(base, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    await fs.utimes(file, mtime, mtime);
    return file;
  }
  /** @param {string} dir @param {string} content */
  const note = (dir, content) => write(path.join(dir, NOTE), content);
  const options = {roots,now:mtime,secret};
  const rows = async (extra = {}) => (await listNotes({...options,...extra})).rows;
  return { base, roots, write, note, options, rows };
}


test('Header table, raw phase, local date mismatch and precise stale boundary', async t => {
  const f = await fixture(t);
  await f.note('Learning/sundial',['| Field | Value |','| --- | --- |','| **Last updated** | 2025-05-14 (review) |',
    '| Current phase |  *Draft*  v2  |','Current phase: ignored duplicate'].join('\r\n'));
  const at = async delta => (await f.rows({now:+mtime+delta}))[0];
  const row = await at(14*DAY);
  assert.deepEqual(row.lastUpdated[0].quotes,[{line:3,text:' 2025-05-14 (review) '}]);
  assert.deepEqual(row.phase[0].quotes,[{line:4,text:'  *Draft*  v2  '}]);
  assert.ok(row.dateMismatch);
  assert.equal(row.age,14);
  assert.equal(row.stale,false);
  assert.equal((await at(14*DAY+1)).stale,true);
  assert.equal((await at(-DAY)).age,0);
  for (const date of ['2025-05-15','2025-02-30','unknown','']) {
    await f.note('Learning/sundial',date ? 'Last updated: '+date : 'unheaded');
    const row = await at(0);
    assert.deepEqual(row.lastUpdated.flatMap(e => e.quotes.map(q => q.text)),date ? [' '+date] : []);
    assert.equal(row.dateMismatch,false);
  }
});

test('First action wins in source order, heading quotes stop at 15, inline pipes stay literal',async t => {
  const f = await fixture(t);
  const body = Array.from({length:16},(_,i) => '  task '+(i+1)+'  ');
  const heading = ['## 2. **Next Steps**',...body].join('\n');
  await f.note('Dev/project','| Next actions |  Ask *verbatim*  |\n'+heading);
  assert.deepEqual((await f.rows())[0].nextAction,[{label:' Next actions ',line:1,quotes:[{line:1,text:'  Ask *verbatim*  '}]}]);
  await f.note('Dev/project',heading);
  assert.deepEqual((await f.rows())[0].nextAction,[{label:'## 2. **Next Steps**',line:1,
    quotes:body.slice(0,15).map((text,i) => ({line:i+2,text}))}]);
  await f.note('Dev/project','1. **Next action:**  copy A | B  \n');
  const [row] = await f.rows();
  assert.deepEqual(row.nextAction[0].quotes,[{line:1,text:'  copy A | B  '}]);
  assert.equal((await openNote(row.noteId,f.options)).detail.finalNewline,true);
});

test('Separate owners retain their evidence and anchors while settled decisions stay out',async t => {
  const f = await fixture(t);
  const headings = ["Still open — Connor hasn't answered",'Open threads','The real blocker, unsolved',
    'Project state','★ Next session',"Connor's decisions — do not reopen"];
  const fields = ['needsYou','openItems','blockers','whereThingsStand','nextAction'];
  const lines = headings.flatMap((h,i) => ['## '+h,'Evidence '+i]);
  lines.push('Open calls for the user: one question','Open calls: second thread',
    '## Already decided by the user — no open answers','retired decision');
  await f.note('Dev/project',lines.join('\n'));
  const [row] = await f.rows();
  fields.forEach((field,i) => {
    assert.deepEqual(row[field][0],{label:lines[2*i],line:2*i+1,quotes:[{line:2*i+2,text:'Evidence '+i}]});
    assert.doesNotMatch(JSON.stringify(row[field]),/decisions|retired decision/);
  });
  assert.deepEqual(row.needsYou[1].quotes,[{line:13,text:' one question'}]);
  assert.deepEqual(row.openItems[1].quotes,[{line:14,text:' second thread'}]);
  assert.equal(row.openItems.length,2);
});

test('Fences and dated subtrees yield a 40-line miss, empty label collects following lines',async t => {
  const f = await fixture(t);
  const lines = ['~~~~md','## Next steps','Next action: fence','~~~~','## 2025-06-01 history','### Start here',
    'Next session: dated','#### Details','| Next step | dated row |','## Journal',
    ...Array.from({length:36},(_,i) => 'Prose line '+(i+11))];
  await f.note('Dev/project',lines.join('\n'));
  const [miss] = await f.rows();
  for (const field of ['needsYou','openItems','blockers','whereThingsStand','nextAction']) assert.deepEqual(miss[field],[]);
  assert.deepEqual(miss.missPreview,lines.slice(0,40).map((text,i) => ({line:i+1,text})));
  lines.push('**Next action:**','  one exact line','\tand another','','not part of entry');
  await f.note('Dev/project',lines.join('\n'));
  const [found] = await f.rows();
  assert.deepEqual(found.missPreview,[]);
  assert.deepEqual(found.nextAction,[{label:'**Next action:**',line:47,
    quotes:[{line:48,text:'  one exact line'},{line:49,text:'\tand another'}]}]);
});

test('Every anchor and the final line of a 113 KiB hostile note resolve to inert data',async t => {
  const f = await fixture(t);
  const attack = '<script>alert("x")</script> <img src="https://invalid.example/image" onerror=\'boom\'>';
  const start = ['**Next action**: '+attack,...Array(100).fill('x'.repeat(1024)),''].join('\n');
  const tail = '\nLAST <line>';
  const text = start+'x'.repeat(113*1024-Buffer.byteLength(start+tail))+tail;
  await f.note('Dev/hostile&name',text);
  await f.note('Fun/second','Next steps: another source');
  const anchors = new Set();
  for (const row of await f.rows()) {
    assert.ok(validate('view.note.public',row).ok);
    const {detail} = await openNote(row.noteId,f.options);
    assert.ok(validate('view.note.detail',detail).ok);
    detail.lines.forEach(({line},i) => {
      assert.equal(line,i+1);
      const anchor = row.noteId+'-'+line;
      assert.ok(!anchors.has(anchor));
      anchors.add(anchor);
    });
    for (const entry of row.nextAction) for (const quote of [entry,...entry.quotes]) {
      assert.ok(anchors.has(row.noteId+'-'+quote.line));
    }
    if (row.group === 'Dev') {
      assert.equal(row.nextAction[0].quotes[0].text,' '+attack);
      assert.equal(detail.lines.map(q => q.text).join('\n'),text);
      assert.deepEqual(detail.lines.at(-1),{line:103,text:'LAST <line>'});
      assert.equal(detail.finalNewline,false);
    }
  }
});

test('Containment', async t => {
  const f = await fixture(t);
  const secret = 'PRIVATE_SECRET_74a6';
  const privateNote = await f.note('Private/vault', 'Next action: ' + secret);
  const outsideNote = await f.note('Dev-other/leak', 'outside evidence');
  const host = path.join(f.roots.Dev, 'host');
  const history = await f.write('Dev/host/RESUME-HISTORY.md', [
    '# 2025-08-05 latest', '# 2023-01-01 old', '# 2025-08-05 tie', '# 2026-02-31 invalid',
    '```', '# 2099-01-01 fenced', '```'
  ].join('\n'));
  const publicNote = await f.note('Dev/host', [
    '## Next action', 'Read [history](RESUME-HISTORY.md), `sub/with spaces.txt` and plan.md.',
    'Ignore ../host-sibling/sibling.txt and [outside](../../../Dev-other/leak/RESUME-PROMPT.md).',
    'Ignore `private-link/leak.txt` and `sibling-link/sibling.txt`.',
    'Ignore https://invalid.example/fake.md and C:\\outside\\fake.md.',
    'Ignore /absolute/fake.md and [missing](absent.md).'
  ].join('\n'));
  await f.write('Private/vault/leak.txt', secret);
  await f.write('Dev/host/sub/with spaces.txt', 'local');
  await f.write('Dev/host/plan.md', 'local');
  await f.write('Dev/host/fake.md', 'unnamed');
  const sibling = await f.write('Dev/host-sibling/sibling.txt', 'outside host');
  const junction = (target, name) => fs.symlink(target, name, 'junction');
  await junction(path.dirname(privateNote), path.join(host, 'private-link'));
  await junction(host, path.join(host, 'cycle'));
  await junction(path.dirname(sibling), path.join(host, 'sibling-link'));
  await junction(path.dirname(outsideNote), path.join(f.roots.Dev, 'out'));
  await junction(host, path.join(f.roots.Private, 'out'));
  const linkTargets = new Map();
  let emulated = false;
  for (const [dir, target] of [['private-note', privateNote], ['outside-note', outsideNote], ['duplicate-note', publicNote]]) {
    const file = path.join(f.roots.Fun, dir, NOTE);
    await fs.mkdir(path.dirname(file));
    try {
      await fs.symlink(target, file, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      // Model only the unavailable file reparse point. All directory junctions and reads are real.
      linkTargets.set(file.toLowerCase(), target);
      emulated = true;
    }
  }
  if (emulated) t.diagnostic('Windows denied file symlinks; injected their realpath results. Directory junctions are native.');

  const opened = [];
  const io = {...fs, realpath:file => Promise.resolve(linkTargets.get(file.toLowerCase()) ?? fs.realpath(file)),
    async open(file,flags) {
      opened.push(file);
      assert.ok([publicNote,history].includes(file),'Unexpected content open '+file);
      return fs.open(file,flags);
    }, readFile() { assert.fail('content must use a verified handle'); }};
  const rows = await f.rows({fsImpl:io});
  assert.deepEqual(rows.map(p => [p.group,p.name]),[['Dev','host'],['Private','vault']]);
  assert.deepEqual(rows[1],{name:'vault',group:'Private',age:0});
  assert.deepEqual(opened.sort(),[publicNote,history].sort());
  assert.ok(!JSON.stringify(rows).includes(secret) && !JSON.stringify(rows).includes(f.roots.Private));
  assert.deepEqual(rows[0].companions.map(c => c.name).sort(),['RESUME-HISTORY.md','plan.md',path.join('sub','with spaces.txt')].sort());
  assert.deepEqual(rows[0].companions.find(c => c.name === 'RESUME-HISTORY.md').latest,{line:1,text:'# 2025-08-05 latest'});
  const full = await openNote(rows[0].noteId,{...f.options,fsImpl:io});
  assert.equal(full.status,'opened');
  assert.ok(!JSON.stringify(full).includes(secret));
});

test('Private hardlinks get a Private card and are never read', async t => {
  const f = await fixture(t);
  const privateNote = await f.note('Private/nested/vault', '# 2025-05-15 PRIVATE_HARDLINK_SECRET');
  const publicNote = await f.note('Fun/reader', 'Next action: Read RESUME-HISTORY.md');
  const aliasDir = path.join(f.roots.Dev, 'alias');
  await fs.mkdir(aliasDir);
  try {
    await fs.link(privateNote, path.join(aliasDir, NOTE));
    await fs.link(privateNote, path.join(path.dirname(publicNote), 'RESUME-HISTORY.md'));
  } catch (error) {
    if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EACCES', 'EXDEV', 'EMLINK'].includes(error.code)) throw error;
    t.skip('Fixture file system refused hardlinks: ' + error.message);
    return;
  }

  const io = {...fs,open(file,flags) {
    assert.equal(file,publicNote,'Only the independent public note may be opened');
    return fs.open(file,flags);
  },readFile() { assert.fail('unchecked read'); }};
  const rows = await f.rows({fsImpl:io});
  assert.deepEqual(rows.map(p => [p.name,p.group]),[['reader','Fun'],['alias','Private'],['vault','Private']]);
  assert.deepEqual(rows[0].companions,[]);
  assert.deepEqual(rows.slice(1),['alias','vault'].map(name => ({name,group:'Private',age:0})));
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_HARDLINK_SECRET/);
});

async function snapshot(dir) {
  const result = [];
  for (const child of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, child.name);
    const stat = await fs.stat(file);
    result.push([file, stat.mtimeMs, child.isDirectory() ? await snapshot(file) : await fs.readFile(file, 'utf8')]);
  }
  return result;
}


test('Depth zero through four, skipped folders, fresh explicit expansions and hash-only log',async t => {
  const f = await fixture(t), project = 'Dev/one/two/three/four';
  await f.note(project,'Next action: first version');
  await f.note(project+'/five','depth-five');
  await f.note('Fun','Next action: root note');
  for (const skip of ['.git','node_modules','.venv']) await f.note('Dev/'+skip+'/hidden','skip-marker');
  const state = () => Promise.all(Object.values(f.roots).map(snapshot));
  const before = await state();
  const rows = await f.rows();
  assert.deepEqual(rows.map(p => p.name),['four','Fun']);
  const canonical = await fs.realpath(path.join(f.base,project));
  const hash = createHmac('sha256',secret).update(path.normalize(canonical).toLowerCase()).digest('hex');
  assert.equal(rows[0].noteId,hash);
  const logBase = path.join(f.base,'user-data');
  const stamp = new Date(mtime);
  const first = await openRecordedNote(logBase,hash,f.options);
  assert.deepEqual(first.detail.lines,[{line:1,text:'Next action: first version'}]);
  assert.deepEqual(await state(),before);
  await f.note(project,'Next action: changed version');
  const changed = await state();
  await f.rows();
  const second = await openRecordedNote(logBase,hash,f.options);
  assert.deepEqual(second.detail.lines,[{line:1,text:'Next action: changed version'}]);
  assert.deepEqual(await state(),changed);
  await fs.rm(path.join(f.base,project,NOTE));
  assert.equal((await openRecordedNote(logBase,hash,f.options)).status,'stale');
  const dir = path.join(logBase,'records','v1');
  assert.deepEqual(await fs.readdir(dir),['note-opens.jsonl']);
  const expected = JSON.stringify({timestamp:stamp.toISOString(),projectHash:hash})+'\n';
  assert.equal(await fs.readFile(path.join(dir,'note-opens.jsonl'),'utf8'),expected.repeat(2));
});
test('Empty roots invoke no filesystem operations, including fresh lookup of opaque IDs', async () => {
  const fsImpl = new Proxy(fs,{get() { assert.fail('filesystem touched'); }});
  for (const roots of [{},undefined]) {
    const opts = {roots,secret,fsImpl};
    assert.deepEqual(await listNotes(opts),{configured:false,rows:[]});
    assert.deepEqual(await openNote('a'.repeat(64),opts),{status:'stale'});
  }
});
test('Replacing a listed public note with a Private target retires its ID before any open',async t => {
  const f = await fixture(t);
  const file = await f.note('Dev/reading','public note');
  const privateFile = await f.note('Private/vault','PRIVATE_ONLY');
  const [row] = await f.rows();
  await fs.unlink(file);
  await fs.link(privateFile,file);
  const fsImpl = {...fs,open() { assert.fail('Private file opened'); },readFile() { assert.fail('Private file read'); }};
  assert.deepEqual(await openNote(row.noteId,{...f.options,fsImpl}),{status:'stale'});
});
