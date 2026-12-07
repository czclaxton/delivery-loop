// @ts-check
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { openNote } from './index.mjs';

/** @param {string} base @param {string} projectHash @param {Date|number} [now] */
export async function appendNoteOpen(base,projectHash,now = Date.now()) {
  if (!/^[0-9a-f]{64}$/.test(projectHash) || typeof projectHash !== 'string') throw new Error('invalid-project-hash');
  const timestamp = new Date(now).toISOString();
  const dir = path.join(base,'records','v1');
  await fs.mkdir(dir,{recursive:true});
  await fs.appendFile(path.join(dir,'note-opens.jsonl'),JSON.stringify({timestamp,projectHash})+'\n',{flush:true});
}

/** Main's explicit expansion entry point. Listing and in-memory redisplay never call it.
 * @param {string} base @param {string} noteId @param {import('./index.mjs').Options} options */
export async function openRecordedNote(base,noteId,options) {
  const result = await openNote(noteId,options);
  if (result.status === 'opened') {
    try { await appendNoteOpen(base,noteId,options.now); }
    catch { return {status:'write-error'}; }
  }
  return result;
}
