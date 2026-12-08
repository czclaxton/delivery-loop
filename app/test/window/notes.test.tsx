import {test,expect} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHmac} from 'node:crypto';
import {listNotes} from '../../src/main/notes/index.mjs';
import {openRecordedNote} from '../../src/main/notes/note-opens.mjs';
import {safeDir} from '../../src/shared/check-fixture.mjs';
import {NoteArticle,NoteRows} from '../../src/window/notes';
import {hostile,largeNote,tail,noteName,writeFixture,fingerprint} from '../fixtures/window.mjs';

const mtime=new Date(2025,4,15,12),day=86_400_000;
async function fixture(t) {
  const base=await fs.mkdtemp(path.join(safeDir(os.tmpdir()),'dl-window-'));
  t.onTestFinished(()=>fs.rm(base,{recursive:true,force:true,maxRetries:3}));
  const projects=path.join(base,'roots'),roots=Object.fromEntries(['Dev','Private','Fun','Learning'].map(g=>[g,path.join(projects,g)]));
  await Promise.all(Object.values(roots).map(dir=>fs.mkdir(dir,{recursive:true})));
  const write=(relative,text)=>writeFixture(projects,relative,text);
  const note=async(dir,text)=>{
    const file=await write(path.join(dir,noteName),text);
    await fs.utimes(file,mtime,mtime);
    return file;
  };
  const options={roots,secret:'synthetic-secret',now:mtime};
  return {base,projects,roots,write,note,options,list:(extra={})=>listNotes({...options,...extra})};
}
const listHtml=notes=>renderToStaticMarkup(<NoteRows api={{} as any} notes={notes}/>);
const article=(row,detail?)=>renderToStaticMarkup(<NoteArticle row={row} detail={detail} busy={false}
  expand={()=>{throw Error('unexpected expansion');}} collapse={()=>{}}/>);
function section(html,name) {return html.split('<h4>'+name+'</h4>')[1].split('</section>')[0];}

test('raw header/table/label/heading values, field ownership, first action, 15 lines and precise stale boundary',async t=>{
  const f=await fixture(t);
  const body=Array.from({length:16},(_,i)=>'  task '+(i+1)+'  ');
  const lines=['| **Last updated** | 2025-05-14 (review) |','| Current phase |  *Draft*  v2  |',
    '| Next actions |  Ask *verbatim*  |','## 2. **Next Steps**',...body,
    "## Still open — Connor hasn't answered",'question','## Open threads','thread','## The real blocker, unsolved','block',
    '## Project state','status',"## Connor’s decisions — do not reopen",'settled'];
  await f.note('Dev/project',lines.join('\r\n'));
  const at=async delta=>(await f.list({now:+mtime+delta})).rows[0];
  const html=article(await at(14*day));
  expect(html).toContain('>14 days</span>');
  expect(html).not.toContain('Stale');
  expect(article(await at(14*day+1))).toMatch(/>14 days<\/span><span[^>]*>Stale<\/span>/);
  expect(section(html,'Last updated')).toContain(' 2025-05-14 (review) ');
  expect(section(html,'Last updated')).toContain('differs from the local file modification date');
  expect(section(html,'Current phase')).toContain('  *Draft*  v2  ');
  expect(section(html,'Next action')).toContain('  Ask *verbatim*  ');
  expect(section(html,'Next action')).not.toContain('task');
  for (const [field,value] of [['Needs you','question'],['Open items','thread'],['Blockers','block'],['Where things stand','status']]) {
    expect(section(html,field)).toContain(value);
    expect(section(html,field)).not.toContain('settled');
  }
  lines.splice(2,1);
  await f.note('Dev/project',lines.join('\n'));
  const action=section(article(await at(0)),'Next action');
  expect(action).toContain('## 2. **Next Steps** · line 3');
  expect(action).toContain('  task 15  ');
  expect(action).not.toContain('task 16');
  for (const stated of ['2025-05-15','2025-02-30','unknown','']) {
    await f.note('Dev/project',stated && 'Last updated: '+stated);
    const last=section(article(await at(-day)),'Last updated');
    expect(last).toContain(stated || 'No explicit entry found');
    expect(last).not.toContain('differs');
  }
});

