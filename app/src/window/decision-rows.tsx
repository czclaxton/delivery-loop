import type {HelperHost} from '../main/helper-host';
type Snapshot=ReturnType<HelperHost['snapshot']>;
type Row={row:Snapshot['recent'][number]};
function DecisionText({row}:{row:Snapshot['recent'][number]}) {
  return <>{row.result==='deny-recheck'?'Allowed by you, blocked by recheck':
    row.decision==='allow_once'?'Allow once':row.decision==='reject_once'?'Deny':'Waiting'}</>;
}
export function RecheckCard({row:r}:Row) {
  return <article data-testid={'blocked-'+r.ticket}>
      <h3>{r.engine} · {r.ticket.slice(0,8)}</h3><DecisionText row={r}/>
    </article>;
}
export function RecentRow({row:r}:Row) {
  return <p data-testid={'recent-'+r.ticket}>{new Date(r.time).toLocaleTimeString()} · {r.engine} · <DecisionText row={r}/> · {r.source ?? '—'} · {r.delivery} · {r.effect ?? 'Awaiting effect'}</p>;
}
