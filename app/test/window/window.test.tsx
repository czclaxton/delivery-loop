import {expect,test} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import {TalkControls,WindowView} from '../../src/window/window';
import {NoteArticle} from '../../src/window/notes';
import {splitReply} from '../../src/window/text';
import {subscribe} from '../../src/window/state';
import wire from '../fixtures/wire/state.get.reply-valid.json';
import {hostile} from '../fixtures/window.mjs';

const sample=wire.payload, api={} as any;
function page(tab,change={}) {
  return renderToStaticMarkup(<WindowView state={{...sample,...change} as any} api={api} initialTab={tab}/>);
}
const ready={status:'ready',runtime:'utility',nodeVersion:'node-version'};
for (const tab of ['Chat','Notes']) {
  test(tab+' preserves the ordered ticket, literal evidence and available choices for each request',()=>{
    for (const n of [0,1,3]) {
      const pending=Array.from({length:n},(_,i)=>({...sample.pending[0],ticket:'opaque-'+i,shortId:'id-'+i,
        engine:i===1?'claude':'codex',kind:i===1?'Bash':'command',cwd:'synthetic folder',
        options:i===2?['reject_once']:['allow_once','reject_once']}));
      const html=page(tab,{pending});
      expect(html).toContain('aria-live="polite" aria-atomic="true">Needs you · '+n+'</h2>');
      expect(html.includes('Nothing waiting.')).toBe(n===0);
      expect(html.match(/data-ticket="/g) ?? []).toHaveLength(n);
      for (const [i,card] of pending.entries()) {
        const body=html.split('data-ticket="'+card.ticket+'">')[1].split('</article>')[0];
        const engine=card.engine==='claude'?'Claude':'Codex';
        expect(html).toContain('data-testid="card-'+card.engine+'" data-ticket="'+card.ticket+'"');
        expect(body).toContain(engine+' · '+card.kind);
        expect(body).toContain((i+1)+' of '+n+' · Waiting since ');
        expect(body).toContain('<time dateTime="'+card.openedAt+'">');
        expect(body).toContain('data-testid="command">fixture</pre>');
        expect(body).toContain('data-testid="folder">synthetic folder</span>');
        expect(body).toContain('data-testid="deny" aria-label="Deny · '+engine+' · '+card.shortId+'"');
        expect(body.includes('data-testid="allow-once" aria-label="Allow once · '+engine+' · '+card.shortId+'"')).toBe(i!==2);
      }
      const notice=html.match(/<aside[^>]*>.*?<\/aside>/s)?.[0];
      expect(notice).toContain('aria-label="Closed request"');
      expect(notice).toContain('data-testid="blocked-ticket-1"');
      expect(notice).toContain('Closed request</strong> · Codex · ticket-1');
      expect(notice).not.toContain('<button');
      expect(html.match(/Allowed by you, blocked by recheck/g)).toHaveLength(tab==='Chat'?2:1);
    }
  });
}
test('a Windows path and literal backslash-n stay literal while each actual control has its own marker',()=>{
  const literal=String.raw`C:\WINDOWS\System32\cmd.exe \n`;
  const command=literal+'\n\t\x1b\u202e';
  const html=page('Chat',{pending:[{...sample.pending[0],command}]});
  const inside=html.split('data-testid="command">')[1].split('</pre>')[0];
  expect(inside.startsWith(literal+'<span')).toBe(true);
  expect(inside.match(/<span/g)).toHaveLength(4);
  for (const [code,escape] of [['000A','\\n'],['0009','\\t'],['001B','\\x1b'],['202E','\\u202e']]) {
    expect(inside).toContain('title="Control character U+'+code+'">'+escape+'</span>');
  }
});
test('Chat and Notes preserve exact harness names, engine observations and the ten-row limit',()=>{
  const html=page(undefined,{engines:['claude','codex'].map(name=>({...sample.engines[0],name,
    version:name+'-version',reviewer:'user',sandbox:'readOnly',pluginCount:0,status:'ready'})),
    helper:ready,recent:Array.from({length:11},(_,i)=>({...sample.recent[0],ticket:'recent-'+i}))});
  expect(html).toContain('id="tab-Chat" aria-controls="panel-Chat" aria-selected="true"');
  for (const text of ['Talk only: no tools run in this build','for="composer">Message Claude</label>','>Send</button>',
    '>Chat</h2>','>Claude</h3>','>Chat</button>','>Notes</button>','data-testid="helper-status"','Helper ready',
    'Runtime utility','Node node-version','claude-version','codex-version','Reviewer user','Sandbox readOnly',
    'Mode unknown','MCP tools unknown','Notify unknown','Plugins 0','data-testid="run-codex"','data-testid="run-claude"']) expect(html).toContain(text);
  expect(html.match(/>Run relay check</g)).toHaveLength(2);
  expect(html.match(/data-testid="recent-recent-/g)).toHaveLength(10);
  const empty=page('Notes',{notes:{configured:false,rows:[]}});
  expect(empty).toContain('<p>Notes not configured</p>');
  expect(empty).toContain('This desk shows read-only project notes from folders set in the app&#x27;s settings.');
  const notes=page('Notes');
  expect(notes).toContain('>Expand full note</button>');
  expect(notes).toContain('data-testid="private-note"');
  expect(notes).toContain('>Next action: · line 1</a>');
});
test('Recent keeps time, engine, decision, source, delivery and effect independent',()=>{
  const render=(decision,source,delivery,effect,waiting=false)=>{
    const row={...sample.recent[0],result:null,decision,source,delivery,effect};
    return page('Chat',{pending:waiting?sample.pending:[],recent:[row]}).split('data-testid="recent-ticket-1">')[1].split('</article>')[0];
  };
  for (const [decision,label] of [['allow_once','Allow once'],['reject_once','Deny']]) {
    for (const [effect,phrase] of [['one-match','One match (one-match)'],['empty','Empty (empty)'],
      ['mismatch','Mismatch (mismatch)'],['unknown','Unknown (unknown)']]) {
      const html=render(decision,'you','applied',effect);
      for (const text of [sample.recent[0].time,'· Codex ·','>'+label+'</span>','Source</dt><dd>you',
        'Delivery</dt><dd>Applied (applied)','Effect</dt><dd>'+phrase]) expect(html).toContain(text);
    }
  }
  expect(render(null,null,'none',null,true)).toContain('Waiting for you');
  expect(render(null,'quit','none',null)).toContain('Cancelled');
  expect(render(null,null,'none',null)).toContain('No decision');
  expect(render(null,null,'none',null)).toContain('Not delivered (none)');
  expect(render('allow_once','you','unknown','one-match')).toContain('Unknown (unknown) · Delivery unknown, check the effect');
});
test('note quotes precede their citations and preview/full-note controls retain every source line',()=>{
  const lines=Array.from({length:45},(_,i)=>({line:i+1,text:'Note line '+(i+1)}));
  const row={...sample.notes.rows[1],stale:true,nextAction:[{label:'Next action',line:7,quotes:[lines[7]]}]};
  const detail={noteId:row.noteId,lines,finalNewline:true};
  const render=row=>renderToStaticMarkup(<NoteArticle row={row} detail={detail} busy={false} expand={()=>{}} collapse={()=>{}}/>);
  const html=render(row);
  expect(html.indexOf('>Note line 8</p>')).toBeLessThan(html.indexOf('>Next action · line 7</a>'));
  expect(html).toContain('href="#note-public-1-L7">Next action · line 7</a>');
  expect(html).toContain('>Collapse full note</button>');
  expect(html).toContain('aria-label="Full note"');
  for (const line of lines) expect(html).toContain('id="note-public-1-L'+line.line+'">'+line.text+'</span>');
  const miss=render({...row,nextAction:[],missPreview:lines.slice(0,40),companions:[]});
  expect(miss).toContain('First 40 lines of RESUME-PROMPT.md');
  expect(miss.match(/No explicit entry found/g)).toHaveLength(8);
  expect(miss.match(/>RESUME-PROMPT\.md · line \d+<\/a>/g)).toHaveLength(40);
});
test('Stop names the current action and is disabled without an observed session or ready helper',()=>{
  const render=(status,activeTurnId,messages)=>page('Chat',{helper:{...ready,status},talk:{messages,activeTurnId,lastSeq:0}});
  expect(render('ready',null,[])).toContain('<button type="button" disabled="">End chat session</button>');
  expect(render('ready','turn',[])).toContain('<button type="button">Stop and end chat</button>');
  expect(render('ready','turn',[])).toContain('Claude is replying…');
  const idle=renderToStaticMarkup(<TalkControls ready active={false} live canSend={false} stop={()=>{}}/>);
  expect(idle).toContain('<button type="button">End chat session</button>');
  expect(idle).not.toContain('Claude is replying…');
  expect(render('down',null,sample.talk.messages)).toContain('<button type="button" disabled="">End chat session</button>');
});
test('helper problems explain the code on both tabs, distinguish restart, and preserve history',()=>{
  for (const tab of ['Chat','Notes']) {
    for (const [status,code,sentence] of [
      ['ready','setup-error','The engine session could not start (setup-error).'],
      ['down','helper-exited','The helper stopped (helper-exited). Chat and relay checks are paused until it restarts.'],
      ['starting','helper-exited','The helper stopped (helper-exited). The helper is restarting. Chat and relay checks are paused.']
    ]) {
      const html=page(tab,{helper:{...ready,status,error:code},recent:[]});
      expect(html).toContain('role="alert"');
      expect(html).toContain('<strong>Problem:</strong> '+sentence);
      if (tab==='Chat' && status!=='ready') {
        expect(html).toContain('Recent will show again when the helper is back.');
        expect(html).not.toContain('No requests yet.');
        expect(html).toContain('Waiting for the helper');
      }
    }
    expect(page(tab,{helper:ready})).not.toContain('role="alert"');
  }
  expect(page('Chat',{helper:ready,recent:[]})).toContain('No requests yet.');
  expect(page('Chat')).not.toContain('Recent will show again when the helper is back.');
});
test('hostile user, reply and fenced code add no elements or attributes',()=>{
  function chat(text) {
    return page('Chat',{talk:{activeTurnId:'t',lastSeq:2,messages:[{role:'user',turnId:'t',text},
      {role:'assistant',turnId:'t',text:'Text '+text+'\n```html\n'+text+'\n```\nDone'}]}});
  }
  const html=chat(hostile);
  expect(html.match(/<[^>]+>/g)).toEqual(chat('plain').match(/<[^>]+>/g));
  expect(html).toContain('<pre>&lt;script&gt;');
  expect(html.match(/&lt;img src=http:\/\/invalid.example/g)).toHaveLength(3);
  expect(html).toContain('javascript:boom()');
  expect(html).toContain('\\u0001\\u202e');
  expect(splitReply('~~~js\na\n~~\nb')).toEqual([{code:true,text:'a\n~~\nb'}]);
});
test('subscribe before snapshot, recover gaps and restart, ignore duplicates and stale snapshots',async()=>{
  const events=[],requests=[],published=[];
  let changed,delta;
  const bridge={onChanged(fn){changed=fn;events.push('changed');return ()=>events.push('off changed');},
    onTalkDelta(fn){delta=fn;events.push('delta');return ()=>events.push('off delta');},
    state(){events.push('get');return new Promise(resolve=>requests.push(resolve));}};
  const connect=()=>subscribe(bridge as any,s=>published.push(s),()=>{throw Error('fetch failed');});
  const snapshot=(rev,lastSeq,text)=>({...sample,rev,talk:{messages:[{role:'assistant',turnId:'t',text}],activeTurnId:'t',lastSeq}});
  const answer=async(state)=>{requests.shift()(state);await Promise.resolve();};
  const off=connect();
  expect(events).toEqual(['changed','delta','get']);
  changed(4);delta({turnId:'t',seq:1,text:'A'});await answer(snapshot(2,0,''));
  expect(published).toHaveLength(0);
  await answer(snapshot(4,1,'A'));
  changed(2);changed(4);
  expect(requests).toHaveLength(0);
  const event=(seq,text)=>delta({turnId:'t',seq,text});
  event(2,'B');event(2,'B');
  expect(published.at(-1).talk.messages[0].text).toBe('AB');
  changed(5);event(3,'C');await answer(snapshot(5,2,'AB'));
  expect(published.at(-1).talk.messages[0].text).toBe('ABC');
  event(5,'E');await answer(snapshot(7,5,'ABCDE'));
  expect(published.at(-1).talk.messages[0].text).toBe('ABCDE');
  changed(9);off();
  expect(events.slice(-2)).toEqual(['off changed','off delta']);
  await answer(snapshot(9,6,'old window'));
  const stop=connect();await answer(snapshot(10,6,'ABCDEF'));
  expect(published.at(-1).talk.messages[0].text).toBe('ABCDEF');
  expect(published.at(-1).pending[0].ticket).toBe(sample.pending[0].ticket);
  changed(11);
  const ended=snapshot(11,6,'ABCDEF');
  ended.talk.activeTurnId=null;
  await answer(ended);
  event(6,'F');
  expect(requests).toHaveLength(0);
  stop();
});

