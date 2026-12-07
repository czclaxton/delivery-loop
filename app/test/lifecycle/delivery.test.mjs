import assert from 'node:assert/strict';
import {test} from 'vitest';
import {MainRequests} from '../../src/main/main-requests.mjs';
import {replay,temp,until} from '../adapters/replay.mjs';

// Replay the actual helper router and Codex adapter. The synthetic subprocess
// appends a witness line on each JSON-RPC accept, including any duplicate.
for (const drop of ['first decision','first ack','both acks']) test('delivery after dropping '+drop,async ctx=>{
  const cleanup=[];
  ctx.onTestFinished(async()=>{for (const fn of cleanup.reverse()) await fn();});
  const fixture={after:fn=>cleanup.push(fn)};
  const base=temp(fixture,'dl-lifecycle-');
  let clock=0,acks=0,main,ticket;
  const outbound=[],inFlight=[];
  let ingress=Promise.resolve();
  const rig=replay(fixture,f=>{
    if (f.type==='decision.applied' && ++acks && (drop==='both acks' || drop==='first ack' && acks===1)) return;
    ingress=ingress.then(async()=>{
      switch (f.type) {
        case 'request.opened': ticket=await main.open(f);break;
        case 'decision.applied': await main.applied(f);break;
        case 'request.closed': await main.close(f.key,f.reason);break;
        case 'effect.observed': await main.effect(f.key,f.witness.lineCount===1?'one-match':'mismatch');break;
        case 'turn.ended': await main.endTurn(f.sessionRef,f.turnId);break;
      }
    });
  });
  main=new MainRequests({base,epoch:rig.epoch,now:()=>clock,post:f=>{
    outbound.push(f);
    if (drop==='first decision' && outbound.length===1) return;
    inFlight.push(rig.send(f.type,f));
  }});
  await main.recover();
  const s=await rig.start('codex',{execute:true});await s.run();s.ask(71);
  await until(()=>ticket);assert.equal(await main.decide(ticket,'allow_once'),'accepted');
  async function finishTurn(){
    await Promise.all(inFlight);
    s.codex('completed',{status:'completed',output:s.id+'\n'});
    await s.finish();await ingress;
  }
  if (drop!=='first decision') await finishTurn();
  assert.equal(main.snapshot().recent[0].delivery,'pending');
  clock=9999;await main.tick();assert.equal(outbound.length,1);
  clock=10000;await main.tick();await Promise.all(inFlight);await ingress;
  assert.deepEqual(outbound,[outbound[0],outbound[0]]);
  if (drop==='first decision') await finishTurn();
  clock=19999;await main.tick();assert.equal(outbound.length,2);
  clock=20000;await main.tick();await Promise.all(inFlight);await ingress;
  const unknown=drop==='both acks';
  assert.deepEqual(outbound.slice(2).map(f=>[f.type,f.sessionRef,f.reason]),unknown?[['session.stop',s.ref,'delivery-unknown']]:[]);
  assert.deepEqual(s.rpc.writes.filter(m=>m.id===71),[{id:71,result:{decision:'accept'}}]);
  assert.deepEqual(s.lines(),[s.id]);
  assert.equal(acks,drop==='first decision'?1:2);
  const row=main.snapshot().recent[0];
  assert.deepEqual([row.decision,row.delivery,row.effect],['allow_once',unknown?'unknown':'applied','one-match']);
  const rows=await main.journal.readAll();
  assert.deepEqual(rows.filter(e=>e.type==='decided').map(e=>e.optionId),['allow_once']);
  assert.deepEqual(rows.filter(e=>['unknown','applied','cancelled'].includes(e.type)).map(e=>e.type),[row.delivery]);
});
