import type {Snapshot} from './state';

type Row={row:Snapshot['recent'][number]};
function DecisionText({row}:Row) {
  if (row.result==='deny-recheck') return <>Allowed by you, blocked by recheck</>;
  if (row.decision==='allow_once') return <>Allow once</>;
  if (row.decision==='reject_once') return <>Deny</>;
  return <>{row.source==='quit' || row.source==='crash' ? 'Cancelled' : 'No decision'}</>;
}
export function RecheckCard({row}:Row) {
  return <article data-testid={'blocked-'+row.ticket}>
    <h3>{row.engine} · {row.ticket.slice(0,8)}</h3><DecisionText row={row}/>
  </article>;
}
export function RecentRow({row}:Row) {
  return <article data-testid={'recent-'+row.ticket}><h3>{row.engine} · {new Date(row.time).toLocaleString()}</h3>
    <dl><dt>Decision</dt><dd><DecisionText row={row}/></dd>
      <dt>Source</dt><dd>{row.source ?? '—'}</dd>
      <dt>Delivery</dt><dd>{row.delivery==='unknown'?'Delivery unknown, check the effect':row.delivery}</dd>
      <dt>Effect</dt><dd>{row.effect ?? 'Awaiting effect'}</dd></dl></article>;
}
