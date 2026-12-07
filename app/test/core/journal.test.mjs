// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Journal, reconcile } from '../../src/main/journal.mjs';
import { Ledger } from '../../src/shared/ledger.mjs';
import { readSettings, writeSettings } from '../../src/main/settings.mjs';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const tmp = await fs.realpath(os.tmpdir());
  assert.doesNotMatch(tmp,/^c:[\\/]repos(?:[\\/]|$)/i);
  const base = await fs.mkdtemp(path.join(tmp,'dl-records-'));
  t.after(() => fs.rm(base,{recursive:true,force:true,maxRetries:3}));
  return base;
}
const december = Date.UTC(2026,11,31,23,59,59);
test('Append preserves a torn tail, starts a fresh line and rolls over at UTC midnight', async t => {
  const base = await fixture(t), dir = path.join(base,'records','v1','journal');
  let now = december;
  const open = () => new Journal({base,now:() => now});
  const journal = open();
  await journal.flush({type:'opened',epoch:'e',ticket:'one'});
  const file = path.join(dir,'2026-12.jsonl');
  await fs.appendFile(file,'{"partial":"incomplete');
  const reopened = open();
  assert.equal((await reopened.readEvents('2026-12')).length,1);
  await reopened.flush({type:'cancelled',epoch:'e',ticket:'one',reason:'aborted'});
  assert.match(await fs.readFile(file,'utf8'),/\n\{"partial":"incomplete\n\{"v":1/);
  assert.deepEqual((await reopened.readEvents('2026-12')).map(e => e.type),['opened','cancelled']);
  now += 1000;
  await reopened.flush({type:'clean-quit',epoch:'e'});
  assert.equal((await reopened.readEvents('2027-01'))[0].time,'2027-01-01T00:00:00.000Z');
  assert.deepEqual(await fs.readdir(dir),['2026-12.jsonl','2027-01.jsonl']);
  await assert.rejects(reopened.readEvents('../outside'),/invalid-month/);
});
test('A failed sync blocks acceptance and rolls back before the next successful flush', async t => {
  const base = await fixture(t);
  let fail = true;
  const io = {...fs,async open(...args) {
    const h = await fs.open(...args);
    const sync = h.sync.bind(h);
    h.sync = async () => { if (fail) throw Error('synthetic disk fault'); await sync(); };
    return h;
  }};
  const journal = new Journal({base,fsImpl:io,now:() => december});
  await assert.rejects(journal.flush({type:'decided',ticket:'a',epoch:'e'}),{code:'write-error'});
  assert.equal(journal.canAccept(),false);
  fail = false;
  await journal.flush({type:'decided',ticket:'b',epoch:'e'});
  assert.equal(journal.canAccept(),true);
  assert.deepEqual((await journal.readEvents('2026-12')).map(e => e.ticket),['b']);
});

test('Durable projection hashes external typed IDs and commands, drops uncontrolled fields and enum values', async t => {
  const base = await fixture(t), journal = new Journal({base,now:() => december});
  const secret = 'unique synthetic payload';
  for (const requestId of [1,'1']) await journal.flush({type:'opened',epoch:'e',requestId,sessionId:secret,
    itemId:secret,engine:'codex',ticket:'card',command:secret,commandClass:'fixture',reason:secret,prompt:secret,
    raw:secret,note:secret,chat:secret,stderr:secret});
  const events = await journal.readEvents('2026-12');
  assert.ok(!JSON.stringify(events).includes(secret));
  assert.deepEqual(Object.keys(events[0]).sort(),['v','time','epoch','type','requestId','sessionId','itemId','engine',
    'ticket','commandHash','commandClass'].sort());
  assert.equal(events[0].commandHash,createHash('sha256').update(secret).digest('hex'));
  assert.notEqual(events[0].requestId,events[1].requestId);
});

test('Recovery cancels pending by retained quit marker, marks unresolved decisions unknown and is repeatable', async t => {
  const base = await fixture(t), j = new Journal({base,now:() => december});
  for (const epoch of ['quitting','lost','clean']) {
    for (const ticket of ['p','d','a','c']) await j.flush({epoch,type:'opened',ticket,requestId:ticket});
    for (const ticket of ['d','a']) await j.flush({epoch,type:'decided',ticket,requestId:ticket,decisionId:ticket});
    await j.flush({epoch,type:'applied',ticket:'a'});
    await j.flush({epoch,type:'cancelled',ticket:'c'});
  }
  await j.flush({epoch:'clean',type:'clean-quit'});
  const before = await j.readEvents('2026-12');
  const snapshots = [{epoch:'quitting',quitting:true}];
  assert.deepEqual(await reconcile(j,before,snapshots),{pending:[]});
  const after = await j.readEvents('2026-12');
  const recovery = after.slice(before.length);
  assert.deepEqual(recovery.map(e => [e.type,e.ticket,e.reason]),[
    ['cancelled','p','unflushed'],['unknown','d',undefined],['recovered',undefined,undefined],
    ['cancelled','p','unclean-exit'],['unknown','d',undefined],['recovered',undefined,undefined]]);
  assert.equal(recovery[0].requestId,before[0].requestId);
  assert.ok(recovery.every(e => !e.optionId && e.epoch !== 'clean'));
  await reconcile(j,after,snapshots);
  assert.deepEqual(await j.readEvents('2026-12'),after);
});
test('Settings initialize a stable secret, default missing roots and replace atomically', async t => {
  const base = await fixture(t);
  const settings = await Promise.all([readSettings(base),readSettings(base)]);
  assert.deepEqual(settings[0],settings[1]);
  assert.match(settings[0].secret,/^[0-9a-f]{64}$/);
  assert.deepEqual(settings[0].roots,{});
  const roots = {Dev:path.join(base,'synthetic')};
  await writeSettings(base,{...settings[0],roots});
  assert.deepEqual((await readSettings(base)).roots,roots);
  const dir = path.join(base,'records','v1'), file = path.join(dir,'settings.json');
  assert.deepEqual(await fs.readdir(dir),['settings.json']);
  await fs.writeFile(file,JSON.stringify({v:1,secret:settings[0].secret}));
  assert.deepEqual(await readSettings(base),settings[0]);
  assert.throws(() => writeSettings(base,{...settings[0],roots:{Dev:'relative'}}),/invalid-settings/);
});

test('An unflushed click and quit recover from the retained process snapshot without a durable allow', async t => {
  const base = await fixture(t);
  let writable = true, n = 0;
  const journal = new Journal({base,now:() => december,fsImpl:{...fs,async mkdir(...args) {
    if (!writable) throw Error('disk unavailable');
    return fs.mkdir(...args);
  }}});
  const sent = [];
  const ledger = new Ledger({epoch:'e',now:() => december,rng:() => 't'+ ++n,
    flush:e => journal.flush(e),canAccept:() => journal.canAccept(),send:m => sent.push(m)});
  const ticket = await ledger.open({v:1,epoch:'e',type:'request.opened',
    key:{epoch:'e',engine:'codex',sessionId:'session',requestId:1},sessionRef:'s',turnId:'t',itemId:'i',
    kind:'command',command:'fixture',cwd:'case',options:['allow_once','reject_once'],seq:0});
  writable = false;
  assert.equal(await ledger.decide(ticket,'allow_once'),'write-error');
  assert.equal(await ledger.decide(ticket,'allow_once'),'write-error');
  assert.deepEqual(ledger.snapshot().pending.map(c => c.ticket),[ticket]);
  assert.deepEqual(sent,[]);
  await assert.rejects(ledger.stop(),{code:'write-error'});
  assert.deepEqual(sent.map(m => m.type),['request.cancel']);
  const restart = new Journal({base,now:() => december});
  await reconcile(restart,await restart.readEvents('2026-12'),[{epoch:'e',quitting:true}]);
  const events = await restart.readEvents('2026-12');
  assert.deepEqual(events.map(e => e.type),['opened','cancelled','recovered']);
  assert.equal(events[1].reason,'unflushed');
});
