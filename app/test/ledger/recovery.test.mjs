import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {beforeEach,afterEach,test} from 'vitest';
import {Journal} from '../../src/main/journal.mjs';
import {MainRequests} from '../../src/main/main-requests.mjs';
import {opened} from './fixtures.mjs';

let base;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(),'dl-step2-')); });
afterEach(async () => { await fs.rm(base,{recursive:true,force:true,maxRetries:3}); });
const midnight = Date.UTC(2027,0,1);

test('reopen both monthly files, preserve torn tails and reconcile in UTC order',async () => {
  let time = midnight-1;
  const fresh = () => new Journal({base,now:() => time});
  const append = (ticket,type) => fresh().flush({epoch:'interrupted',ticket,type});
  async function tear(month,ticket) {
    const file = path.join(fresh().dir,month+'.jsonl');
    const bytes = await fs.readFile(file,'utf8')+'{"v":1,"type":"open';
    await fs.writeFile(file,bytes);
    assert.equal((await fresh().readEvents(month)).length,1);
    await append(ticket,'opened');
    assert.ok((await fs.readFile(file,'utf8')).startsWith(bytes+'\n{"v":1,'));
  }
  await append('old','opened');
  await tear('2026-12','between');
  time = midnight;
  await append('old','decided');
  await tear('2027-01','new');
  const relaunched = new MainRequests({base,epoch:'new-launch',post:assert.fail,journal:fresh()});
  await relaunched.recover();
  const rows = await fresh().readAll();
  assert.deepEqual(rows.map(r => [r.type,r.ticket,r.reason]),[
    ['opened','old',undefined],['opened','between',undefined],['decided','old',undefined],['opened','new',undefined],
    ['cancelled','between','unclean-exit'],['cancelled','new','unclean-exit'],['unknown','old',undefined],
    ['recovered',undefined,undefined]
  ]);
  assert.deepEqual(rows.slice(0,3).map(r => r.time),[midnight-1,midnight-1,midnight].map(t => new Date(t).toISOString()));
  assert.deepEqual(relaunched.snapshot().pending,[]);
});

for (const scenario of ['quitting','unclean','decided']) {
  test('relaunch from the retained '+scenario+' epoch',async () => {
    const sent = [], failed = [];
    const snapshot = () => fs.readFile(path.join(base,'records/v1/runtime/processes.json'),'utf8').then(JSON.parse);
    let fail = false;
    const journal = new Journal({base,now:() => midnight-1,fsImpl:{...fs,async open(file,mode) {
      const handle = await fs.open(file,mode);
      if (fail && mode === 'a+') {
        handle.writeFile = async data => {
          failed.push([JSON.parse(data.trim()).type,(await snapshot()).quitting]);
          throw Error('synthetic write failure');
        };
      }
      return handle;
    }}});
    const main = new MainRequests({base,epoch:'e',journal,now:() => midnight-1,post:f => sent.push(f)});
    await main.recover();
    main.register('helper',101,'11111',100);
    const frame = opened(), ticket = await main.open(frame);
    assert.ok(ticket);
    fail = scenario !== 'decided';
    if (fail) {
      assert.equal(await main.decide(ticket,'allow_once'),'write-error');
      assert.deepEqual(failed,[['decided',false]]);
      assert.deepEqual(sent,[]);
      assert.equal(main.snapshot().recordStatus,'write-error');
      assert.equal(main.snapshot().pending[0].ticket,ticket);
      if (scenario === 'quitting') {
        await assert.rejects(main.beginQuit(),{code:'write-error'});
        assert.deepEqual(failed,[['decided',false],['cancelled',true]]);
        assert.deepEqual(sent,[{v:1,epoch:'e',type:'request.cancel',key:frame.key,reason:'quit'}]);
        // Storage can recover before the last job handle closes.
        fail = false;
        await main.finishQuit();
      }
    } else {
      assert.equal(await main.decide(ticket,'allow_once'),'accepted');
      assert.equal(sent.length,1);
      assert.equal(sent[0].type,'decision');
    }
    assert.deepEqual(await snapshot(),{epoch:'e',quitting:scenario==='quitting',processes:[
      {epoch:'e',role:'helper',pid:101,createdAt:'11111',parentPid:100}
    ]});
    const replayed = [];
    const restarted = () => new MainRequests({base,epoch:'relaunch',now:() => midnight,post:f => replayed.push(f)});
    const next = restarted();
    await next.recover();
    assert.deepEqual(next.snapshot().pending,[]);
    assert.equal(await next.decide(ticket,'allow_once'),'stale');
    const rows = await next.journal.readAll(), outcome = rows.at(-2);
    assert.deepEqual(rows.map(r => r.type),scenario==='decided' ?
      ['opened','decided','unknown','recovered'] : ['opened','cancelled','recovered']);
    assert.equal(outcome.ticket,ticket);
    assert.equal(outcome.requestId,rows[0].requestId);
    assert.equal(outcome.epoch,'e');
    if (scenario==='decided') {
      assert.equal(outcome.delivery,'unknown');
      assert.equal(outcome.decisionId,sent[0].decisionId);
    } else {
      assert.equal(outcome.delivery,'none');
      assert.equal(outcome.reason,scenario==='quitting' ? 'unflushed':'unclean-exit');
    }
    await restarted().recover();
    assert.deepEqual(await next.journal.readAll(),rows);
    assert.deepEqual(replayed,[]);
  });
}

test('unverifiable snapshot cannot authorize a partial sweep or suppress later ledger reconciliation',async()=>{
  const {sweepRetained}=await import('../../src/main/recovery.mjs');
  const epoch='bad',main={epoch,role:'main',pid:1,parentPid:0,createdAt:'5'};
  const h={epoch,role:'helper',pid:2,parentPid:1,createdAt:'6'};
  const bad={epoch,quitting:true,processes:[main,h,{...h,pid:3,parentPid:4}]};
  let inspected=0;
  assert.throws(()=>sweepRetained(bad,()=>{inspected++;}),/invalid-retained-root/);
  assert.equal(inspected,0);
  const make=epoch=>new MainRequests({base,epoch,post:assert.fail,sweep:async s=>sweepRetained(s,()=>{inspected++;})});
  const next=make('next');
  await fs.mkdir(path.dirname(next.file),{recursive:true});
  await fs.writeFile(next.file,JSON.stringify(bad));
  await next.journal.flush({epoch,type:'opened',ticket:'old'});
  await next.recover();
  await next.journal.flush({epoch:'next',type:'opened',ticket:'new'});
  await make('final').recover();
  const events=await next.journal.readAll();
  assert.equal(inspected,0);
  for (const ticket of ['old','new']) assert.ok(events.some(r=>r.ticket===ticket && r.reason==='unclean-exit'));
  assert.ok(events.some(r=>r.type==='recovered' && r.reason==='unverifiable'));
});
