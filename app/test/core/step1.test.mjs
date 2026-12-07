import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setImmediate as next} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {launchEnv,sdkEnv} from '../../src/shared/environment.mjs';
import {inventory,verifyManifest} from '../../src/main/manifest.mjs';
import {decodeMembers,activeCount,extendedLimits} from '../../src/main/job-layout.mjs';
import {waitForAssignment} from '../../helper/arming.mjs';
import {Check} from '../../helper/check.mjs';

test('Helper and engine inherit exactly the case-insensitive launch allowlist',()=>{
  const names='pAtH PATHEXT SystemRoot SystemDrive WINDIR COMSPEC TEMP TMP LOCALAPPDATA APPDATA USERPROFILE HOMEDRIVE HOMEPATH USERNAME USERDOMAIN ProgramFiles ProgramFiles(x86) ProgramW6432 ProgramData PUBLIC ALLUSERSPROFILE CLAUDE_CONFIG_DIR CODEX_HOME'.split(' ');
  const expected=Object.fromEntries(names.map(n=>[n,'present']));
  const source={...expected,Claude_API_Key:'secret',NODE_OPTIONS:'x',Electron_foo:'x',chroMe_BAR:'x',HOME:'x',PATH_SUFFIX:'x'};
  assert.deepEqual(launchEnv(source),expected);
  assert.deepEqual(sdkEnv({...launchEnv(source),SDK_ADDED:'1',Node_Options:'x',CHROME_x:'x',electron_A:'x'}),
    {...expected,SDK_ADDED:'1'});
});

test('Manifest refuses changed bytes, missing files and additional nested files',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'dl-manifest-')); t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'helper'), manifest=path.join(tmp,'manifest.json');
  await fs.mkdir(path.join(root,'lib'),{recursive:true});
  const name=path.join(root,'lib','entry.mjs');
  await fs.writeFile(name,'original'); await fs.writeFile(manifest,JSON.stringify(await inventory(root)));
  await verifyManifest(root,manifest);
  await fs.writeFile(name,'tampered'); await assert.rejects(verifyManifest(root,manifest),/mismatch/);
  await fs.unlink(name); await assert.rejects(verifyManifest(root,manifest),/mismatch/);
  await fs.writeFile(name,'original'); await fs.writeFile(path.join(root,'lib','extra'),'extra');
  await assert.rejects(verifyManifest(root,manifest),/mismatch/);
});

test('Windows x64 job structures encode only kill-on-close and decode pointer-sized process IDs',()=>{
  const expected=Buffer.alloc(144); expected.writeUInt32LE(0x2000,16); assert.deepEqual(extendedLimits(),expected);
  const accounting=Buffer.alloc(48); accounting.writeUInt32LE(5,36); accounting.writeUInt32LE(3,40);
  assert.equal(activeCount(accounting),3);
  const list=Buffer.alloc(24); list.writeUInt32LE(2); list.writeUInt32LE(2,4);
  list.writeBigUInt64LE(123n,8); list.writeBigUInt64LE(999n,16); assert.deepEqual(decodeMembers(list),[123,999]);
  assert.throws(()=>decodeMembers(list.subarray(0,16))); list.writeUInt32LE(3); assert.throws(()=>decodeMembers(list));
});

test('No SDK import, probe or child work precedes a valid arm; duplicate arm starts once',async()=>{
  const port=new EventEmitter(), events=[], frame=(type,extra={})=>({data:{v:1,epoch:'e',type,...extra}});
  waitForAssignment(port,'e',async()=>{events.push('start');return {receive:f=>events.push(f.type)};},()=>events.push('exit'));
  port.emit('message',frame('ping',{nonce:'x'})); port.emit('message',frame('armed',{epoch:'old'}));
  port.emit('message',frame('armed',{extra:true})); await next(); assert.deepEqual(events,[]);
  port.emit('message',frame('armed')); port.emit('message',frame('armed'));
  port.emit('message',frame('ping',{nonce:'x'})); await next(); assert.deepEqual(events,['start','ping']);
});
test('Parent port loss before assignment exits without loading a runtime',async()=>{
  const port=new EventEmitter(); let starts=0,exits=0;
  waitForAssignment(port,'e',()=>{starts++;},()=>exits++);
  port.emit('close'); port.emit('message',{data:{v:1,type:'armed',epoch:'e'}}); port.emit('disconnect');
  await next(); assert.equal(starts,0); assert.equal(exits,1);
});
test('An Allow click after the witness changes writes one denial and duplicate messages re-ack it',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dl-check-')); t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.copyFile(new URL('../../helper/witness.mjs',import.meta.url),path.join(dir,'witness.mjs'));
  const frames=[],answers=[],p=new Check({engine:'codex',sessionRef:'s',caseDir:dir},(type,f)=>frames.push({type,...f}),'e',false);
  p.session='thread'; p.init({}); p.turnId='turn'; p.id=randomUUID(); p.purpose='fixture';
  const answer=p.approve({session:'thread',requestId:3,itemId:'item',kind:'command',summary:'node witness.mjs '+p.id,
    cwd:dir,privileges:()=>true,correlated:true,canAllow:true},v=>answers.push(v));
  assert.equal(frames.at(-1).type,'request.opened'); assert.deepEqual(answers,[]);
  await fs.writeFile(path.join(dir,'witness.txt'),'different\n');
  const entry=[...p.requests.values()][0], decision={decisionId:'d',optionId:'allow_once'};
  await p.settle(entry,decision); await answer; await p.settle(entry,decision);
  assert.deepEqual(answers,['DENY']); assert.deepEqual(frames.filter(f=>f.type==='decision.applied').map(f=>[f.result,f.wrote]),
    [['deny-recheck',true],['deny-recheck',false]]);
});
