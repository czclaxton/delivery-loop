import {api,checked,closeHandle,createdTicks,withProcess} from '../shared/windows-process.mjs';
import {activeCount,decodeMembers,extendedLimits} from './job-layout.mjs';

const create = api('void *CreateJobObjectW(void *security, void *name)');
const set = api('int SetInformationJobObject(void *job, int cls, void *data, uint32_t size)');
const queryJob = api('int QueryInformationJobObject(void *job, int cls, void *data, uint32_t size, void *written)');
const assign = api('int AssignProcessToJobObject(void *job, void *process)');
const contains = api('int IsProcessInJob(void *process, void *job, void *result)');
const terminate = api('int TerminateJobObject(void *job, uint32_t code)');

export class Job {
  private handle: any;
  constructor() {
    if (process.arch !== 'x64' || process.platform !== 'win32') throw Error('job-platform');
    this.handle = checked(create(null,null),'CreateJobObjectW');
    try {
      const limits = extendedLimits();
      checked(set(this.handle,9,limits,limits.length),'SetInformationJobObject');
    } catch (e) { this.close(); throw e; }
  }
  private member(handle) {
    const result = Buffer.alloc(4);
    checked(contains(handle,this.handle,result),'IsProcessInJob');
    return result.readUInt32LE() !== 0;
  }
  assign(pid:number) {
    return withProcess(pid,0x1101,handle => {
      checked(assign(this.handle,handle),'AssignProcessToJobObject');
      if (!this.member(handle)) throw Error('job-assignment-unverified');
      return {pid,createdAt:createdTicks(handle)};
    });
  }
  active() {
    const data = Buffer.alloc(48);
    checked(queryJob(this.handle,1,data,data.length,null),'QueryInformationJobObject(accounting)');
    return activeCount(data);
  }
  members() {
    for (let capacity=64; capacity<=65536; capacity*=2) {
      const data = Buffer.alloc(8+capacity*8);
      if (!queryJob(this.handle,3,data,data.length,null)) {
        if (data.readUInt32LE(0) >= capacity) continue;
        throw Error('job-list-query');
      }
      return decodeMembers(data).flatMap(pid => {
        try {
          return withProcess(pid,0x1000,h => this.member(h) ? [{pid,createdAt:createdTicks(h)}] : []);
        } catch (error) {
          if (error instanceof Error && error.message==='OpenProcess failed (87)') return [];
          throw Error('job-member-identity-unavailable');
        }
      });
    }
    throw Error('job-list-size');
  }
  terminate() { checked(terminate(this.handle,1),'TerminateJobObject'); }
  close() { checked(closeHandle(this.handle),'CloseHandle(job)'); this.handle=null; }
}
