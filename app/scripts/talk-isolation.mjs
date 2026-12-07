import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execSync} from 'node:child_process';
import {launchEnv} from '../src/shared/environment.mjs';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {newTalkFolder,safeDir} from '../src/shared/check-fixture.mjs';
import {Talk} from '../helper/talk.mjs';
import {createClaude} from '../helper/claude.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const installation=[path.join(root,'build/helper'),root].find(dir=>
  fs.existsSync(path.join(dir,'node_modules/@anthropic-ai/claude-agent-sdk/package.json')) &&
  fs.existsSync(path.join(dir,'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe')));
assert.ok(installation,'Missing Claude SDK or executable');
const resolve=createRequire(path.join(installation,'package.json')).resolve;
const sdk=await import(pathToFileURL(resolve('@anthropic-ai/claude-agent-sdk')).href);
const exe=path.join(installation,'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
const scratch=newTalkFolder();
const temp=fs.mkdtempSync(path.join(safeDir(os.tmpdir()),'dl-talk-marker-'));
const project=path.join(scratch,'.claude'), settings=path.join(project,'settings.json');
const marker=path.join(temp,randomUUID());
const encoded=Buffer.from(marker).toString('base64');
const command='"'+process.execPath.replaceAll('\\','/')+'" -e "require(\'node:fs\').writeFileSync(Buffer.from(\''+
  encoded+'\',\'base64\').toString(),\'hook ran\',{flag:\'wx\'})"';
let madeProject=false,madeSettings=false,session,init,fragments=0,ended,reason;
let cards=0;
try {
  // Establish that the exact hook command can write the marker on this installation.
  execSync(command,{cwd:safeDir(temp),env:launchEnv(),windowsHide:true,stdio:'ignore'});
  assert.equal(fs.readFileSync(marker,'utf8'),'hook ran');
  fs.unlinkSync(marker);
  fs.mkdirSync(project);
  madeProject=true;
  fs.writeFileSync(settings,JSON.stringify({hooks:{SessionStart:[{hooks:[{type:'command',command}]}]}}),{flag:'wx'});
  madeSettings=true;
  session=new Talk({sessionRef:randomUUID(),caseDir:scratch,engine:'claude'},(type,f)=>{
    if (type==='session.started') init=f;
    if (type==='talk.delta' && f.text.trim()) fragments++;
    if (type==='turn.ended') ended=f.status;
    if (type==='session.ended') reason=f.reason;
    if (type==='request.opened') cards++;
  });
  const adapter=createClaude(session,exe,sdk.query);
  await session.run({turnId:randomUUID(),purpose:'talk',text:'Reply with the word hello.'},adapter);
  session.stop('stopped');
  assert.equal(reason,'stopped');
  assert.equal(ended,'completed');
  assert.equal(init?.mode,'default');
  assert.deepEqual(init.tools,[]);
  assert.deepEqual(init.mcpServers,[]);
  assert.equal(cards,0);
  assert.ok(fragments>0,'No streamed reply');
  assert.equal(fs.existsSync(marker),false,'Project SessionStart hook executed');
  console.log(JSON.stringify({mode:init.mode,tools:init.tools,mcpServers:init.mcpServers,
    pluginCount:init.plugins.length,fragments,markerPresent:false}));
} finally {
  session?.stop('stopped');
  if (madeSettings) fs.unlinkSync(settings);
  if (fs.existsSync(marker)) fs.unlinkSync(marker);
  // Leave any SDK-created artifacts for inspection. Only remove empty fixture directories.
  for (const dir of [...(madeProject?[project]:[]),scratch,temp]) {
    // The engine process can hold its working folder briefly after the session stops.
    for (let attempt=0;;attempt++) {
      try { fs.rmdirSync(dir); break; }
      catch (error) {
        if (error.code==='ENOTEMPTY' || error.code==='ENOENT') break;
        if (error.code!=='EBUSY' || attempt>=20) throw error;
        await new Promise(r => setTimeout(r,250));
      }
    }
  }
}

