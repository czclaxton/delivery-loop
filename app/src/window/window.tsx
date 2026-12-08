import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {Bridge,Snapshot} from './state';
import {RecheckCard,RecentRow} from './decision-rows';
import {NoteRows} from './notes';
import {commandParts,engineName,helperProblem,problemText,splitReply,visibleText} from './text';
import css from './window.module.css';

type Tab='Chat'|'Notes';
type Action=(request:Promise<{status:string}>)=>Promise<string>;
type Props={state:Snapshot,api:Bridge,connectionError?:string,initialTab?:Tab};

function Literal({value}:{value:string}) {
  return <>{commandParts(value).map((part,i)=>part.label
    ? <span key={i} className={css.control} title={part.label}>{part.text}</span> : part.text)}</>;
}
function NeedsYou({state,api,act}:{state:Snapshot,api:Bridge,act:Action}) {
  return <section aria-label="Needs you" className={css.section}>
    <div className={css.summary}><h2 aria-live="polite" aria-atomic="true">Needs you · {state.pending.length}</h2>
      {!state.pending.length && <p className={css.meta}>Nothing waiting.</p>}</div>
    {state.pending.map((card,i)=><article className={css.request} key={card.ticket} data-testid={'card-'+card.engine} data-ticket={card.ticket}>
      <header className={css.requestHeader}><h3>{engineName(card.engine)} · {card.kind}</h3>
        <span className={css.meta}>{i+1} of {state.pending.length} · Waiting since <time dateTime={card.openedAt}>{new Date(card.openedAt).toLocaleString()}</time></span></header>
      <pre className={css.command} data-testid="command"><Literal value={card.command}/></pre>
      <p className={css.meta}>Folder <span data-testid="folder"><Literal value={card.cwd}/></span> · ID {visibleText(card.shortId)}</p>
      <div className={css.actions}>{card.options.map(option=>{
        const allow=option==='allow_once', label=allow?'Allow once':'Deny';
        return <button key={option} className={allow?css.primary:css.deny} data-testid={allow?'allow-once':'deny'}
          aria-label={label+' · '+engineName(card.engine)+' · '+visibleText(card.shortId)}
          onClick={()=>act(api.decide(card.ticket,option))}>{label}</button>;
      })}</div>
    </article>)}
    {state.recent.filter(row=>row.result==='deny-recheck').map(row=><RecheckCard key={row.ticket} row={row}/>)}
  </section>;
}

function Engines({state,api,act}:{state:Snapshot,api:Bridge,act:Action}) {
  return <section className={css.section}><h2>Engines</h2>
    <p data-testid="helper-status"><strong>Helper {state.helper.status}</strong>
      <span className={css.meta}> · Runtime {state.helper.runtime ?? 'unknown'} · Node {state.helper.nodeVersion ?? 'unknown'}</span></p>
    <div className={css.engines}>{state.engines.map(e=>{
      const reason=state.helper.status!=='ready'?'Waiting for the helper':e.status==='running'?'A relay check is running':
        e.status==='unavailable'?'Engine unavailable':e.status==='unknown'?'Waiting for engine status':'';
      return <article key={e.name}><div className={css.summary}><h3>{engineName(e.name)}</h3>
        <span>· {e.version ?? 'Version unknown'} ·</span>
        <span className={css.engineStatus} data-status={e.status} data-testid={'status-'+e.name}>{e.status[0].toUpperCase()+e.status.slice(1)}</span></div>
        <p className={css.meta}>Reviewer {e.reviewer ?? 'unknown'} · Sandbox {e.sandbox ?? 'unknown'} · {e.name==='claude'
          ? <>Plugins {e.pluginCount ?? 'unknown'}</> : <>MCP tools {e.mcpToolCount ?? 'unknown'} · Notify {e.notify ?? 'unknown'}</>}
          {' · Mode '+(e.mode ?? 'unknown')+' · Runtime '+(state.helper.runtime ?? 'unknown')}</p>
        <button disabled={!!reason} aria-describedby={reason?'reason-'+e.name:undefined} data-testid={'run-'+e.name}
          onClick={()=>act(api.runCheck(e.name))}>Run relay check</button>
        {reason && <p id={'reason-'+e.name} className={css.meta}>{reason}</p>}
      </article>;
    })}</div></section>;
}

function Transcript({talk}:{talk:Snapshot['talk']}) {
  const view=useRef<HTMLElement>(null), follow=useRef(true);
  useLayoutEffect(()=>{
    if (follow.current && view.current) view.current.scrollTop=view.current.scrollHeight;
  },[talk.messages]);
  return <section className={css.transcript} ref={view} aria-label="Chat transcript" tabIndex={0}
    onScroll={({currentTarget:el})=>{follow.current=el.scrollHeight-el.clientHeight-el.scrollTop<4;}}>
    <header className={css.chatHeader}><h2>Chat</h2><p>Talk only: no tools run in this build</p></header>
    {talk.messages.map((m,index)=><article className={m.role==='user'?css.userTurn:css.reply} key={m.turnId+'-'+index}>
      <h3>{m.role==='user'?'You':'Claude'}</h3>
      {(m.role==='user' ? [{code:false,text:m.text}] : splitReply(m.text)).map((part,i)=>part.code ?
        <pre key={i}>{visibleText(part.text)}</pre> : <p key={i} className={css.prose}>{visibleText(part.text)}</p>)}
    </article>)}
  </section>;
}

