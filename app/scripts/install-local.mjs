import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fileHash} from '../src/main/manifest.mjs';
import {readSettings,writeSettings} from '../src/main/settings.mjs';

const packageDir=fileURLToPath(new URL('../out/DeliveryLoop-win32-x64',import.meta.url));
const roots=Object.fromEntries(['Dev','Fun','Learning','Private'].map(group=>[group,path.win32.join('C:\\Repos',group)]));
const normalTerminal='AppData path redirected. Run install-local from a normal terminal.';
function direct(dir) {
  if (path.relative(dir,fs.realpathSync.native(dir))!=='') throw Error(normalTerminal);
}
function folder(dir,created) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  if (!stat) {
    folder(path.dirname(dir),created);
    fs.mkdirSync(dir);
    created.push(dir);
  }
  direct(dir);
  if (!fs.statSync(dir).isDirectory()) throw Error('Expected an installation directory.');
}
function regular(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink!==1) throw Error('Unsafe installation file.');
  direct(file);
  return true;
}
function powershell(script,variables) {
  const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  return execFileSync(exe,['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'\n"+script],
    {env:{...process.env,...variables},encoding:'utf8',windowsHide:true}).trim();
}
function running(dir) {
  return powershell("$prefix=$env:DL_INSTALL_DIR+'\\'\n"+
    "foreach ($p in [Diagnostics.Process]::GetProcessesByName('DeliveryLoop')) {\n"+
    "  try { $exe=$p.MainModule.FileName; if (!$exe) { throw 'Cannot identify running DeliveryLoop' }; "+
    "if ($exe.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { 'running'; break } } finally { $p.Dispose() }\n}",
    {DL_INSTALL_DIR:dir})==='running';
}
function makeShortcut(file,exe) {
  powershell("$link=(New-Object -ComObject WScript.Shell).CreateShortcut($env:DL_SHORTCUT)\n"+
    "$link.TargetPath=$env:DL_TARGET\n$link.Arguments=''\n$link.WorkingDirectory=[IO.Path]::GetDirectoryName($env:DL_TARGET)\n$link.Save()",
    {DL_TARGET:exe,DL_SHORTCUT:file});
}
function copyContents(from,to) {
  for (const entry of fs.readdirSync(from,{withFileTypes:true})) {
    const src=path.join(from,entry.name),dst=path.join(to,entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dst);
      direct(dst);
      copyContents(src,dst);
    } else if (entry.isFile()) fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
    else throw Error('Unexpected special file in package.');
  }
}

export async function installLocal({expected,env=process.env,source=packageDir,isRunning=running,shortcut=makeShortcut}) {
  if (!/^[a-f0-9]{64}$/i.test(expected ?? '')) throw Error('Supply --expect-sha256 followed by the gated executable hash.');
  expected=expected.toLowerCase();
  direct(source);
  const sourceExe=path.join(source,'DeliveryLoop.exe');
  if (!regular(sourceExe) || await fileHash(sourceExe)!==expected) throw Error('Gated executable hash mismatch.');
  for (const key of ['LOCALAPPDATA','APPDATA']) {
    if (!env[key] || !path.isAbsolute(env[key])) throw Error('Missing absolute '+key+' directory.');
    direct(env[key]);
  }
  const programs=path.resolve(env.LOCALAPPDATA,'Programs'),dest=path.join(programs,'DeliveryLoop');
  const exe=path.join(dest,'DeliveryLoop.exe'),base=path.resolve(env.APPDATA,'DeliveryLoop');
  const settings=path.join(base,'records/v1/settings.json');
  const link=path.resolve(env.APPDATA,'Microsoft/Windows/Start Menu/Programs/Delivery Loop.lnk');
  const stage=path.join(programs,'DeliveryLoop.installing'),backup=path.join(programs,'DeliveryLoop.previous-'+randomUUID());
  const created=[];
  let staged=false,oldMoved=false,installed=false,committed=false,newSettings=false,linkTouched=false,priorLink;
  const checkStopped=()=>{if (isRunning(dest)) throw Error('Installed DeliveryLoop.exe is running. Close it and retry.');};
  // Only these two direct siblings can contain a package owned by this transaction.
  function removeTree(dir) {
    if (![stage,backup,dest].includes(dir) || path.dirname(dir)!==programs) throw Error('Unexpected cleanup path.');
    direct(programs);
    direct(dir);
    fs.rmSync(dir,{recursive:true,maxRetries:3});
  }
  try {
    checkStopped();
    folder(programs,created);
    fs.mkdirSync(stage); // Exclusive staging directory also serializes reinstall.
    staged=true;
    direct(stage);
    const payload=path.join(stage,'package');
    fs.mkdirSync(payload);
    direct(payload);
    if (fs.lstatSync(dest,{throwIfNoEntry:false})) folder(dest,created);
    folder(path.dirname(settings),created);
    folder(path.dirname(link),created);
    const hadSettings=regular(settings);
    priorLink=regular(link)?fs.readFileSync(link):null;
    copyContents(source,payload);
    if (await fileHash(path.join(payload,'DeliveryLoop.exe'))!==expected) throw Error('Staged executable hash mismatch.');
    const config=await readSettings(base,{initializeMissingIdentity:true});
    newSettings=!hadSettings;
    checkStopped();
    if (fs.lstatSync(dest,{throwIfNoEntry:false})) {folder(dest,created);fs.renameSync(dest,backup);oldMoved=true;}
    fs.renameSync(payload,dest);installed=true;
    direct(dest);
    const sha256=await fileHash(exe);
    if (sha256!==expected) throw Error('Installed executable hash mismatch.');
    linkTouched=true;
    shortcut(link,exe);
    if (!regular(link)) throw Error('Shortcut creation failed.');
    await writeSettings(base,{...config,roots});
    committed=true;
    return {exe,sha256,shortcut:link,settings};
  } finally {
    if (!committed) {
      if (linkTouched) {
        if (priorLink) fs.writeFileSync(link,priorLink);
        else fs.rmSync(link,{force:true});
      }
      if (newSettings) fs.unlinkSync(settings);
      if (installed) removeTree(dest);
      if (oldMoved) fs.renameSync(backup,dest);
    } else if (oldMoved) removeTree(backup);
    if (staged) {
      // A redirected, freshly created staging directory is still empty.
      if (path.relative(stage,fs.realpathSync.native(stage))) fs.rmdirSync(stage);
      else removeTree(stage);
    }
    if (!committed) for (const dir of created.reverse()) fs.rmdirSync(dir);
  }
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const [flag,expected,...extra]=process.argv.slice(2);
    if (flag!=='--expect-sha256' || extra.length) throw Error('Usage: npm run install-local -- --expect-sha256 <hex>');
    const result=await installLocal({expected});
    console.log('Installed',result.exe,'\nSHA-256',result.sha256,'\nShortcut',result.shortcut,'\nSettings',result.settings);
  } catch (error) {console.error(error.message);process.exitCode=1;}
}
