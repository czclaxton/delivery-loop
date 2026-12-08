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

const queryBasic=koffi.load('ntdll.dll').func('int NtQueryInformationProcess(void *process, uint32_t cls, void *info, uint32_t len, void *written)');
const terminateProcess=api('int TerminateProcess(void *handle, uint32_t code)');
const waitForExit=api('uint32_t WaitForSingleObject(void *handle, uint32_t ms)');
export function inspectRetained(pid,inspect) {
  const h=openProcess(0x100000|0x0400|1,0,pid);
  if (!h) {
    const code=lastError();
    if (code===87) return;
    return 'unverifiable';
  }
  try {
    const wait=waitForExit(h,0);
    if (wait===0) return;
    if (wait!==258) return 'unverifiable';
    const info=Buffer.alloc(48);
    if (queryBasic(h,0,info,info.length,null)!==0) throw Error('retained-parent-unavailable');
    inspect({createdAt:createdTicks(h),parentPid:Number(info.readBigUInt64LE(40)),terminate() {
      if (!terminateProcess(h,1) && waitForExit(h,0)!==0) throw Error('retained-process-termination');
      if (waitForExit(h,5000)!==0) throw Error('retained-process-survived');
    }});
  } finally {closeHandle(h);}
}
