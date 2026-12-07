import fs from 'node:fs/promises';
import path from 'node:path';
import {fileHash} from '../../src/main/manifest.mjs';

export const hostile='<script>alert("test")</script> <img src=http://invalid.example/pixel onerror="boom()"> [open](javascript:boom()) \u0001\u202e';
export const tail='LAST synthetic line <tail>';
export const noteName='RESUME-PROMPT.md';
export function largeNote() {
  const head=['Next action: '+hostile,'Read RESUME-HISTORY.md',...Array(100).fill('x'.repeat(1024)),''].join('\n');
  return head+'x'.repeat(113*1024-Buffer.byteLength(head+'\n'+tail))+'\n'+tail;
}
export async function writeFixture(base,relative,text) {
  const file=path.join(base,relative);
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,text);
  return file;
}

// The observer records metadata and bytes independently of the app. Never follow a junction.
export async function fingerprint(directory) {
  const result=[];
  async function walk(relative) {
    const file=path.join(directory,relative);
    const stat=await fs.lstat(file,{bigint:true});
    const item={path:relative,mtimeNs:String(stat.mtimeNs)};
    if (stat.isDirectory()) {
      result.push({...item,type:'directory'});
      for (const name of (await fs.readdir(file)).sort()) await walk(path.join(relative,name));
    } else if (stat.isSymbolicLink()) {
      result.push({...item,type:'link',target:await fs.readlink(file)});
    } else if (stat.isFile()) result.push({...item,sha256:await fileHash(file)});
    else throw Error('Unexpected fixture entry');
  }
  await walk('');
  return result;
}
