import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {test} from 'vitest';
import {validate} from '../../src/shared/contract.mjs';
import {validateWire,fromHelper,toHelper} from '../../src/shared/wire.mjs';
import {EventEmitter} from 'node:events';
import {setImmediate as next} from 'node:timers/promises';
import {waitForAssignment} from '../../helper/arming.mjs';

test('every wire fixture agrees with both validators, including its error class',async () => {
  const dir = new URL('../fixtures/wire/',import.meta.url);
  const files = await fs.readdir(dir);
  assert.ok(files.length);
  for (const file of files) {
    const {channel,payload,ctx,expect,code} = JSON.parse(await fs.readFile(new URL(file,dir),'utf8'));
    const actual = validateWire(channel,payload,ctx);
    assert.deepEqual(actual,validate(channel,payload,ctx),file);
    assert.deepEqual(actual,expect === 'valid' ? {ok:true,value:payload} : {ok:false,code},file);
    if (actual.ok && ctx?.epoch && payload.type) {
      const incoming = fromHelper(payload,ctx), outgoing = toHelper(payload,ctx);
      assert.notEqual(incoming.ok,outgoing.ok,file);
      assert.deepEqual(incoming.ok ? incoming : outgoing,actual,file);
    }
  }
});

test('the armed helper ignores malformed, wrong-direction and old-epoch frames',async () => {
  const port = new EventEmitter(), received = [];
  waitForAssignment(port,'e',async () => ({receive:f => received.push(f)}),assert.fail);
  const emit = (type,fields={}) => port.emit('message',{data:{v:1,epoch:'e',type,...fields}});
  emit('armed');
  emit('pong',{nonce:'reverse'});
  emit('talk.delta',{sessionRef:'s',turnId:'t',seq:1,text:'reverse'});
  emit('session.start',{sessionRef:'s',engine:'codex',profile:'talk',caseDir:'case'});
  emit('shutdown',{deadlineMs:4999});
  emit('ping',{nonce:'old',epoch:'old'});
  emit('ping',{nonce:'ok'});
  await next();
  assert.deepEqual(received,[{v:1,epoch:'e',type:'ping',nonce:'ok'}]);
});
