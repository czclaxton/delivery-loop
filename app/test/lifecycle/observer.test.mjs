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
import {injectKill,observeOwned,ownedSnapshot} from '../../gate/evidence.mjs';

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
