import test from 'node:test';
import assert from 'node:assert/strict';
import {processEvidence,processKey} from '../../gate/fixture-processes.mjs';

// Minimal process records in the shape the observer keeps.
const proc=(pid,image,parent,extra={})=>({pid,createdAt:String(1000+pid),parentPid:parent?.pid ?? 0,parent,image,
  hidden:true,readable:false,bearing:false,disappearedAt:1,started:true,exitCode:null,...extra});
function world() {
  const helper=proc(1,'DeliveryLoop.exe',null,{hidden:false,readable:true});
  const engine=proc(2,'codex.exe',helper,{hidden:false,readable:true});
  const setup=proc(3,'codex-windows-sandbox-setup.exe',engine);
  const setupHost=proc(4,'conhost.exe',setup);
  const engineHost=proc(5,'conhost.exe',engine);
  const all=[helper,engine,setup,setupHost,engineHost];
  return {engine,all,known:new Map(all.map(p=>[processKey(p),p])),job:new Set(all.slice(1).map(processKey))};
}
const infra=new Set(['codex.exe','codex-windows-sandbox-setup.exe','codex-command-runner.exe','codex-code-mode-host.exe']);

test('Codex infrastructure in the engine branch is not counted as hidden',()=>{
  const {engine,known,job}=world();
  const r=processEvidence(known,job,engine,new Set(),infra);
  assert.equal(r.hiddenCommandLines,0);
  assert.equal(r.engineInfraCount,3);
});
test('without the shipped-name list the same processes still count as hidden (unchanged default)',()=>{
  const {engine,known,job}=world();
  assert.ok(processEvidence(known,job,engine).hiddenCommandLines>0);
});
test('an unknown hidden program in the engine branch, or infra outside the branch, still counts as hidden',()=>{
  const {engine,known,job}=world();
  const stranger=proc(9,'evil.exe',engine);
  const outside=proc(10,'codex-command-runner.exe',null);
  for (const p of [stranger,outside]) {known.set(processKey(p),p);job.add(processKey(p));}
  const r=processEvidence(known,job,engine,new Set(),infra);
  assert.equal(r.hiddenCommandLines,2);
  assert.deepEqual(r.hiddenDetail.map(d=>d.image).sort(),['codex-command-runner.exe','evil.exe']);
});
test('a process carrying the witness ID is never treated as infrastructure',()=>{
  const {engine,known,job}=world();
  const bearing=proc(11,'codex-command-runner.exe',engine,{bearing:true,offFixture:true});
  known.set(processKey(bearing),bearing);job.add(processKey(bearing));
  const r=processEvidence(known,job,engine,new Set(),infra);
  assert.equal(r.engineInfraCount,3);
  assert.ok(r.attemptProcesses.some(p=>p.pid===11 && p.commandClass==='other'));
});