export function TalkControls({ready,active,live,canSend,stop}:{
  ready:boolean,active:boolean,live:boolean,canSend:boolean,stop:()=>void
}) {
  return <div className={css.actions}>
    <button type="submit" className={css.primary} disabled={!ready || active || !canSend}>Send</button>
    <button type="button" disabled={!ready || !(active || live)} onClick={stop}>
      {/* talk.stop ends the whole talk session (spec), so the label says so while a reply runs too. */}
      {active?'Stop and end chat':'End chat session'}</button>
    {active && <span role="status" className={css.meta}>Claude is replying…</span>}
  </div>;
}

export function WindowView({state,api,initialTab='Chat',connectionError=''}:Props) {
  const [tab,setTab]=useState<Tab>(initialTab), [visited,setVisited]=useState(initialTab==='Notes');
  const [draft,setDraft]=useState(''), [error,setError]=useState(''), [notesStatus,setNotesStatus]=useState('');
  const [listed,setListed]=useState<Awaited<ReturnType<Bridge['listNotes']>>>();
  const [sending,setSending]=useState(false);
  // After a renderer reload the transcript in main is the best evidence that a session may still be live;
  // if it has already ended, End chat session reports unavailable and the button disables itself.
  const [live,setLive]=useState(state.talk.messages.length>0);
  const unavailable=state.helper.status!=='ready', active=state.talk.activeTurnId;
  useEffect(()=>{
    if (unavailable) setLive(false);
    else if (active) setLive(true);
  },[active,unavailable]);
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
      setError(status==='accepted'?'':problemText(status));
      return status;
    } catch {setError('Request unavailable');return 'unavailable';}
  }
  async function send() {
    if (sendingNow.current || !draft.trim()) return;
    sendingNow.current=true;setSending(true);
    try {
      if (await act(api.talkSend(draft))==='accepted') {
        setLive(true);
        setDraft(old=>old===draft?'':old);
      }
    }
    finally {sendingNow.current=false;setSending(false);}
  }
  async function stop() {
    const status=await act(api.talkStop());
    if (status==='accepted' || status==='unavailable') setLive(false);
  }
  const problem=helperProblem(state.helper.status,state.helper.error);
  return <><header className={css.top}><h1>Delivery Loop</h1><nav role="tablist" aria-label="Workspace">
    {(['Chat','Notes'] as const).map(name=><button role="tab" key={name} id={'tab-'+name}
      aria-controls={'panel-'+name} aria-selected={tab===name} tabIndex={tab===name?0:-1}
      onClick={()=>select(name)} onKeyDown={event=>{
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault();
        const next=event.key==='Home'?'Chat':event.key==='End'?'Notes':name==='Chat'?'Notes':'Chat';
        document.getElementById('tab-'+next)?.focus(); void select(next);
      }}>{name}</button>)}</nav></header>
    <NeedsYou state={state} api={api} act={act}/>
    {problem && <p role="alert" className={css.problem}><strong>Problem:</strong> {problem}</p>}
    <div role="tabpanel" aria-labelledby="tab-Chat" id="panel-Chat" hidden={tab!=='Chat'}>{tab==='Chat' && <>
      <Transcript talk={state.talk}/>
      <form className={css.composer} onSubmit={event=>{event.preventDefault();void send();}}>
        <label htmlFor="composer">Message Claude</label>
        <textarea id="composer" rows={2} value={draft} onChange={event=>setDraft(event.target.value)}/>
        <TalkControls ready={!unavailable} active={!!active} live={live} canSend={!!draft.trim() && !sending} stop={stop}/>
      </form>
      <Engines state={state} api={api} act={act}/>
      <section className={css.section}><h2>Recent</h2>{state.recent.length===0 && <p className={css.meta}>
        {unavailable?'Recent will show again when the helper is back.':'No requests yet.'}</p>}
        {state.recent.slice(0,10).map(row=><RecentRow key={row.ticket} row={row}
          waiting={state.pending.some(card=>card.ticket===row.ticket)}/>)}</section></>}</div>
    <div role="tabpanel" aria-labelledby="tab-Notes" id="panel-Notes" hidden={tab!=='Notes'}>{visited && <>
      <h2>Notes</h2>{notesStatus && <p role="status">{notesStatus}</p>}
      <div hidden={!!notesStatus}><NoteRows notes={listed && listed.rev>state.rev ? listed : state.notes} api={api}/></div></>}</div>
    <p role="status" className={state.recordStatus==='write-error' || error || connectionError?css.problem:undefined}>
      {state.recordStatus==='write-error'?problemText('record-write-error'):error || connectionError}</p></>;
}
