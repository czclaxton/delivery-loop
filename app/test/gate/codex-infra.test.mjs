import test from 'node:test';
import assert from 'node:assert/strict';
import {processEvidence,processKey} from '../../gate/fixture-processes.mjs';

// Minimal process records in the shape the observer keeps.
const dir='c:\\users\\x\\appdata\\local\\openai\\codex\\bin\\abc';
const proc=(pid,image,parent,extra={})=>({pid,createdAt:String(1000+pid),parentPid:parent?.pid ?? 0,parent,image,
  hidden:true,readable:false,bearing:false,disappearedAt:1,started:true,exitCode:null,loadedPath:null,...extra});
const shipped=(pid,image,parent,extra={})=>proc(pid,image,parent,{loadedPath:dir+'\\'+image,...extra});
const infra={dir,names:new Set(['codex-windows-sandbox-setup.exe','codex-code-mode-host.exe'])};
function world() {
  const helper=proc(1,'DeliveryLoop.exe',null,{hidden:false,readable:true});
  const engine=proc(2,'codex.exe',helper,{hidden:false,readable:true});
  const setup=shipped(3,'codex-windows-sandbox-setup.exe',engine);
  const setup2=shipped(6,'codex-windows-sandbox-setup.exe',setup);
  const setupHost=proc(4,'conhost.exe',setup2,{consoleImage:'system'});
  const engineHost=proc(5,'conhost.exe',engine,{consoleImage:'system'});
  const mode=proc(7,'codex-code-mode-host.exe',engine); // path unreadable: allowed by name, recorded unverified
  const all=[helper,engine,setup,setup2,setupHost,engineHost,mode];
  return {engine,known:new Map(all.map(p=>[processKey(p),p])),job:new Set(all.slice(1).map(processKey))};
}
const add=(w,...ps)=>{for (const p of ps) {w.known.set(processKey(p),p);w.job.add(processKey(p));}};

test('Codex sandbox setup and code-mode host in the engine branch are recorded as infrastructure, not hidden',()=>{
  const w=world();
  const r=processEvidence(w.known,w.job,w.engine,new Set(),infra);
  assert.equal(r.hiddenCommandLines,0);
  assert.equal(r.engineInfraCount,5);
  assert.deepEqual(r.engineInfra.filter(x=>!x.pathVerified).map(x=>x.image),['codex-code-mode-host.exe']);
});
test('without the infrastructure list the same processes count as hidden (unchanged default)',()=>{
  const w=world();
  assert.ok(processEvidence(w.known,w.job,w.engine).hiddenCommandLines>0);
});
test('a hidden command runner is never exempt',()=>{
  const w=world();add(w,shipped(9,'codex-command-runner.exe',w.engine));
  const r=processEvidence(w.known,w.job,w.engine,new Set(),infra);
  assert.deepEqual(r.hiddenDetail.map(d=>d.image),['codex-command-runner.exe']);
});
test('a shipped name under a readable non-infrastructure process is hidden',()=>{
  const w=world();
  const shell=proc(10,'powershell.exe',w.engine,{hidden:false,readable:true});
  add(w,shell,shipped(11,'codex-windows-sandbox-setup.exe',shell));
  const r=processEvidence(w.known,w.job,w.engine,new Set(),infra);
  assert.ok(r.hiddenDetail.some(d=>d.pid===11));
});
test('a shipped name whose image path is elsewhere is hidden',()=>{
  const w=world();add(w,proc(12,'codex-windows-sandbox-setup.exe',w.engine,{loadedPath:'c:\\temp\\codex-windows-sandbox-setup.exe'}));
  assert.ok(processEvidence(w.known,w.job,w.engine,new Set(),infra).hiddenDetail.some(d=>d.pid===12));
});
test('a console host that is not the system file, or that has a child, is hidden',()=>{
  const w=world();
  const odd=proc(13,'conhost.exe',w.engine,{consoleImage:'other'});
  const parentHost=proc(14,'conhost.exe',w.engine,{consoleImage:'system'});
  add(w,odd,parentHost,proc(15,'evil.exe',parentHost));
  const ids=processEvidence(w.known,w.job,w.engine,new Set(),infra).hiddenDetail.map(d=>d.pid).sort((a,b)=>a-b);
  assert.deepEqual(ids,[13,14,15]);
});
test('a process carrying the witness ID is never infrastructure',()=>{
  const w=world();add(w,shipped(16,'codex-windows-sandbox-setup.exe',w.engine,{bearing:true,offFixture:true,hidden:false,readable:true}));
  const r=processEvidence(w.known,w.job,w.engine,new Set(),infra);
  assert.ok(r.attemptProcesses.some(p=>p.pid===16 && p.commandClass==='other'));
  assert.ok(!r.engineInfra.some(x=>x.pid===16));
});
