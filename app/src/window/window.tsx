import {useRef,useState} from 'react';
import type {Bridge,Snapshot} from './state';
import {RecheckCard,RecentRow} from './decision-rows';
import {NoteRows} from './notes';
import {splitReply,visibleText} from './text';
import css from './window.module.css';

type Tab='Chat'|'Notes';
type Action=(request:Promise<{status:string}>)=>Promise<boolean>;
type Props={state:Snapshot,api:Bridge,connectionError?:string,initialTab?:Tab};

function NeedsYou({state,api,act}:{state:Snapshot,api:Bridge,act:Action}) {
  return <section aria-label="Needs you"><h2>Needs you</h2>{!state.pending.length && <p>Nothing waiting.</p>}
    {state.pending.map((card,i)=><article key={card.ticket} data-testid={'card-'+card.engine} data-ticket={card.ticket}>
      <h3>{card.engine} · {card.kind}</h3><p>{visibleText(card.shortId)} · {i+1} of {state.pending.length} · Waiting since {new Date(card.openedAt).toLocaleString()}</p>
      <pre data-testid="command">{visibleText(card.command,true)}</pre>
      <p>Folder <span data-testid="folder">{visibleText(card.cwd,true)}</span></p>
      {card.options.map(option=><button key={option} data-testid={option==='allow_once'?'allow-once':'deny'}
        onClick={()=>act(api.decide(card.ticket,option))}>{option==='allow_once'?'Allow once':'Deny'}</button>)}
    </article>)}
    {state.recent.filter(row=>row.result==='deny-recheck').map(row=><RecheckCard key={row.ticket} row={row}/>)}
  </section>;
}

function Engines({state,api,act}:{state:Snapshot,api:Bridge,act:Action}) {
  return <section><h2>Engines</h2>
    <p data-testid="helper-status">Helper {state.helper.status} · {state.helper.runtime ?? 'Runtime unknown'} · Node {state.helper.nodeVersion ?? 'unknown'}</p>
    <div className={css.engines}>{state.engines.map(e=><article key={e.name}><h3>{e.name==='claude'?'Claude':'Codex'}</h3>
      <p>{e.version ?? 'Version unknown'} · <span data-testid={'status-'+e.name}>{e.status}</span></p>
      {e.mode && <p>Mode {e.mode}</p>}
      <p>Reviewer {e.reviewer ?? 'unknown'} · Sandbox {e.sandbox ?? 'unknown'}</p>
      {e.name==='claude' && <p>Plugins {e.pluginCount ?? 'unknown'}</p>}
      {e.name==='codex' && <p>MCP tools {e.mcpToolCount ?? 'unknown'} · Notify {e.notify ?? 'unknown'}</p>}
      <button disabled={e.status!=='ready'} data-testid={'run-'+e.name} onClick={()=>act(api.runCheck(e.name))}>Run relay check</button>
    </article>)}</div></section>;
}

export function WindowView({state,api,initialTab='Chat',connectionError=''}:Props) {
  const [tab,setTab]=useState<Tab>(initialTab), [visited,setVisited]=useState(initialTab==='Notes');
  const [draft,setDraft]=useState(''), [error,setError]=useState(''), [notesStatus,setNotesStatus]=useState('');
  const [listed,setListed]=useState<Awaited<ReturnType<Bridge['listNotes']>>>();
  const [sending,setSending]=useState(false);
  const visit=useRef(0), sendingNow=useRef(false);
  async function select(next:Tab) {
    if (next===tab) return;
    setTab(next);
    const token=++visit.current;
    if (next==='Notes') {
      setVisited(true);setNotesStatus('Refreshing notes…');
      // Main publishes the list into state.get at the same revision as the list reply.
      try {
        const result=await api.listNotes();
        if (token===visit.current) {setListed(result);setNotesStatus('');}
      }
      catch {if (token===visit.current) setNotesStatus('Notes unavailable');}
    }
  }
  async function act(request:Promise<{status:string}>) {
    try {
      const {status}=await request;
      setError(status==='accepted'?'':status);
      return status==='accepted';
    } catch {setError('Request unavailable');return false;}
  }
  async function send() {
    if (sendingNow.current || !draft.trim()) return;
    sendingNow.current=true;setSending(true);
    try {if (await act(api.talkSend(draft))) setDraft(old=>old===draft?'':old);}
    finally {sendingNow.current=false;setSending(false);}
  }
  const unavailable=state.helper.status!=='ready';
  return <><h1>Delivery Loop</h1><nav role="tablist" aria-label="Workspace">
    {(['Chat','Notes'] as const).map(name=><button role="tab" key={name} id={'tab-'+name}
      aria-controls={'panel-'+name} aria-selected={tab===name} tabIndex={tab===name?0:-1}
      onClick={()=>select(name)} onKeyDown={event=>{
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault();
        const next=event.key==='Home'?'Chat':event.key==='End'?'Notes':name==='Chat'?'Notes':'Chat';
        document.getElementById('tab-'+next)?.focus(); void select(next);
      }}>{name}</button>)}</nav>
    <NeedsYou state={state} api={api} act={act}/>
    {(state.helper.status==='down' || state.helper.error) && <p role="alert" className={css.banner}>
      {state.helper.status==='down' && 'Helper down'} {state.helper.error}</p>}
    <div role="tabpanel" aria-labelledby="tab-Chat" id="panel-Chat" hidden={tab!=='Chat'}>{tab==='Chat' && <>
      <section><h2>Chat</h2><p className={css.banner}>Talk only: no tools run in this build</p>
        {state.talk.messages.map((m,index)=><article key={m.turnId+'-'+index}><h3>{m.role==='user'?'You':'Claude'}</h3>
          {(m.role==='user' ? [{code:false,text:m.text}] : splitReply(m.text)).map((part,i)=>part.code ?
            <pre key={i}>{visibleText(part.text)}</pre> : <p key={i} className={css.prose}>{visibleText(part.text)}</p>)}
        </article>)}
        <form onSubmit={event=>{event.preventDefault();void send();}}><label htmlFor="composer">Message Claude</label>
          <textarea id="composer" rows={3} value={draft} onChange={event=>setDraft(event.target.value)}/>
          <button type="submit" disabled={unavailable || !draft.trim() || sending || !!state.talk.activeTurnId}>Send</button>
          <button type="button" disabled={unavailable || !state.talk.messages.length} onClick={()=>act(api.talkStop())}>Stop</button>
        </form></section>
      <Engines state={state} api={api} act={act}/>
      <section><h2>Recent</h2>{state.recent.length===0 && <p>No requests yet.</p>}
        {state.recent.slice(0,10).map(row=><RecentRow key={row.ticket} row={row}/>)}</section></>}</div>
    <div role="tabpanel" aria-labelledby="tab-Notes" id="panel-Notes" hidden={tab!=='Notes'}>{visited && <>
      <h2>Notes</h2>{notesStatus && <p role="status">{notesStatus}</p>}
      <div hidden={!!notesStatus}><NoteRows notes={listed && listed.rev>state.rev ? listed : state.notes} api={api}/></div></>}</div>
    <p role="status">{state.recordStatus==='write-error'?'Records write error':error || connectionError}</p></>;
}
