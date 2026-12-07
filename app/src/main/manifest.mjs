// @ts-check
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';

export async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}
export async function inventory(root) {
  const files = [];
  async function walk(relative) {
    const folder = path.join(root,relative);
    if (!(await fs.lstat(folder)).isDirectory()) throw Error('helper-directory');
    for (const e of await fs.readdir(folder,{withFileTypes:true})) {
      const name = path.posix.join(relative,e.name);
      if (e.isDirectory()) await walk(name);
      else if (e.isFile()) files.push({path:name,sha256:await fileHash(path.join(root,name))});
      else throw Error('helper-special-file');
    }
  }
  await walk('');
  return files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
export async function verifyManifest(root,file) {
  const expected = JSON.parse(await fs.readFile(file,'utf8'));
  const actual = await inventory(root);
  if (!actual.length || JSON.stringify(actual) !== JSON.stringify(expected)) throw Error('helper-manifest-mismatch');
}
