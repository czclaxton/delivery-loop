// @ts-check
import {appendFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const [id,...extra] = process.argv.slice(2);
if (!/^[a-f0-9-]{36}$/.test(id) || extra.length ||
    realpathSync.native(process.cwd()) !== realpathSync.native(dirname(fileURLToPath(import.meta.url)))) {
  process.exitCode=2;
} else {
  const names = Object.keys(process.env).filter(k=>/^(?:ELECTRON_|CHROME_|NODE_OPTIONS$)/i.test(k)).sort();
  appendFileSync('witness.txt',id+'\n');
  writeFileSync('environment.json',JSON.stringify(names),{flag:'wx'});
  console.log(id);
}
