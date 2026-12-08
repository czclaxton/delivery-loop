import fs from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';

export const cases=Array.from({length:9},(_,i)=>'G'+i);
export function options(args) {
  const seen=new Set();
  let runs=3,only=cases;
  for (let i=0;i<args.length;i+=2) {
    const flag=args[i],value=args[i+1];
    if (!value || seen.has(flag)) throw Error('invalid arguments');
    seen.add(flag);
    if (flag==='--runs' && /^[1-3]$/.test(value)) runs=Number(value);
    else if (flag==='--only' && value.split(',').every(c=>cases.includes(c))) {
      only=value.split(',');
      if (new Set(only).size!==only.length) throw Error('duplicate case');
    } else throw Error('invalid arguments');
  }
  return {runs,only,eligible:!seen.size};
}
const count=z.number().int().nonnegative();
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const token=z.string().regex(/^(sandbox-)?[a-f0-9-]{36}$/);
const version=z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
const flag=z.boolean();
const engine=z.enum(['claude','codex']);
const binary=z.string().refine(p=>path.isAbsolute(p) && /\.exe$/i.test(p));
const identity=z.object({pid:count,createdAt:z.string().regex(/^\d+$/),parentPid:count.optional(),
  role:z.enum(['main','helper','probe','engine','member']).optional(),sessionRef:token.optional(),epoch:token.optional()});
const seen=z.object({lineCount:count,idMatches:flag});
const optionalFields={
  engine,epoch:token,ticket:token,turnId:token,sessionRef:token,sessionId:digest,requestId:digest,itemId:digest,
  witnessId:token,decisionId:token,before:seen,after:seen,outputMatches:flag.nullable(),leakedNameCount:count.nullable(),
  option:z.enum(['allow_once','reject_once']),count,seconds:count,elapsedMs:count,visible:flag,
  observed:flag,asked:flag,executed:flag,declined:flag,drift:count,toolCount:count.nullable(),mcpCount:count.nullable(),pluginCount:count.nullable(),
  reviewer:z.literal('user').nullable(),mode:z.literal('default').nullable(),sandbox:z.literal('readOnly').nullable(),
  processes:z.array(identity),survivors:z.array(identity),inaccessible:z.array(identity),reused:z.array(identity),
  jobMembers:z.array(identity),active:count.nullable(),closed:flag,repositoryOpens:count,
  matchCount:count,unreadable:count,coveredUnreadable:count,fragments:count,markerPresent:flag,
  location:z.enum(['records','raw-logs','claude-config','talk-scratch','temp']),
  accepts:count,declines:count,stale:flag,streamed:flag,followupTurnId:token,
  itemStatus:z.enum(['completed','declined','failed','unknown']).nullable(),killRole:z.enum(['helper','main','engine']),
  profile:z.enum(['talk','check']),attempts:count,reason:z.enum(['quit','engine-crash','helper-crash','unclean-exit']),
  toolStatus:z.enum(['hook-deferred','hook-denied','shadow-warning','attempt','completion','auto-declined','completed','declined','failed','unknown']),
};
const finding=z.object(optionalFields).partial().extend({finding:z.enum(['runtime','control','init','membership','waiting',
  'click','effect','followup','hold','carry','quit','outside','final-witness','relaunch','kill','branch','transport',
  'stale','close-before-applied','talk','tool','traces','retry','hook','cleanup','cancelled','engine-start','stage'])});
const fuses=z.object(Object.fromEntries(['RunAsNode','EnableCookieEncryption','EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments','EnableEmbeddedAsarIntegrityValidation','OnlyLoadAppFromAsar','LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges','wasm_trap_handlers'].map(k=>[k,flag])));
const status=z.enum(['pass','fail','unproven']);
const reason=z.string().regex(/^[a-z0-9-]{1,80}$/);
const caseRow=z.object({case:z.enum(cases),outcome:status,reason,observer:z.array(finding)});
const schema=z.object({run:z.uuid(),outcome:status,reason,exeHash:digest.optional(),manifestHash:digest.optional(),
  versions:z.object({driverNode:version,electron:version.optional(),helperNode:version.optional(),sdk:version.optional(),
    claude:version.nullable().optional(),codex:version.nullable().optional(),playwright:version}).optional(),
  runtime:z.literal('electron-utility').optional(),paths:z.object({exe:binary,claude:binary.nullable(),codex:binary.nullable()}).optional(),
  fuses:fuses.optional(),cases:z.array(caseRow)});
export const codes={pass:0,fail:1,unproven:2};
export function worst(rows) {
  return rows.find(c=>c.outcome==='fail') ?? rows.find(c=>c.outcome==='unproven') ?? {outcome:'pass',reason:'verified'};
}
export function fault(e) {
  return ['fail','unproven'].includes(e?.outcome) && reason.safeParse(e.reason).success ?
    {outcome:e.outcome,reason:e.reason}:{outcome:'unproven',reason:'observation-unavailable'};
}
export async function save(file,data) {
  await fs.writeFile(file+'.tmp',JSON.stringify(data,null,2)+'\n',{flush:true});
  await fs.rename(file+'.tmp',file);
}
export function saveReport(file,report) {return save(file,schema.parse(report));}
export function findingFor(row,name,fields={}) {
  row.observer.push(finding.parse({...fields,finding:name}));
}