test('dated subtrees and fences miss, only Next action previews 40 source lines',async t=>{
  const f=await fixture(t);
  const lines=['~~~','Next action: fence','~~~','## 2025-06-01 history','### Next session','dated',
    '## Journal',...Array.from({length:39},(_,i)=>'Prose '+(8+i))];
  await f.note('Dev/project',lines.join('\n'));
  const html=listHtml(await f.list());
  const action=section(html,'Next action');
  expect(action).toContain('No explicit entry found');
  expect(action).toContain('<figcaption>First 40 lines of RESUME-PROMPT.md</figcaption>');
  expect(action.match(/RESUME-PROMPT\.md · line /g)).toHaveLength(40);
  expect(action).toContain('Prose 40');
  expect(html).not.toContain('Prose 41');
  for (const field of ['Needs you','Open items','Blockers','Where things stand','Last updated','Current phase']) {
    expect(section(html,field)).toBe('<p>No explicit entry found</p>');
  }
  await f.note('Dev/project',[...lines,'**Next action:**','  literal','\tsecond','','excluded'].join('\n'));
  const found=section(listHtml(await f.list()),'Next action');
  expect(found).toContain('**Next action:** · line 47');
  expect(found).toContain('  literal');
  expect(found).toContain('\tsecond');
  expect(found).not.toMatch(/No explicit|RESUME-PROMPT|excluded/);
});

test('113 KiB tail, hostile note as text, unique anchors and every link reaches its source',async t=>{
  const f=await fixture(t);
  const text=largeNote();
  expect(Buffer.byteLength(text)).toBe(113*1024);
  await f.note('Dev/hostile',text);
  await f.write('Dev/hostile/RESUME-HISTORY.md','# 2025-02-23 '+hostile);
  await f.note('Learning/second','Next action: '+hostile);
  const markup=[];
  for (const row of (await f.list()).rows) {
    const {detail}=await openRecordedNote(f.base,row.noteId,f.options);
    const html=article(row,detail);
    // Change only the payload. Untrusted strings cannot add a tag or an attribute.
    const benign=value=>JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(hostile).slice(1,-1),'safe text'));
    expect(html.match(/<[^>]+>/g)).toEqual(article(benign(row),benign(detail)).match(/<[^>]+>/g));
    expect(html).toContain('&lt;img src=http://invalid.example');
    expect(html).toContain('\\u0001\\u202e');
    expect(html).not.toMatch(/<(script|img)|<[^>]+\s(?:src|on\w+)=|href="(?!#)/i);
    for (const [i,line] of detail.lines.entries()) {
      expect(line.line).toBe(i+1);
      expect(html).toContain('id="note-'+row.noteId+'-L'+(i+1)+'"');
    }
    if (row.name==='hostile') {
      expect(detail.lines.at(-1).text).toBe(tail);
      expect(html).toContain('-L'+detail.lines.length+'">LAST synthetic line &lt;tail&gt;</span>');
    }
    markup.push(html);
  }
  const html=markup.join(''), ids=Array.from(html.matchAll(/ id="([^"]+)"/g),m=>m[1]);
  expect(new Set(ids).size).toBe(ids.length);
  for (const [,id] of html.matchAll(/href="#([^"]+)"/g)) expect(ids).toContain(id);
});

