import assert from 'node:assert/strict';
import os from 'node:os';
import {test} from 'vitest';
import {MainRequests} from '../../src/main/main-requests.mjs';
import {opened} from './fixtures.mjs';

function permutations(items) {
  if (!items.length) return [[]];
  return items.flatMap(item => permutations(items.filter(other => other !== item)).map(rest => [item,...rest]));
}

function harness(beforeFlush=async () => {}) {
  let clock=0, id=0;
  const history=[], sent=[];
  const journal={canAccept:() => true,async flush(row) {
    await beforeFlush(row);
    history.push({flushed:row});
  }};
  const main=new MainRequests({base:os.tmpdir(),epoch:'e',journal,now:() => clock,rng:() => 'token-'+ ++id,
    post(frame) { sent.push(frame); history.push({sent:frame}); }});
  return {main,history,sent,advance:ms => { clock+=ms; }};
}

async function exercise(frames,order,targets) {
  const {main,history,sent}=harness();
  const tickets=await Promise.all(frames.map(f => main.open(f)));
  const states=frames.map(() => 'pending'), options=frames.map(() => null);
  const cancels=frames.map(() => null);
  const retire=(index,reason) => {
    if (states[index]==='pending') {
      states[index]='cancelled';
      cancels[index]=reason;
    } else if (states[index]==='decided' && reason.endsWith('crash')) states[index]='unknown';
  };

  for (const event of order) {
    const index=targets[event];
    const count=sent.length;
    if (event==='allow' || event==='deny') {
      const option=event==='allow' ? 'allow_once':'reject_once';
      const status=await main.decide(tickets[index],option);
      assert.equal(status==='accepted',states[index]==='pending');
      if (status==='accepted') {
        states[index]='decided';
        options[index]=option;
      }
    } else if (event==='window') {
      const before=main.snapshot(), historyLength=history.length;
      const active=states.some(s => s==='pending' || s==='decided');
      assert.equal(main.closeAction(0),active ? 'hide':'quit');
      assert.equal(main.closeAction(1),'hide');
      assert.deepEqual(main.snapshot(),before); // renderer refetch on reload
      assert.equal(history.length,historyLength);
    } else if (event==='helperCrash') {
      states.forEach((_,i) => retire(i,'helper-crash'));
      await main.crash();
    } else if (event==='engineCrash') {
      retire(index,'engine-crash');
      await main.crash(frames[index].key.engine);
    } else if (event==='cancel') {
      retire(index,'stopped');
      await main.cancel(frames[index].key,'stopped');
    } else {
      retire(index,'resolved');
      await main.close(frames[index].key,'resolved');
    }
    for (const f of sent.slice(count)) {
      if (f.type==='decision') {
        assert.ok(event==='allow' || event==='deny');
        assert.deepEqual(f.key,frames[index].key);
        assert.equal(states[index],'decided');
      }
    }
  }
  for (const [i,frame] of frames.entries()) {
    const rows=history.flatMap(h => h.flushed?.ticket===tickets[i] ? [h.flushed]:[]);
    const decisions=rows.filter(r => r.type==='decided');
    assert.deepEqual(decisions.map(r => r.optionId),options[i] ? [options[i]]:[]);
    assert.deepEqual(rows.filter(r => r.type==='cancelled').map(r => r.reason),cancels[i] ? [cancels[i]]:[]);
    const output=sent.filter(f => f.key.engine===frame.key.engine);
    assert.deepEqual(output,options[i] ? [{v:1,type:'decision',epoch:'e',key:frame.key,
      decisionId:decisions[0].decisionId,optionId:options[i]}] : cancels[i]==='resolved' ? [] :
      [{v:1,type:'request.cancel',epoch:'e',key:frame.key,reason:cancels[i]}]);
    if (options[i]) assert.ok(history.findIndex(h => h.flushed===decisions[0]) < history.findIndex(h => h.sent===output[0]));
    assert.equal(main.snapshot().recent.find(r => r.ticket===tickets[i]).delivery,options[i] ? 'unknown':'none');
  }
}

for (const engines of [['codex'],['claude','codex']]) {
  for (const clicks of [1,2]) {
    test(engines.join('+')+' with '+clicks+' click(s), every ordering and target assignment',async () => {
      const frames=engines.map(engine => opened(engine));
      const keys=frames.map((_,i) => i);
      const orders=permutations(['allow',...(clicks===2 ? ['deny']:[]),'cancel','window','helperCrash','engineCrash','close']);
      for (const cancel of keys) for (const close of keys) for (const engineCrash of keys)
        for (const allow of keys) for (const deny of clicks===2 ? keys:[undefined]) {
          const targets={cancel,close,engineCrash,allow,deny};
          for (const order of orders) {
            try { await exercise(frames,order,targets); }
            catch (cause) { throw Error(order.join(' -> ')+' '+JSON.stringify(targets),{cause}); }
          }
        }
    },120_000);
  }
}

test('a blocked flush holds the decision, competing click, close and engine loss in order',async () => {
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const {main,sent,history}=harness(async row => {
    if (row.type==='decided') { started.resolve(); await release.promise; }
  });
  const req=opened(), ticket=await main.open(req);
  const first=main.decide(ticket,'allow_once');
  await started.promise;
  const second=main.decide(ticket,'allow_once'), close=main.close(req.key,'resolved'), crash=main.crash('codex');
  assert.deepEqual(sent,[]);
  assert.equal(main.snapshot().pending[0].ticket,ticket);
  release.resolve();
  assert.deepEqual(await Promise.all([first,second,close,crash]),['accepted','already-decided',false,undefined]);
  assert.deepEqual(history.map(h => h.flushed?.type ?? h.sent.type),['opened','decided','decision','unknown']);
});

test('a retired request cannot receive a timed retry while its acknowledgement is outstanding',async () => {
  for (const end of ['close','cancel']) {
    const {main,sent,advance}=harness();
    const req=opened(), ticket=await main.open(req);
    await main.decide(ticket,'allow_once');
    await main[end](req.key,end==='close' ? 'resolved':'stopped');
    assert.equal(await main.open(req),null);
    advance(10_000); await main.tick();
    advance(10_000); await main.tick();
    assert.deepEqual(sent.map(f => f.type),['decision','session.stop']);
    assert.equal(main.snapshot().recent[0].delivery,'unknown');
  }
});
