import type {Snapshot} from './state';
import {engineName} from './text';
import css from './window.module.css';

type Row={row:Snapshot['recent'][number]};
const recheck='Allowed by you, blocked by recheck';
const observations:Record<string,string>={
  'one-match':'One match (one-match)',empty:'Empty (empty)',mismatch:'Mismatch (mismatch)',
  applied:'Applied (applied)',unknown:'Unknown (unknown)',none:'Not delivered (none)',pending:'Pending (pending)'
};
export function RecheckCard({row}:Row) {
  return <aside aria-label="Closed request" className={css.closed} data-testid={'blocked-'+row.ticket}>
    <p className={css.meta}><strong>Closed request</strong> · {engineName(row.engine)} · {row.ticket.slice(0,8)}</p>
    <p>{recheck}</p></aside>;
}
export function RecentRow({row,waiting}:Row & {waiting:boolean}) {
  const decision=row.decision==='allow_once'?'Allow once':row.decision==='reject_once'?'Deny':
    row.source==='quit' || row.source==='crash'?'Cancelled':waiting?'Waiting for you':'No decision';
  return <article className={css.recent} data-testid={'recent-'+row.ticket}>
    <h3 className={css.summary}><time className={css.meta} dateTime={row.time}>{new Date(row.time).toLocaleString()}</time>
      <span>· {engineName(row.engine)} ·</span><span className={css.chip} data-decision={row.result==='deny-recheck'?'blocked':row.decision}>{decision}</span></h3>
    {row.result==='deny-recheck' && <p>{recheck}</p>}
    <dl className={css.facts}>
      <div><dt>Source</dt><dd>{row.source ?? '—'}</dd></div>
      <div><dt>Delivery</dt><dd>{observations[row.delivery] ?? row.delivery}
        {row.delivery==='unknown' && ' · Delivery unknown, check the effect'}</dd></div>
      <div><dt>Effect</dt><dd>{observations[row.effect] ?? row.effect ?? 'Awaiting effect'}</dd></div>
    </dl></article>;
}
