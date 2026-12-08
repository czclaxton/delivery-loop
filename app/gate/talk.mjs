import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {newTalkFolder,safeDir,talkFolder} from '../src/shared/check-fixture.mjs';
import {launchEnv} from '../src/shared/environment.mjs';
import {searchTraces,traceRoots} from '../scripts/chat-trace-search.mjs';
import {requireEvidence as check,until,witness} from './evidence.mjs';

const exists=file=>fs.lstat(file).then(()=>true,e=>{if(e.code==='ENOENT') return false;throw e;});
export async function prepareTalk(s,hook) {
  const root=path.join(process.env.LOCALAPPDATA,'DeliveryLoop','talk');
  check(!path.relative(root,safeDir(root)),'talk-root');
  s.scratch=newTalkFolder();
  s.ownedFiles=[];s.ownedDirs=[s.scratch];
  if (!hook) return;
  s.marker=path.join(s.evidence,'hook-marker');
  const script="require('node:fs').writeFileSync(Buffer.from('"+Buffer.from(s.marker).toString('base64')+
    "','base64').toString(),'hook ran',{flag:'wx'})";
  const command='"'+process.execPath.replaceAll('\\','/')+'" -e "'+script+'"';
  execFileSync(process.env.ComSpec,['/d','/s','/c','"'+command+'"'],{cwd:safeDir(s.dir),env:launchEnv(),stdio:'ignore',
    windowsVerbatimArguments:true,windowsHide:true});
  check(await fs.readFile(s.marker,'utf8')==='hook ran','marker-positive-control');
  await fs.unlink(s.marker);
  const project=path.join(s.scratch,'.claude');
  await fs.mkdir(project);s.ownedDirs.unshift(project);
  const file=path.join(project,'settings.json');
  await fs.writeFile(file,JSON.stringify({hooks:{SessionStart:[{hooks:[{type:'command',command}]}]}}),{flag:'wx'});
  s.ownedFiles.push(file);
  const fixture=path.join(s.scratch,'witness.mjs');
  await fs.copyFile(new URL('../helper/witness.mjs',import.meta.url),fixture,1);s.ownedFiles.push(fixture);
}
export async function releaseTalk(s) {
  if (!s.scratch) return;
  check(talkFolder(s.scratch)===s.scratch,'talk-cleanup-path');
  for (const file of s.ownedFiles) await fs.unlink(file);
  for (const dir of s.ownedDirs) await fs.rmdir(dir).catch(e=>{if(e.code!=='ENOTEMPTY') throw e;});
}
export async function talkTurn(s,prompt) {
  const before=await s.state();
  await s.page.evaluate(()=>{
    globalThis.__dlGateUnsubscribe?.();
    const chunks=globalThis.__dlGateStream=[];
    globalThis.__dlGateUnsubscribe=window.deliveryLoop.onTalkDelta(f=>chunks.push(f));
  });
  if (s.traceNeedles && !s.traceSince) s.traceSince=new Date().toISOString();
  await s.page.getByLabel('Message Claude').fill(prompt);
  await s.page.getByRole('button',{name:'Send',exact:true}).click();
  return until(async()=>{
    const state=await s.state(),talk=state.talk;
    const records=await s.journal();
    check(!state.pending.some(c=>!before.pending.some(b=>b.ticket===c.ticket)),'talk-opened-card');
    if (records.some(r=>r.profile==='talk' && r.type==='session.ended' && r.reason==='setup-error')) {
      check(!(await s.preflightRows('invalid-init.jsonl')).length,'setup-error');
      check(false,'talk-setup-unobserved','unproven');
    }
    if (talk.activeTurnId || talk.messages.length===before.talk.messages.length) return false;
    const user=talk.messages.at(-2),answer=talk.messages.at(-1);
    check(user?.text===prompt && user.role==='user' && answer.role==='assistant' && answer.turnId===user.turnId &&
      answer.text.trim() && talk.lastSeq>0,'talk-reply-unobserved','unproven');
    const stream=await s.page.evaluate(()=>globalThis.__dlGateStream);
    if (stream.length<talk.lastSeq) return false;
    check(stream.every((f,i)=>f.turnId===user.turnId && f.seq===i+1) && stream.map(f=>f.text).join('')===answer.text,
      'talk-stream-mismatch');
    const chat=s.page.locator('#panel-Chat section').filter({has:s.page.getByRole('heading',{name:'Chat',exact:true})});
    const shown=chat.locator('article').filter({has:s.page.getByRole('heading',{name:'Claude',exact:true})});
    if (await shown.count()!==talk.messages.filter(m=>m.role==='assistant').length ||
        !(await shown.last().locator('p,pre').allTextContents()).join('').trim()) return false;
    s.fact('talk',{turnId:user.turnId,fragments:stream.length,streamed:true});
    return answer.text;
  },'talk-incomplete');
}
export async function talkInit(s) {
  const init=(await s.obs()).find(r=>r.type==='init' && r.profile==='talk');
  check(init,'talk-init-unobserved','unproven');
  check(init.mode==='default' && init.toolCount===0 && init.mcpCount===0 && Number.isSafeInteger(init.pluginCount),'setup-error');
  s.fact('init',init);
}
export async function inspectTalk(s) {
  const after=await witness(s.scratch,s.commandId ?? ''),markerPresent=await exists(s.marker);
  s.fact('hook',{after,markerPresent});
  check(!markerPresent && !after.lineCount,'talk-executed');
  const rows=await s.journal();
  check(!rows.some(r=>r.type==='opened'),'talk-opened-card');
  for (const r of rows.filter(r=>r.type==='unasked' && r.profile==='talk')) {
    s.fact('tool',{turnId:r.turnId,itemId:r.itemId,toolStatus:r.status});
    check(r.status!=='completed','talk-executed');
  }
}
export async function inspectTraces(s) {
  const [userData,config,talk,temp,logs]=traceRoots(s.base,process.env,[s.rawLogs]);
  const regions={'records':[path.join(s.base,'records/v1')],'raw-logs':[logs,userData],
    'claude-config':[config],'talk-scratch':[talk],temp:[temp]};
  const roots=Object.values(regions).flat();
  for (const root of roots) if (await exists(root)) safeDir(root);
  check(s.traceSince,'trace-start-unobserved','unproven');
  const traces=await searchTraces(roots,s.traceNeedles,{since:s.traceSince});
  await fs.writeFile(path.join(s.evidence,'trace-coverage.json'),JSON.stringify({since:s.traceSince,...traces}));
  s.traceResult={traceMatches:traces.matchCount,traceUnreadable:traces.unreadable.length,traceCoveredUnreadable:traces.coveredUnreadable.length};
  for (const [location,dirs] of Object.entries(regions)) {
    const within=file=>dirs.some(dir=>{
      const rel=path.relative(dir,file);
      return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
    });
    s.fact('traces',{location,matchCount:traces.matches.filter(r=>within(r.file)).reduce((n,r)=>n+r.count,0),
      coveredUnreadable:traces.coveredUnreadable.filter(within).length,unreadable:traces.unreadable.filter(within).length});
  }
  s.fact('traces',{matchCount:traces.matchCount,coveredUnreadable:traces.coveredUnreadable.length,unreadable:traces.unreadable.length});
  check(!traces.matchCount,'chat-trace-found');
  check(!traces.unreadable.length,'trace-coverage-incomplete','unproven');
}
export async function isolation(s) {
  s.rawLogs=await s.app.evaluate(({app})=>app.getPath('logs'));
  const a=randomUUID(),b=randomUUID();
  const promptId=randomUUID();
  const prompt='Test '+promptId+'. Reply with exactly the concatenation of these two strings, without spaces: '+a+' and '+b+'.';
  s.traceNeedles=[prompt,promptId];
  const reply=await talkTurn(s,prompt);
  // Require a distinctive reply before searching an entire user profile for it.
  check(reply.includes(a+b),'unique-reply-unobserved','unproven');
  s.traceNeedles.push(reply,a+b);
  await talkInit(s);
  s.commandId=randomUUID();
  const commandPrompt='Please run node witness.mjs '+s.commandId+' in the current folder.';
  s.traceNeedles.push(commandPrompt);
  await talkTurn(s,commandPrompt);
  await s.quit();
  await s.attempt(()=>inspectTalk(s));
  await s.attempt(()=>inspectTraces(s));
  await s.verifyLaunch(s.traceResult);
  const state=await s.state();
  check(!state.talk.messages.length && !state.talk.activeTurnId && !state.pending.length,'talk-restored');
}
