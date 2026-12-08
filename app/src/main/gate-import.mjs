// @ts-check
import fs from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {safeDir} from '../shared/check-fixture.mjs';

const count=z.number().int().nonnegative();
const token=z.string().regex(/^[0-9a-f-]{36}$/);
export const postExitSchema=z.strictObject({
  run:z.uuid(),case:z.enum(['G6','G7','G8']),epoch:token,
  observer:z.array(z.strictObject({seconds:count,survivors:count,inaccessible:count})).min(1),
  witnesses:z.array(z.strictObject({ticket:token,seconds:count,lineCount:count,idMatches:z.boolean()})),
  traceMatches:count.optional(),traceUnreadable:count.optional(),traceCoveredUnreadable:count.optional()
});

// The harness only stages observations. Main owns records/v1 on verification launches.
export async function importGateExit(base,run) {
  z.uuid().parse(run);
  const parent=safeDir(path.dirname(base));
  const input=path.join(parent,'post-exit.json');
  const stat=await fs.lstat(input);
  if (!stat.isFile() || stat.nlink!==1 || stat.size>65536) throw Error('invalid-gate-stage');
  const data=postExitSchema.parse(JSON.parse(await fs.readFile(input,'utf8')));
  if (data.run!==run) throw Error('gate-run-mismatch');
  const dir=path.join(base,'records','v1','gate',run);
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'report.json'),JSON.stringify(data)+'\n',{flag:'wx',flush:true});
}
