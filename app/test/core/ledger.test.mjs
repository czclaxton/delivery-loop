// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../../src/shared/ledger.mjs';
import { validate } from '../../src/shared/contract.mjs';

/** @param {string|number} [requestId] @returns {import('../../src/shared/ledger.mjs').Open} */
function request(requestId = 1) {
  return {v:1,type:'request.opened',epoch:'e',key:{epoch:'e',engine:'codex',sessionId:'sid',requestId},
    sessionRef:'s',turnId:'t',itemId:'i',kind:'command',command:'fixture',cwd:'case',
    options:['allow_once','reject_once'],seq:typeof requestId === 'number' ? requestId : 100};
}
function setup() {
  let clock = 100, sequence = 0;
  const controls = {fail:'',gate:Promise.resolve()};
  /** @type {any[]} */ const events = [], sent = [];
  const ledger = new Ledger({epoch:'e',now:() => clock,rng:() => 'token-'+ ++sequence,
    async flush(e) {
      if (e.type === 'decided') await controls.gate;
      if (controls.fail === e.type) throw Error('disk');
      events.push(e);
    },
    send(frame) {
      assert.ok(validate(frame.type,frame,{epoch:'e'}).ok);
      if (frame.type === 'decision') {
        assert.ok(events.some(e => e.type === 'decided' && e.decisionId === frame.decisionId &&
          e.requestId === frame.key.requestId && e.optionId === frame.optionId),'send before matching intent');
      }
      sent.push(frame);
      if (controls.fail === 'send') throw Error('transport');
    }});
  return {ledger,events,sent,controls,advance:(n) => { clock += n; }};
}

test('A double click and a close during flush serialize behind exactly one decision', async () => {
  const {ledger,controls,sent,events} = setup();
  const req = request(), ticket = await ledger.open(req);
  let release;
  controls.gate = new Promise(resolve => { release = resolve; });
  const first = ledger.decide(ticket,'allow_once');
  const second = ledger.decide(ticket,'reject_once');
  const close = ledger.close(req.key,'resolved');
  await Promise.resolve();
  assert.equal(sent.length,0);
  assert.equal(ledger.snapshot().pending.length,1);
  release();
  assert.deepEqual(await Promise.all([first,second,close]),['accepted','already-decided',false]);
  assert.equal(await ledger.cancel(req.key,'quit'),false);
  assert.equal(await ledger.open(req),null);
  assert.deepEqual(events.map(e => e.type),['opened','decided']);
  assert.deepEqual(sent.map(m => m.type),['decision']);
});

test('Cancellation and early close retire the ticket, including close before open', async () => {
  for (const reason of ['quit','resolved','session-ended','aborted']) {
    const {ledger,events,sent} = setup(), req = request();
    const ticket = await ledger.open(req);
    if (reason === 'quit') await ledger.cancel(req.key,reason);
    else await ledger.close(req.key,reason);
    assert.equal(events.at(-1).reason,reason);
    assert.equal(await ledger.decide(ticket,'allow_once'),'stale');
    assert.equal(await ledger.open(req),null);
    const unseen = request('new');
    await ledger.close(unseen.key,'answered');
    assert.equal(await ledger.open(unseen),null);
    assert.ok(!sent.some(f => f.type === 'decision'));
  }
});

test('Later-first clicks bind to separate typed request IDs and use only offered options', async () => {
  const {ledger,sent} = setup();
  const earlier = request(1), later = request('1');
  later.options = ['reject_once'];
  const a = await ledger.open(earlier), b = await ledger.open(later);
  assert.deepEqual(ledger.snapshot().pending.map(p => p.ticket),[a,b]);
  assert.equal(await ledger.open(later),b);
  assert.equal(await ledger.decide(b,'allow_once'),'stale');
  assert.equal(await ledger.decide(b,'reject_once'),'accepted');
  assert.equal(await ledger.decide(a,'allow_once'),'accepted');
  assert.deepEqual(sent.map(m => [m.key.requestId,m.optionId]),[['1','reject_once'],[1,'allow_once']]);
});

test('Failed intent flush keeps ticket pending, failed send consumes it', async () => {
  const {ledger,sent,controls} = setup();
  const ticket = await ledger.open(request());
  controls.fail = 'decided';
  assert.equal(await ledger.decide(ticket,'allow_once'),'write-error');
  assert.deepEqual(sent,[]);
  assert.equal(ledger.snapshot().pending[0].ticket,ticket);
  controls.fail = 'send';
  assert.equal(await ledger.decide(ticket,'reject_once'),'accepted');
  assert.equal(await ledger.decide(ticket,'allow_once'),'already-decided');
  assert.deepEqual(ledger.snapshot().pending,[]);
});

test('Resend once at 10 seconds, stop at 20 seconds, keep independent effect', async () => {
  const {ledger,sent,advance,events} = setup(), req = request();
  const ticket = await ledger.open(req);
  await ledger.decide(ticket,'allow_once');
  await ledger.stop();
  await ledger.effect(req.key,'one-match');
  advance(9999); await ledger.tick();
  assert.equal(sent.length,1);
  advance(1); await ledger.tick();
  assert.deepEqual(sent[1],sent[0]);
  advance(9999); await ledger.tick();
  assert.equal(sent.length,2);
  advance(1); await ledger.tick();
  advance(20000); await ledger.tick();
  assert.equal(sent.length,3);
  assert.deepEqual(sent[2],{v:1,epoch:'e',type:'session.stop',sessionRef:'s',reason:'delivery-unknown'});
  assert.equal(events.filter(e => e.type === 'decided').length,1);
  assert.deepEqual(ledger.snapshot().recent[0],{ticket,time:new Date(100).toISOString(),engine:'codex',
    decision:'allow_once',source:'you',delivery:'unknown',result:null,effect:'one-match'});
});

