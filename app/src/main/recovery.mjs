// Parent links in the retained epoch must lead back to its helper. Older
// snapshots predate the main row but still record the helper's parent.
export function sweepRetained(snapshot,inspect) {
  const rows=snapshot.processes;
  for (const row of rows) {
    // Windows can assign an old member's pid to the relaunched broker.
    if (row.role==='main' || row.pid===process.pid) continue;
    if (row.epoch!==snapshot.epoch || !['helper','engine','probe'].includes(row.role) ||
        !Number.isSafeInteger(row.pid) || row.pid<=0 ||
        !Number.isSafeInteger(row.parentPid) || !/^\d+$/.test(row.createdAt)) throw Error('invalid-retained-identity');
    let cursor=row;
    const seen=new Set();
    while (cursor.role!=='helper') {
      seen.add(cursor);
      const child=cursor;
      cursor=rows.findLast(p=>p.epoch===snapshot.epoch && p.pid===child.parentPid &&
        p.role!=='main' && BigInt(p.createdAt)<=BigInt(child.createdAt));
      if (!cursor || seen.has(cursor)) throw Error('invalid-retained-parent');
    }
    const main=rows.find(p=>p.role==='main');
    if (main && (cursor.parentPid!==main.pid || BigInt(cursor.createdAt)<BigInt(main.createdAt)))
      throw Error('invalid-retained-root');
    inspect(row.pid,handle=>{
      if (handle.createdAt===row.createdAt && handle.parentPid===row.parentPid) handle.terminate();
    });
  }
}
