import {expect,test} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import {WindowView} from '../../src/window/window';
import {splitReply} from '../../src/window/text';
import {subscribe} from '../../src/window/state';
import wire from '../fixtures/wire/state.get.reply-valid.json';
import {hostile} from '../fixtures/window.mjs';

const sample=wire.payload, api={} as any;
function page(tab,change={}) {
  return renderToStaticMarkup(<WindowView state={{...sample,...change} as any} api={api} initialTab={tab}/>);
}
for (const tab of ['Chat','Notes']) {
  test(tab+' shows empty, one and three pending requests and the closed recheck card',()=>{
    for (const n of [0,1,3]) {
      const pending=Array.from({length:n},(_,i)=>({...sample.pending[0],ticket:'opaque-'+i,shortId:'id-'+i,
        command:'node\tjob\nend\u202e',cwd:'synthetic folder',options:i===2?['reject_once']:['allow_once','reject_once']}));
      const html=page(tab,{pending,helper:{status:'down',runtime:null,nodeVersion:null}});
      expect(html.includes('Nothing waiting.')).toBe(n===0);
      expect(html.match(/data-ticket="/g) ?? []).toHaveLength(n);
      for (let i=0;i<n;i++) {
        expect(html).toContain('data-ticket="opaque-'+i+'"');
        expect(html).toContain('id-'+i+' · '+(i+1)+' of '+n+' · Waiting since');
        expect(html).toContain('node\\u0009job\\u000aend\\u202e');
        expect(html).toContain('synthetic folder');
      }
      expect(html.match(/>Allow once<\/button>/g) ?? []).toHaveLength(Math.min(n,2));
      expect(html.match(/>Deny<\/button>/g) ?? []).toHaveLength(n);
      expect(html).toContain('Helper down');
      expect(html.match(/Allowed by you, blocked by recheck/g)).toHaveLength(tab==='Chat'?2:1);
    }
  });
}
test('Chat opens first, reports separate recent facts and observed engine values',()=>{
  const row=sample.recent[0];
  const html=page(undefined,{engines:['claude','codex'].map(name=>({...sample.engines[0],name,
    version:name+'-version',reviewer:'user',sandbox:'readOnly',pluginCount:0,status:'ready'})),
    helper:{status:'ready',runtime:'utility',nodeVersion:'node-version'},recent:Array.from({length:11},(_,i)=>({...row,ticket:'recent-'+i}))});
  expect(html).toContain('id="tab-Chat" aria-controls="panel-Chat" aria-selected="true"');
  for (const text of ['Talk only: no tools run in this build','Message Claude','Send','Stop','utility','node-version',
    'claude-version','codex-version','Reviewer user','Sandbox readOnly','Plugins 0','Source</dt><dd>you',
    'Delivery</dt><dd>applied','Effect</dt><dd>empty']) expect(html).toContain(text);
  expect(html.match(/>Run relay check</g)).toHaveLength(2);
  expect(html).toContain('<button type="button">Stop</button>');
  expect(html.match(/data-testid="recent-recent-/g)).toHaveLength(10);
  expect(page('Notes',{notes:{configured:false,rows:[]}})).toContain('Notes not configured');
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

test('helper errors appear on both tabs and disappear after recovery',()=>{
  for (const tab of ['Chat','Notes']) {
    expect(page(tab,{helper:{...sample.helper,error:'setup-error'}})).toContain('setup-error');
    expect(page(tab,{helper:sample.helper})).not.toContain('setup-error');
  }
});
