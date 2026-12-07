// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { validate, keyEquals, keyString } from '../../src/shared/contract.mjs';

test('Contract v1 wire fixtures cover both outcomes for every channel and projection', async () => {
  const dir = new URL('../fixtures/wire/',import.meta.url);
  const names = new Set();
  const outcomes = new Map();
  for (const file of await fs.readdir(dir)) {
    const f = JSON.parse(await fs.readFile(new URL(file,dir),'utf8'));
    assert.equal(file,f.name+'.json');
    assert.ok(!names.has(f.name));
    names.add(f.name);
    const got = validate(f.channel,f.payload,f.ctx);
    const want = f.expect === 'valid' ? {ok:true,value:f.payload} : {ok:false,code:f.code};
    assert.deepEqual(got,want,f.name);
    outcomes.set(f.channel,(outcomes.get(f.channel) ?? new Set()).add(f.expect));
  }
  const required = [
    'state.get','state.get.reply','request.decide','request.decide.reply','check.run','check.run.reply',
    'talk.send','talk.send.reply','talk.stop','talk.stop.reply','notes.list','notes.list.reply','note.open',
    'note.open.reply','state.changed','talk.delta','armed','session.start','turn.start','decision','request.cancel',
    'session.stop','ping','shutdown','helper.ready','proc.spawned','session.started','request.opened','request.closed',
    'decision.applied','effect.observed','unasked','helper.talk.delta','turn.ended','session.ended','pong','shutdown.done',
    'view.helper','view.engine','view.recent','view.pending','view.note.private','view.note.public',
    'view.note.detail','view.talk','view.notes'
  ];
  for (const channel of required) assert.deepEqual(outcomes.get(channel),new Set(['valid','invalid']),channel);
});

test('Key identity retains the JSON-RPC ID type and all four coordinates', () => {
  /** @type {import('../../src/shared/contract.mjs').Key} */
  const key = {epoch:'e',engine:'codex',sessionId:'with|separator',requestId:1};
  for (const delta of [{requestId:'1'},{sessionId:'other'},{epoch:'other'}]) {
    assert.equal(keyEquals(key,{...key,...delta}),false);
    assert.notEqual(keyString(key),keyString({...key,...delta}));
  }
  assert.ok(keyEquals(key,{...key}));
});
