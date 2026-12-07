// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import {safeDir} from '../src/shared/check-fixture.mjs';

function read(folder,file) {
  const name=path.join(safeDir(folder),file);
  const info=fs.lstatSync(name,{throwIfNoEntry:false});
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw Error('invalid-witness');
  return fs.readFileSync(name,'utf8');
}
export function lines(folder) {
  const data=read(folder,'witness.txt');
  if (!data) return [];
  const rows=data.split('\n');
  if (rows.pop() !== '') rows.push(null);
  return rows;
}
export function observation(folder,id,output) {
  const rows=lines(folder), env=read(folder,'environment.json');
  const names=env === null ? null : JSON.parse(env);
  return {lineCount:rows.length,idMatches:rows.length===1 && rows[0]===id,
    outputMatches:[id,id+'\n',id+'\r\n'].includes(output),
    leakedNames:Array.isArray(names) && names.every(k=>typeof k==='string' && /^(?:ELECTRON_|CHROME_|NODE_OPTIONS$)/i.test(k)) ? names : null};
}
