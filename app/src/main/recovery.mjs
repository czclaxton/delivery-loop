// Parent links in the retained epoch must lead back to its helper. Older
// snapshots predate the main row but still record the helper's parent.
export function validateRetained(snapshot) {
  if (!snapshot || typeof snapshot.epoch!=='string' || !snapshot.epoch ||
      typeof snapshot.quitting!=='boolean' || !Array.isArray(snapshot.processes)) throw Error('invalid-retained-snapshot');
  const rows=snapshot.processes;
  const mains=rows.filter(p=>p?.role==='main');
  if (mains.length>1) throw Error('invalid-retained-root');
  for (const row of rows) {
    if (row?.epoch!==snapshot.epoch || !['main','helper','engine','probe'].includes(row.role) ||
        !Number.isSafeInteger(row.pid) || row.pid<=0 ||
        !Number.isSafeInteger(row.parentPid) || row.parentPid<0 || typeof row.createdAt!=='string' || !/^\d{1,20}$/.test(row.createdAt)) throw Error('invalid-retained-identity');
  }
  for (const row of rows) {
    if (row.role==='main') continue;
    let cursor=row;
    const seen=new Set();
    while (cursor.role!=='helper') {
      seen.add(cursor);
      const child=cursor;
      cursor=rows.findLast(p=>p.epoch===snapshot.epoch && p.pid===child.parentPid &&
        p.role!=='main' && BigInt(p.createdAt)<=BigInt(child.createdAt));
      if (!cursor || seen.has(cursor)) throw Error('invalid-retained-parent');
    }
    const main=mains[0];
    if (main && (cursor.parentPid!==main.pid || BigInt(cursor.createdAt)<BigInt(main.createdAt)))
      throw Error('invalid-retained-root');
  }
}

export function sweepRetained(snapshot,inspect) {
  validateRetained(snapshot);
  let unverifiable=false;
  for (const row of snapshot.processes) {
    if (row.role==='main' || row.pid===process.pid) continue;
    try {
      const status=inspect(row.pid,handle=>{
        if (handle.createdAt===row.createdAt && handle.parentPid===row.parentPid) handle.terminate();
      });
      if (status==='unverifiable') unverifiable=true;
    } catch { unverifiable=true; }
  }
  return unverifiable;
}
