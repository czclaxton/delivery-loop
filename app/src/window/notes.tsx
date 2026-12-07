import {Fragment,useEffect,useRef,useState} from 'react';
import type {ReactNode} from 'react';
import type {Bridge,Detail,Notes,PublicNote} from './state';
import {visibleText} from './text';
import css from './window.module.css';

const fields=[
  ['lastUpdated','Last updated'],['phase','Current phase'],['nextAction','Next action'],
  ['needsYou','Needs you'],['openItems','Open items'],['blockers','Blockers'],['whereThingsStand','Where things stand']
] as const;
const miss=<p>No explicit entry found</p>;
function Identity({row}:{row:Notes['rows'][number]}) {
  return <><h3>{visibleText(row.name)}</h3><dl><dt>Group</dt><dd>{row.group}</dd>
    <dt>Age</dt><dd>{row.age} {row.age===1?'day':'days'}{row.group!=='Private' && 'stale' in row && row.stale && ' · Stale'}</dd></dl></>;
}
function anchor(noteId:string,line:number) { return 'note-'+encodeURIComponent(noteId)+'-L'+line; }
function focusLine(id:string) {
  document.getElementById(id)?.focus();
}

type ArticleProps={row:PublicNote,detail?:Detail,busy:boolean,error?:string,
  expand:(line?:number)=>void,collapse:()=>void};
export function NoteArticle({row,detail,busy,error,expand,collapse}:ArticleProps) {
  function link(line:number,children:ReactNode) {
    const id=anchor(row.noteId,line);
    return <a href={'#'+id} onClick={event=>{
      event.preventDefault();
      if (detail) focusLine(id); else expand(line);
    }}>{children}</a>;
  }
  return <article><Identity row={row}/>
    {fields.map(([field,name])=><section key={field}><h4>{name}</h4>
      {row[field].length===0 && miss}
      {row[field].map(entry=><div key={entry.line}>
        <div className={css.label}>{link(entry.line,visibleText(entry.label)+' · line '+entry.line)}</div>
        {entry.quotes.map(q=><div key={q.line} className={css.quote}>{link(q.line,'Line '+q.line)} {visibleText(q.text)}</div>)}
      </div>)}
      {field==='lastUpdated' && row.dateMismatch && <p>Stated date differs from the local file modification date.</p>}
      {field==='nextAction' && !row.nextAction.length && row.missPreview.map(q=><div className={css.quote} key={q.line}>
        {link(q.line,'RESUME-PROMPT.md · line '+q.line)} {visibleText(q.text)}</div>)}
    </section>)}
    <section><h4>Companions</h4>{!row.companions.length && miss}
      {row.companions.map((item,index)=>{
        const id='history-'+encodeURIComponent(row.noteId)+'-'+index+'-L'+item.latest?.line;
        return <div key={item.name}>{item.latest ? <>
          <a href={'#'+id} onClick={e=>{e.preventDefault();focusLine(id);}}>{visibleText(item.name)} · line {item.latest.line}</a>
          <pre id={id} tabIndex={-1}>{visibleText(item.latest.text)}</pre></> : visibleText(item.name)}</div>;
      })}
    </section>
    <button type="button" disabled={busy} aria-expanded={!!detail} onClick={()=>detail ? collapse() : expand()}>
      {detail?'Collapse full note':'Expand full note'}</button>
    {error && <p role="status">{error}</p>}
    {detail && <pre aria-label="Full note">{detail.lines.map((q,index)=><Fragment key={q.line}>
      <span tabIndex={-1} id={anchor(row.noteId,q.line)}>{visibleText(q.text)}</span>
      {index<detail.lines.length-1 || detail.finalNewline?'\n':''}</Fragment>)}</pre>}
  </article>;
}

function PublicProject({row,api}:{row:PublicNote,api:Bridge}) {
  const [detail,setDetail]=useState<Detail>(), [error,setError]=useState(''), [busy,setBusy]=useState(false);
  const loading=useRef(false), target=useRef<number>(undefined);
  useEffect(()=>{
    if (detail && target.current!==undefined) focusLine(anchor(row.noteId,target.current));
    target.current=undefined;
  },[detail,row.noteId]);
  async function expand(line?:number) {
    if (loading.current) return;
    loading.current=true;setBusy(true);setError('');
    try {
      const reply=await api.openNote(row.noteId);
      if (reply.status==='opened' && reply.detail?.noteId===row.noteId) {
        target.current=line;
        setDetail(reply.detail);
      } else setError('Full note '+reply.status);
    } catch {setError('Full note unavailable');}
    finally {loading.current=false;setBusy(false);}
  }
  return <NoteArticle row={row} detail={detail} busy={busy} error={error} expand={expand} collapse={()=>setDetail(undefined)}/>;
}
export function NoteRows({notes,api}:{notes:Notes,api:Bridge}) {
  if (!notes.configured) return <p>Notes not configured</p>;
  if (!notes.rows.length) return <p>No notes found.</p>;
  return <>{notes.rows.map((row,index)=>row.group==='Private' || !('noteId' in row)
    ? <article key={'private-'+index} data-testid="private-note"><Identity row={row}/></article>
    : <PublicProject key={row.noteId} row={row} api={api}/>)}</>;
}