test('native junctions, hardlinks, history containment, explicit opens and a read-only project tree',async t=>{
  const f=await fixture(t),secret='PRIVATE_SYNTHETIC_ONLY_501';
  const publicFile=await f.note('Dev/one/two/three/four',['Next action: first version',
    'Read RESUME-HISTORY.md, plan.md and `sub/with spaces.txt`. Ignore ../four-sibling/sibling.md and `vault/leak.txt`.'].join('\n'));
  const folder=path.dirname(publicFile);
  const history=await f.write('Dev/one/two/three/four/RESUME-HISTORY.md',[
    '# 2020-01-01 old','# 2025-08-05 latest','# 2025-08-05 tie','# 2026-02-31 invalid','~~~','# 2099-01-01 fenced','~~~'].join('\n'));
  await f.write('Dev/one/two/three/four/plan.md','plan');
  await f.write('Dev/one/two/three/four/sub/with spaces.txt','local');
  await f.write('Dev/one/two/three/four-sibling/sibling.md','sibling');
  const privateFile=await f.note('Private/vault',secret);
  await f.write('Private/vault/leak.txt',secret);
  const vault=path.dirname(privateFile);
  await fs.symlink(vault,path.join(f.roots.Dev,'alias-to-private'),'junction');
  await fs.symlink(vault,path.join(folder,'vault'),'junction');
  await fs.symlink(f.roots.Dev,path.join(f.roots.Dev,'cycle'),'junction');
  await fs.symlink(f.roots.Dev,path.join(f.roots.Private,'outward'),'junction');
  const outside=await f.note('Dev-other/escape','OUTSIDE');
  await fs.symlink(path.dirname(outside),path.join(f.roots.Dev,'escape'),'junction');
  await fs.mkdir(path.join(f.roots.Fun,'hardlink'));
  await fs.link(privateFile,path.join(f.roots.Fun,'hardlink',noteName));
  await f.note('Dev/one/two/three/four/five','too deep');
  for (const name of ['.git','.venv','node_modules']) await f.note('Dev/'+name+'/project','ignored');
  const reads=[];
  // Give discovery only metadata operations and read-only handles. A transient
  // write followed by cleanup would evade the before/after fingerprint alone.
  const fsImpl={realpath:fs.realpath,readdir:fs.readdir,stat:fs.stat,async open(file,flags) {
    expect([publicFile,history]).toContain(file);expect(flags).toBe('r');
    reads.push(file);
    const handle=await fs.open(file,flags);
    return {stat:handle.stat.bind(handle),readFile:handle.readFile.bind(handle),close:handle.close.bind(handle)};
  },readFile(){throw Error('unchecked read');}};
  const before=await fingerprint(f.projects);
  const notes=await f.list({fsImpl});
  expect(reads.sort()).toEqual([publicFile,history].sort());
  const [row,...privateRows]=notes.rows;
  expect(privateRows).toEqual(['hardlink','vault'].map(name=>({name,group:'Private',age:0})));
  expect(row.name).toBe('four');
  expect(row.companions.map(c=>c.name).sort()).toEqual(['RESUME-HISTORY.md','plan.md',path.join('sub','with spaces.txt')].sort());
  expect(row.companions.find(c=>c.latest).latest).toEqual({line:2,text:'# 2025-08-05 latest'});
  const html=listHtml(notes);
  expect(html).not.toContain(secret);expect(html).not.toContain(f.roots.Private);
  for (const name of ['hardlink','vault']) expect(html).toContain('<article data-testid="private-note"><h3>'+name+
    '</h3><dl><dt>Group</dt><dd>Private</dd><dt>Age</dt><dd>0 days</dd></dl></article>');
  const opts={...f.options,fsImpl};
  const hash=dir=>createHmac('sha256',opts.secret).update(path.normalize(dir).toLowerCase()).digest('hex');
  expect(row.noteId).toBe(hash(await fs.realpath(folder)));
  const log=path.join(f.base,'records/v1/note-opens.jsonl');
  const entry=JSON.stringify({timestamp:mtime.toISOString(),projectHash:row.noteId})+'\n';
  await expect(fs.stat(log)).rejects.toMatchObject({code:'ENOENT'});
  for (let count=1;count<=2;count++) {
    const opened=await openRecordedNote(f.base,row.noteId,opts);
    expect(opened.status).toBe('opened');expect(article(row,opened.detail)).not.toContain(secret);
    // Refetch rows, collapse and redisplay. None invokes the explicit expansion path.
    expect(article(row)).toContain('aria-expanded="false"');
    expect(listHtml(await f.list({fsImpl}))).toBe(html);
    expect((await openRecordedNote(f.base,hash(vault),opts)).status).toBe('stale');
    expect(await fs.readFile(log,'utf8')).toBe(entry.repeat(count));
  }
  expect(await fingerprint(f.projects)).toEqual(before);
});
