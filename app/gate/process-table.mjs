// Windows x64 process identity, parent and image from one native snapshot.
import koffi from 'koffi';

const nt=koffi.load('ntdll.dll');
const table=nt.func('int NtQuerySystemInformation(uint32_t cls, void *info, uint32_t size, void *used)');
const ticksOffset=504911232000000000n;
let buffer=Buffer.alloc(1024*1024);
const used=Buffer.alloc(4);
export function unicode(buffer,at,end) {
  const start=Number(buffer.readBigUInt64LE(at+8)-koffi.address(buffer)),length=buffer.readUInt16LE(at);
  if (!length || start<0 || start+length>end) return null;
  return buffer.toString('utf16le',start,start+length);
}
export function processes() {
  if (process.arch!=='x64') throw Error('unsupported-process-table');
  let status;
  while ((status=table(5,buffer,buffer.length,used))===-1073741820)
    buffer=Buffer.alloc(Math.max(used.readUInt32LE()+65536,buffer.length*2));
  if (status!==0) throw Error('process-table-unavailable');
  const rows=[],end=used.readUInt32LE();
  // x64 SYSTEM_PROCESS_INFORMATION fixed header, followed by thread records.
  for (let at=0;at+96<=end;) {
    rows.push({pid:Number(buffer.readBigUInt64LE(at+80)),parentPid:Number(buffer.readBigUInt64LE(at+88)),
      createdAt:String(buffer.readBigUInt64LE(at+32)+ticksOffset),image:unicode(buffer,at+56,end)});
    const next=buffer.readUInt32LE(at);
    if (!next) return rows;
    at+=next;
  }
  throw Error('incomplete-process-table');
}

