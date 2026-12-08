import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {installLocal} from '../../scripts/install-local.mjs';
import {readSettings} from '../../src/main/settings.mjs';

async function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dl-install-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env={LOCALAPPDATA:path.join(root,'Local'),APPDATA:path.join(root,'Roaming')};
  const source=path.join(root,'gated');
  for (const dir of [...Object.values(env),source]) fs.mkdirSync(dir);
  const bytes='synthetic executable';
  fs.writeFileSync(path.join(source,'DeliveryLoop.exe'),bytes);
  const expected=createHash('sha256').update(bytes).digest('hex');
  const options={env,source,expected,isRunning:()=>false,shortcut:(file,exe)=>fs.writeFileSync(file,exe)};
  return {root,options,base:path.join(env.APPDATA,'DeliveryLoop')};
}
test('installer refuses source hash mismatch and running installed executable',async t=>{
  const {options}=await setup(t);
  await assert.rejects(installLocal({...options,expected:'0'.repeat(64)}),/hash/i);
  await assert.rejects(installLocal({...options,isRunning:()=>true}),/running/i);
  assert.deepEqual(fs.readdirSync(options.env.LOCALAPPDATA),[]);
});
test('reinstall preserves installation identity and sets exactly four roots without accessing them',async t=>{
  const {options,base}=await setup(t);
  const roots=Object.fromEntries(['Dev','Fun','Learning','Private'].map(g=>[g,'C:\\Repos\\'+g]));
  const accesses=[];
  function guard(file) {
    if (typeof file!=='string') return;
    const inTree=(root)=>{
      const rel=path.relative(root,file);
      return !rel || (!path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep));
    };
    if (!inTree(path.dirname(base)) && !inTree(options.env.LOCALAPPDATA) && !inTree(options.source) &&
        Object.values(roots).some(inTree)) {
      accesses.push(file);throw Error('root access');
    }
  }
  const native=fs.realpathSync.native;
  t.mock.method(fs.realpathSync,'native',function(file,...args){guard(file);return native(file,...args);});
  for (const io of [fs,fs.promises]) for (const k of Object.keys(io)) {
    if (!/^(?:open|readFile|readdir|opendir|access|exists|lstat|stat|realpath|createReadStream)(Sync)?$/.test(k)) continue;
    const fn=io[k];
    t.mock.method(io,k,function(file,...args){guard(file);return fn.call(io,file,...args);});
  }
  const result=await installLocal(options),first=await readSettings(base);
  assert.deepEqual(first.roots,roots);assert.equal(first.v,1);assert.ok(first.secret);
  assert.equal(fs.readFileSync(result.shortcut,'utf8'),result.exe);
  assert.equal(createHash('sha256').update(fs.readFileSync(result.exe)).digest('hex'),options.expected);
  await installLocal(options);
  assert.deepEqual(await readSettings(base),first);assert.deepEqual(accesses,[]);
});
test('redirected settings ancestor aborts before replacement and preserves the junction target',async t=>{
  const {root,options,base}=await setup(t),external=path.join(root,'other');
  fs.mkdirSync(external);fs.writeFileSync(path.join(external,'keep'),'sentinel');
  fs.symlinkSync(external,base,'junction');
  await assert.rejects(installLocal(options),/normal terminal/i);
  assert.deepEqual(fs.readdirSync(external),['keep']);
  assert.deepEqual(fs.readdirSync(options.env.LOCALAPPDATA),[]);
  assert.ok(fs.lstatSync(base).isSymbolicLink());
});

test('post-rename hash failure restores the old package, settings, and shortcut',async t=>{
  const {options}=await setup(t),first=await installLocal(options);
  const before=fs.readFileSync(first.settings);
  const old=path.join(path.dirname(first.exe),'old-package');
  fs.writeFileSync(old,'keep');
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if (path.basename(from)==='package') fs.appendFileSync(first.exe,'corrupt in transit');
  });
  await assert.rejects(installLocal(options),/installed executable hash/i);
  assert.deepEqual(fs.readFileSync(first.settings),before);
  assert.equal(fs.readFileSync(first.shortcut,'utf8'),first.exe);
  assert.equal(fs.readFileSync(old,'utf8'),'keep');
  assert.equal(createHash('sha256').update(fs.readFileSync(first.exe)).digest('hex'),options.expected);
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(first.exe))),['DeliveryLoop']);
});
test('Windows shortcut targets the installed synthetic executable through paths containing shell punctuation',async t=>{
  const {options}=await setup(t);
  for (const key of ['APPDATA','LOCALAPPDATA']) {
    options.env[key]=path.join(options.env[key],"space & $(literal) '");
    fs.mkdirSync(options.env[key]);
  }
  const {exe,shortcut}=await installLocal({...options,shortcut:undefined});
  const result=execFileSync(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',"(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK).TargetPath"],
    {env:{...process.env,TEST_LINK:shortcut},encoding:'utf8',windowsHide:true});
  assert.equal(path.relative(exe,result.trim()),'');
});

test('installer fills individually absent identity fields and ordinary startup still rejects them',async t=>{
  const {base,options}=await setup(t);
  const dir=path.join(base,'records/v1'),file=path.join(dir,'settings.json');
  fs.mkdirSync(dir,{recursive:true});
  for (const partial of [{secret:'existing-secret'},{v:1}]) {
    await fs.promises.writeFile(file,JSON.stringify(partial));
    await assert.rejects(readSettings(base),/invalid-settings/);
    await installLocal(options);
    const installed=await readSettings(base);
    assert.equal(installed.v,1);
    if (partial.secret) assert.equal(installed.secret,partial.secret);
    else assert.match(installed.secret,/^[a-f0-9]{64}$/);
  }
});
