// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Qualification-only observer for main's Node file opens. Keep a count, never paths or contents.
export function observeRepositoryOpens() {
  let count=0;
  function wrap(target,name) {
    const original=target[name];
    target[name]=function(file,...args) {
      const input=file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
      if (typeof input==='string') {
        const relative=path.win32.relative('C:\\Repos',path.resolve(input));
        if (!relative || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep))) count++;
      }
      return Reflect.apply(original,this,[file,...args]);
    };
  }
  for (const name of ['readFile','readFileSync','open','openSync','createReadStream','writeFile','writeFileSync','appendFile','appendFileSync','createWriteStream']) wrap(fs,name);
  for (const name of ['readFile','open','writeFile','appendFile']) wrap(fs.promises,name);
  return ()=>count;
}
