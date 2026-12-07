import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {HelperHost} from '../main/helper-host';
import css from './window.module.css';

type Snapshot=ReturnType<HelperHost['snapshot']>;
declare global {interface Window {deliveryLoop:{
  state():Promise<Snapshot>; runCheck(engine:string):Promise<{status:string}>;
  decide(ticket:string,optionId:string):Promise<{status:string}>; onChanged(fn:()=>void):()=>void
}}}
const api=window.deliveryLoop;
const escapeText=(s:string)=>s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
function Window() {
  const [state,set]=useState<Snapshot>(), [error,setError]=useState('');
  useEffect(()=>{
    let mounted=true;
    const refresh=()=>api.state().then(s=>{if(mounted) set(old=>old && old.rev>s.rev?old:s);}).catch(()=>{if(mounted)setError('State unavailable');});
    const off=api.onChanged(refresh); void refresh();
    return ()=>{mounted=false;off();};
  },[]);
  async function action(result:Promise<{status:string}>) {
    try {const {status}=await result; setError(status==='accepted'?'':status);}
    catch {setError('Request unavailable');}
  }
  if (!state) return <p>{error || 'Starting Delivery Loop…'}</p>;
  return <><h1>Delivery Loop</h1><section><h2>Engines</h2>
    <p data-testid="helper-status">Helper {state.helper.status} · {state.helper.runtime ?? 'Starting'} · Node {state.helper.nodeVersion ?? '—'}</p>
    <div className={css.engines}>{state.engines.map(e=><article key={e.name}><h3>{e.name==='claude'?'Claude':'Codex'}</h3>
      <p>{e.version ?? 'Version unknown'} · <span data-testid={'status-'+e.name}>{e.status}</span></p>
      {e.mode && <p>{e.mode} · {e.pluginCount} plugins</p>}
      {e.reviewer && <p>{e.reviewer} reviewer · {e.sandbox}</p>}
      <button disabled={e.status!=='ready'} data-testid={'run-'+e.name} onClick={()=>action(api.runCheck(e.name))}>Run relay check</button>
    </article>)}</div></section>
    <section><h2>Needs you</h2>{!state.pending.length && <p>Nothing waiting.</p>}
    {state.pending.map((c,i)=><article key={c.ticket} data-testid={'card-'+c.engine} data-ticket={c.ticket}>
      <h3>{c.engine} · {c.kind}</h3><p>{c.shortId} · {i+1} of {state.pending.length} · Waiting since {new Date(c.openedAt).toLocaleTimeString()}</p>
      <pre data-testid="command">{escapeText(c.command)}</pre><p data-testid="folder">{escapeText(c.cwd)}</p>
      {c.options.includes('allow_once') && <button data-testid="allow-once" onClick={()=>action(api.decide(c.ticket,'allow_once'))}>Allow once</button>}
      <button data-testid="deny" onClick={()=>action(api.decide(c.ticket,'reject_once'))}>Deny</button>
    </article>)}</section><section><h2>Recent</h2>{state.recent.length===0 && <p>No requests yet.</p>}
    {state.recent.map(r=><p key={r.ticket} data-testid={'recent-'+r.ticket}>{new Date(r.time).toLocaleTimeString()} · {r.engine} · {
      r.result==='deny-recheck'?'Allowed by you, blocked by recheck':r.decision==='allow_once'?'Allow once':r.decision==='reject_once'?'Deny':'Waiting'
    } · {r.source ?? '—'} · {r.delivery} · {r.effect ?? 'Awaiting effect'}</p>)}</section>
    {!state.notes.configured && <p>Notes not configured</p>}
    <p role="status">{state.recordStatus==='write-error'?'Records write error':error}</p></>;
}
createRoot(document.getElementById('root')!).render(<Window/>);