test('ID-bound duplicate applied is idempotent, closed decision can report deny-recheck', async () => {
  const {ledger,sent,events,advance} = setup(), req = request();
  const ticket = await ledger.open(req);
  await ledger.decide(ticket,'allow_once');
  await ledger.close(req.key,'answered');
  const ack = {v:1,type:'decision.applied',epoch:'e',key:req.key,decisionId:sent[0].decisionId,result:'deny-recheck',wrote:false};
  assert.equal(await ledger.applied({...ack,decisionId:'wrong'}),false);
  assert.equal(await ledger.applied({...ack,key:request('1').key}),false);
  assert.ok(await ledger.applied({...ack,wrote:true}));
  assert.ok(await ledger.applied(ack));
  advance(20000); await ledger.tick();
  assert.equal(sent.length,1);
  assert.equal(events.filter(e => e.type === 'applied').length,1);
  const row = ledger.snapshot().recent[0];
  assert.equal(row.result,'deny-recheck');
  assert.equal(row.delivery,'applied');
  assert.equal(row.decision,'allow_once');
});

test('Conflicting reuse stops its session, expired turns and stopping mode refuse new work', async () => {
  const {ledger,sent} = setup(), req = request();
  const ticket = await ledger.open(req);
  assert.equal(await ledger.open({...req,command:'different'}),null);
  assert.equal(sent.at(-1).type,'session.stop');
  assert.equal(await ledger.decide(ticket,'allow_once'),'stale');
  assert.equal(await ledger.open(request('again')),null);
  const other = {...request('other'),sessionRef:'other'};
  const later = await ledger.open(other);
  await ledger.endTurn(other.sessionRef,other.turnId);
  assert.equal(await ledger.decide(later,'allow_once'),'stale');
  assert.equal(await ledger.open({...other,key:request('new').key}),null);
  await ledger.stop();
  assert.equal(await ledger.decide(ticket,'allow_once'),'stopping');
});

test('Quit cancels even during a journal failure and crash never retries a flushed intent', async () => {
  const {controls,ledger,sent} = setup();
  await ledger.open(request());
  await ledger.open(request(2));
  controls.fail = 'cancelled';
  await assert.rejects(ledger.stop());
  assert.equal(sent.filter(m => m.type === 'request.cancel').length,2);
  assert.equal(ledger.snapshot().pending.length,0);
  assert.equal(await ledger.open(request(3)),null);
  const b = setup();
  await b.ledger.decide(await b.ledger.open(request()),'allow_once');
  await b.ledger.crash('codex');
  b.advance(20000); await b.ledger.tick();
  assert.equal(b.ledger.snapshot().recent[0].delivery,'unknown');
  assert.equal(b.sent.length,1);
});

/** @param {string[]} items @returns {string[][]} */
const permutations = items => items.length === 0 ? [[]] :
  items.flatMap(x => permutations(items.filter(y => y !== x)).map(tail => [x,...tail]));
test('All 24 orderings of decide, cancel, close and crash preserve intent and retirement', async () => {
  for (const order of permutations(['decide','cancel','close','crash'])) {
    const {ledger,events,sent} = setup(), req = request(), ticket = await ledger.open(req);
    const calls = {decide:() => ledger.decide(ticket,'allow_once'), cancel:() => ledger.cancel(req.key),
      close:() => ledger.close(req.key,'aborted'), crash:() => ledger.crash()};
    await Promise.all(order.map(op => calls[op]()));
    const expected = Number(order[0] === 'decide');
    assert.equal(events.filter(e => e.type === 'decided').length,expected,order.join(','));
    assert.equal(sent.filter(f => f.optionId === 'allow_once').length,expected,order.join(','));
    assert.equal(ledger.snapshot().pending.length,0);
  }
});

test('Snapshots retain all pending cards and only the ten most recent rows', async () => {
  const {ledger} = setup();
  for (let n=0; n<12; n++) await ledger.open(request(n));
  const {pending,recent} = ledger.snapshot();
  assert.equal(pending.length,12);
  assert.deepEqual(recent.map(r => r.ticket),pending.slice(2).reverse().map(r => r.ticket));
  for (const card of pending) assert.ok(validate('view.pending',card).ok);
  for (const row of recent) assert.ok(validate('view.recent',row).ok);
});

test('Engine loss closes only its own waits, stale sequence opens never create tickets', async () => {
  const {ledger,sent} = setup();
  const codex = request(4), claude = request('sdk');
  claude.key.engine = 'claude';
  claude.kind = 'Bash';
  claude.sessionRef = 'claude-session';
  const a = await ledger.open(codex), b = await ledger.open(claude);
  assert.equal(await ledger.open(request(3)),null);
  await ledger.crash('codex');
  assert.equal(await ledger.decide(a,'allow_once'),'stale');
  assert.equal(await ledger.decide(b,'reject_once'),'accepted');
  assert.deepEqual(sent.map(m => [m.type,m.key.engine]),[['request.cancel','codex'],['decision','claude']]);
});
