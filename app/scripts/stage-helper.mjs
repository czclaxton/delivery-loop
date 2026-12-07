import path from 'node:path';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {inventory} from '../src/main/manifest.mjs';

const root = await fs.realpath(fileURLToPath(new URL('..',import.meta.url)));
if (path.relative(root,await fs.realpath(process.cwd()))) throw Error('Run staging from the app directory');
const build = path.join(root,'build');
await fs.mkdir(build,{recursive:true});
if (path.relative(build,await fs.realpath(build))) throw Error('Unexpected build directory');
const stage = path.resolve(root,'build/helper');
if (path.dirname(stage)!==build) throw Error('Unexpected helper destination');
await fs.rm(stage,{recursive:true,force:true});
await fs.mkdir(stage,{recursive:true});
await fs.cp('helper',path.join(stage,'helper'),{recursive:true});
for (const file of ['contract.mjs','contract-table.mjs','wire.mjs','check-fixture.mjs','environment.mjs','windows-process.mjs']) {
  await fs.mkdir(path.join(stage,'src/shared'),{recursive:true});
  await fs.copyFile('src/shared/'+file,path.join(stage,'src/shared',file));
}

// Preserve npm's physical layout, including nested versions and installed optional peers.
const seen = new Set();
async function stagePackage(name,from,optional=false) {
  let cursor = from, source;
  while (cursor.startsWith(root)) {
    const candidate = path.join(cursor,'node_modules',name);
    if (await fs.stat(path.join(candidate,'package.json')).then(s=>s.isFile(),()=>false)) {
      source = candidate;
      break;
    }
    if (cursor === root) break;
    cursor = path.dirname(cursor);
  }
  if (!source && optional) return;
  if (!source) throw Error('Missing installed package '+name);
  if (seen.has(source)) return;
  seen.add(source);
  const pkg = JSON.parse(await fs.readFile(path.join(source,'package.json'),'utf8'));
  await fs.cp(source,path.join(stage,path.relative(root,source)),{
    recursive:true,filter:p => p === source || path.basename(p) !== 'node_modules'
  });
  const dependencies = {...pkg.peerDependencies,...pkg.dependencies,...pkg.optionalDependencies};
  for (const dep of Object.keys(dependencies)) {
    await stagePackage(dep,source,dep in (pkg.optionalDependencies ?? {}) || pkg.peerDependenciesMeta?.[dep]?.optional);
  }
}
for (const name of ['@anthropic-ai/claude-agent-sdk','@anthropic-ai/claude-agent-sdk-win32-x64','koffi','zod']) {
  await stagePackage(name,root);
}
const manifest = await inventory(stage);
await fs.mkdir('.vite/build',{recursive:true});
await fs.writeFile('.vite/build/helper-manifest.json',JSON.stringify(manifest)+'\n');
console.log('Staged '+manifest.length+' helper files.');

