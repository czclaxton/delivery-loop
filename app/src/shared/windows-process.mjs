// @ts-check
import koffi from 'koffi';
const kernel = koffi.load('kernel32.dll');
export const api = (signature) => kernel.func(signature);
export const closeHandle = api('int CloseHandle(void *handle)');
export const openProcess = api('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)');
const getTimes = api('int GetProcessTimes(void *process, void *created, void *exit, void *kernel, void *user)');
const lastError = api('uint32_t GetLastError()');
export function checked(value,operation) {
  if (!value) throw Error(operation+' failed ('+lastError()+')');
  return value;
}
export function withProcess(pid,rights,fn) {
  const h = checked(openProcess(rights,0,pid),'OpenProcess');
  try { return fn(h); } finally { closeHandle(h); }
}
export function createdTicks(handle) {
  const created = Buffer.alloc(8);
  checked(getTimes(handle,created,Buffer.alloc(8),Buffer.alloc(8),Buffer.alloc(8)),'GetProcessTimes');
  // FILETIME starts in 1601. The observer uses .NET UTC ticks since year 1.
  return (created.readBigUInt64LE() + 504911232000000000n).toString();
}
export const identity = pid => ({pid,createdAt:withProcess(pid,0x1000,createdTicks)});
