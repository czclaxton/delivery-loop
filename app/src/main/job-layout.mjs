// @ts-check
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on the qualified Windows x64 ABI.
export function extendedLimits() {
  const data = Buffer.alloc(144);
  data.writeUInt32LE(0x2000,16);
  return data;
}
export function activeCount(accounting) {
  if (accounting.length !== 48) throw Error('job-accounting-size');
  return accounting.readUInt32LE(40);
}
export function decodeMembers(data) {
  const assigned = data.readUInt32LE(0), listed = data.readUInt32LE(4);
  if (assigned !== listed || 8+listed*8 > data.length) throw Error('job-list-incomplete');
  return Array.from({length:listed},(_,i) => {
    const pid = Number(data.readBigUInt64LE(8+i*8));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) throw Error('job-list-pid');
    return pid;
  });
}
