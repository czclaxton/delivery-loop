import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {searchTraces} from '../../scripts/chat-trace-search.mjs';
import {inspectTraces} from '../../gate/talk.mjs';

const since='2026-12-07T12:00:00.000Z';
const failure=code=>Object.assign(Error('synthetic failure'),{code});

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dl-trace-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}

test('junction targets are classified across roots without searching through any link',async t=>{
  const dir=await fixture(t),root=path.join(dir,'scan'),other=path.join(dir,'second');
  const inside=path.join(other,'child'),outside=path.join(dir,'scan-sibling');
  const alias=path.join(dir,'alias'),missing=path.join(dir,'missing'),needle=randomUUID();
  for (const folder of [root,inside,outside,missing]) await fs.mkdir(folder,{recursive:true});
  await fs.symlink(other,alias,'junction');
  const links=[inside,outside,missing].map(target=>path.join(root,path.basename(target)));
  for (const [i,target] of [inside,outside,missing].entries()) await fs.symlink(target,links[i],'junction');
  await fs.rmdir(missing);
  for (const folder of [inside,outside]) await fs.writeFile(path.join(folder,'marker'),needle);
  const aliasedRoot=path.join(alias,'child');
  const result=await searchTraces([root,aliasedRoot],needle,{since});
  assert.deepEqual(result.matches,[{file:path.join(aliasedRoot,'marker'),count:1}]);
  assert.equal(result.matchCount,1);
  assert.deepEqual(result.coveredUnreadable.sort(),links.slice(0,2).sort());
  assert.deepEqual(result.unreadable,[links[2]]);
  for (const [i,name] of ['reparseInside','reparseOutside','reparseUnresolved'].entries())
    assert.deepEqual(result.classes[name],{count:1,paths:[links[i]]});
  assert.ok(!JSON.stringify(result).includes(needle));
});

test('a vanished file is covered after recheck and a partial read retains its match',async t=>{
  const root=await fixture(t),file=path.join(root,'ephemeral'),needle=randomUUID();
  await fs.writeFile(file,needle);
  const result=await searchTraces([root],needle,{since,stream:async function* (candidate) {
    yield await fs.readFile(candidate);
    await fs.unlink(candidate);
    throw failure('EIO');
  }});
  assert.deepEqual(result.classes.gone,{count:1,paths:[file]});
  assert.deepEqual(result.coveredUnreadable,[file]);
  assert.deepEqual(result.unreadable,[]);
  assert.deepEqual(result.matches,[{file,count:1}]);
});

test('a listed file that vanishes before inspection is covered and an unknown metadata error stays unproven',async t=>{
  const root=await fixture(t),gone=path.join(root,'gone'),unknown=path.join(root,'unknown');
  for (const file of [gone,unknown]) await fs.writeFile(file,'');
  const {readdir,lstat}=fs;
  t.mock.method(fs,'readdir',async dir=>{
    const names=await readdir(dir);
    await fs.unlink(gone);
    return names;
  });
  t.mock.method(fs,'lstat',file=>{
    if (file===unknown) throw failure('EIO');
    return lstat(file);
  });
  const result=await searchTraces([root],'needle',{since});
  assert.equal(result.matchCount,0);
  assert.deepEqual(result.classes.gone,{count:1,paths:[gone]});
  assert.deepEqual(result.classes.unknown,{count:1,paths:[unknown]});
  assert.deepEqual(result.coveredUnreadable,[gone]);
  assert.deepEqual(result.unreadable,[unknown]);
});

test('only a refused exclusive create covers a non-listable directory',async t=>{
  const root=await fixture(t);
  const names=['access-denied','permission-denied','writable','disk-full','cleanup-error','listing-error'];
  const [access,permission,writable,full,cleanup,listError]=names.map(name=>path.join(root,name));
  for (const name of names) await fs.mkdir(path.join(root,name));
  const {readdir}=fs;
  t.mock.method(fs,'readdir',async file=>{
    if (file===root) return readdir(file);
    throw failure(file===listError?'EIO':'EACCES');
  });
  const {openSync,unlinkSync}=syncFs,probes=[];
  t.mock.method(syncFs,'openSync',(file,flags)=>{
    probes.push(file);
    assert.equal(flags,'wx');
    const dir=path.dirname(file);
    if (dir===access) throw failure('EACCES');
    if (dir===permission) throw failure('EPERM');
    if (dir===full || dir===listError) throw failure('ENOSPC');
    return openSync(file,flags);
  });
  t.mock.method(syncFs,'unlinkSync',file=>{
    if (path.dirname(file)===cleanup) throw failure('EPERM');
    unlinkSync(file);
  });
  const result=await searchTraces([root],'needle',{since});
  assert.equal(result.classes.directoryCreateRefused.count,2);
  assert.deepEqual(result.classes.directoryCreateRefused.paths.sort(),[access,permission].sort());
  assert.deepEqual(result.classes.directoryWritable,{count:1,paths:[writable]});
  assert.equal(result.classes.directoryProbeError.count,3);
  assert.deepEqual(result.classes.directoryProbeError.paths.sort(),[cleanup,full,listError].sort());
  assert.deepEqual(result.coveredUnreadable.sort(),[access,permission].sort());
  assert.deepEqual(result.unreadable.sort(),[writable,full,cleanup,listError].sort());
  assert.deepEqual(probes.map(file=>path.dirname(file)).sort(),[access,permission,writable,full,cleanup,listError].sort());
  assert.equal(new Set(probes.map(file=>path.basename(file))).size,probes.length);
  assert.deepEqual(await readdir(writable),[]);
  const [left]=await readdir(cleanup);
  assert.equal((await fs.stat(path.join(cleanup,left))).size,0);
});

test('G8 persists class evidence and gives a readable match priority over incomplete coverage',async t=>{
  const root=await fixture(t),base=path.join(root,'userData'),config=path.join(root,'config');
  const evidence=path.join(root,'evidence'),rawLogs=path.join(root,'logs'),temp=path.join(root,'temp');
  for (const dir of [base,config,evidence,rawLogs,temp]) await fs.mkdir(dir);
  for (const [key,value] of Object.entries({CLAUDE_CONFIG_DIR:config,TEMP:temp,LOCALAPPDATA:root})) {
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if (old===undefined) delete process.env[key]; else process.env[key]=old;});
  }
  const link=path.join(config,'link'),outside=path.join(root,'outside'),needle=randomUUID();
  await fs.mkdir(outside);
  await fs.symlink(outside,link,'junction');
  const s={base,rawLogs,evidence,traceNeedles:[needle],traceSince:since,fact() {}};
  await inspectTraces(s);
  const report=()=>fs.readFile(path.join(evidence,'trace-coverage.json'),'utf8').then(JSON.parse);
  assert.deepEqual((await report()).classes.reparseOutside,{count:1,paths:[link]});
  await fs.rmdir(outside);
  await assert.rejects(inspectTraces(s),{outcome:'unproven',reason:'trace-coverage-incomplete'});
  assert.deepEqual((await report()).classes.reparseUnresolved,{count:1,paths:[link]});
  const file=path.join(rawLogs,'readable');
  await fs.writeFile(file,needle);
  await assert.rejects(inspectTraces(s),{outcome:'fail',reason:'chat-trace-found'});
  const traces=await report();
  assert.equal(traces.matchCount,1);
  assert.deepEqual(traces.matches,[{file,count:1}]);
  assert.ok(!JSON.stringify(traces).includes(needle));
});
