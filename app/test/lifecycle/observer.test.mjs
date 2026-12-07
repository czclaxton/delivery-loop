import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {test} from 'vitest';
import {identity} from '../../src/shared/windows-process.mjs';
import {safeDir} from '../../src/shared/check-fixture.mjs';
import {injectKill,observe,observeOwned,ownedSnapshot,until} from '../../gate/evidence.mjs';

// Three synthetic processes, all launched in the disposable directory. Closing
// stdin lets any remaining descendants exit if an assertion interrupts the test.
const standIn=`
const depth=Number(process.argv[1]);
let child;
if (depth<2) child=require('node:child_process').spawn(process.execPath,
  [...process.execArgv,String(depth+1)],{stdio:['pipe','inherit','ignore'],windowsHide:true});
console.log(JSON.stringify({depth,pid:process.pid,parentPid:process.ppid}));
process.stdin.resume().once('end',()=>child?.stdin.end());
`;
test('outside observer records the owned chain, rejects a reused identity and flushes evidence before each verified kill',async()=>{
  const base=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'dl-observer-'));
  const main=spawn(process.execPath,['-e',standIn,'0'],{cwd:safeDir(base),stdio:['pipe','pipe','ignore'],windowsHide:true});
  const exited=once(main,'exit');
  try {
    const rows=[];
    for await (const line of createInterface({input:main.stdout})) {
      const {depth,pid,parentPid}=JSON.parse(line);
      rows[depth]={epoch:'test',role:['main','helper','engine'][depth],parentPid,...identity(pid)};
      if (rows.filter(Boolean).length===3) break;
    }
    const folder=path.join(base,'records/v1/runtime');
    await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(path.join(folder,'processes.json'),JSON.stringify({epoch:'test',processes:rows}));
    const snapshot=await ownedSnapshot(base);
    const stale=structuredClone(snapshot);
    stale.processes[2].createdAt=String(BigInt(stale.processes[2].createdAt)-1n);
    const reused=await observeOwned(stale);
    assert.deepEqual(reused.reused,[stale.processes[2]]);
    assert.deepEqual(reused.survivors,rows.slice(0,2));
    await assert.rejects(injectKill(stale,stale.processes[2],path.join(base,'stale.json')));
    for (const target of [...rows].reverse()) {
      const file=path.join(base,target.role+'.json');
      const report=await injectKill(snapshot,target,file);
      assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),report);
      assert.deepEqual(report.survivors,rows.slice(0,rows.indexOf(target)+1));
      assert.deepEqual(report.inaccessible,[]);
      assert.deepEqual(report.target,target);
    }
    await exited;
    const after=await observeOwned(snapshot);
    assert.deepEqual(after.survivors,[]);assert.deepEqual(after.inaccessible,[]);
  } finally {
    main.stdin.end();await exited;
    await fs.rm(base,{recursive:true,force:true,maxRetries:3});
  }
},45000);

test('armed observer waits for engine registration before killing the verified helper',async()=>{
  const dir=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'dl-start-observer-'));
  const code=`const child=require('node:child_process').spawn(process.execPath,['-e','process.stdin.resume()'],
    {stdio:['pipe','ignore','ignore'],windowsHide:true});
    console.log(child.pid);process.stdin.resume().on('end',()=>child.stdin.end());`;
  const helper=spawn(process.execPath,['-e',code],{cwd:dir,stdio:['pipe','pipe','ignore'],windowsHide:true});
  const exited=once(helper,'exit');
  try {
    const [line]=await once(createInterface({input:helper.stdout}),'line');
    const epoch='synthetic',target={...identity(helper.pid),epoch,role:'helper',parentPid:process.pid};
    const snapshot={epoch,processes:[{...identity(process.pid),epoch,role:'main',parentPid:process.ppid},target]};
    const readyFile=path.join(dir,'armed.json'),registry=path.join(dir,'registry.json'),evidenceFile=path.join(dir,'before.json');
    await fs.writeFile(registry,JSON.stringify(snapshot));
    const result=observe({mode:'inject-start',snapshot,target,registry,readyFile,evidenceFile});
    result.catch(()=>{});
    await until(()=>fs.stat(readyFile).catch(()=>false),'not-armed',12000);
    assert.equal(helper.exitCode,null);
    const engine={...identity(Number(line)),epoch,role:'engine',parentPid:helper.pid};
    await fs.writeFile(registry,JSON.stringify({...snapshot,processes:[...snapshot.processes,engine]}));
    const pre=await result;
    assert.deepEqual(pre.target,target);
    assert.deepEqual(pre.survivors,[...snapshot.processes,engine]);
    assert.deepEqual(JSON.parse(await fs.readFile(evidenceFile,'utf8')),pre);
    await exited;
    assert.ok(Date.now()-pre.killStarted<15000);
  } finally {
    helper.stdin.end();await exited;
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
  }
},30000);
