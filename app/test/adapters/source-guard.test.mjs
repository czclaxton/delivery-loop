import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseAst} from 'rolldown/parseAst';

const root=fileURLToPath(new URL('../../',import.meta.url));
const forbidden=['bypassPermissions','dangerously','danger-full-access','"never"','acceptForSession','--listen',
  'dangerouslySetInnerHTML','innerHTML','outerHTML','insertAdjacentHTML','document.write'];
const name=node=>node?.name ?? node?.value;
function visit(node,fn) {
  if (!node || typeof node!=='object') return;
  if (node.type) fn(node);
  for (const child of Object.values(node)) visit(child,fn);
}
function literal(node) { return node?.type==='Literal' && node.value==='default'; }
function direct(object,key) {
  assert.equal(object?.type,'ObjectExpression','literal options required');
  const i=object.properties.findIndex(p=>name(p.key)===key);
  assert.ok(i>=0 && object.properties.slice(i+1).every(p=>
    p.type==='Property' && !p.computed && name(p.key)!==key),'explicit '+key+' required');
  return object.properties[i].value;
}
function scan(file) {
  const source=fs.readFileSync(file,'utf8');
  for (const word of forbidden) assert.ok(!source.includes(word),word+' in '+file);
  assert.doesNotMatch(source,/\bstyle\s*=/i);
  if (!/\.[cm]?[jt]sx?$/.test(file)) {
    assert.doesNotMatch(source,/['"]?permissionMode['"]?\s*[:=]\s*(?!\s*['"]default['"])/);
    return;
  }
  const ast=parseAst(source,{lang:file.endsWith('.tsx')?'tsx':file.endsWith('.ts')?'ts':file.endsWith('jsx')?'jsx':'js'},file);
  const queries=new Set(['query']);
  visit(ast,n=>{
    if (n.type==='ImportSpecifier' && name(n.imported)==='query') queries.add(name(n.local));
  });
  visit(ast,n=>{
    if (n.type==='Property' && name(n.key)==='permissionMode') assert.ok(literal(n.value),'permissionMode value');
    if (n.type==='AssignmentExpression' && name(n.left.property ?? n.left)==='permissionMode')
      assert.ok(literal(n.right),'permissionMode assignment');
    if (n.type==='VariableDeclarator' && name(n.id)==='permissionMode') assert.ok(literal(n.init),'permissionMode variable');
    if (n.type==='CallExpression' && queries.has(name(n.callee.property ?? n.callee))) {
      assert.ok(literal(direct(direct(n.arguments[0],'options'),'permissionMode')),'query permissionMode');
    }
  });
}
test('all executable app sources require explicit default query permissions and safe rendering',()=>{
  for (const dir of ['src','helper','scripts','gate']) {
    const base=path.join(root,dir);
    for (const file of fs.readdirSync(base,{recursive:true})) {
      if (file.split(path.sep).some(part=>['test','tests','node_modules'].includes(part)) || /\.test\./.test(file)) continue;
      const full=path.join(base,file);
      if (fs.statSync(full).isFile()) scan(full);
    }
  }
  scan(path.join(root,'forge.config.js'));
});
test('each injected needle and each malformed query fails on a temporary copy of real app source',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'dl-guard-'));
  const file=path.join(folder,'claude.mjs');
  t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(folder);});
  fs.copyFileSync(path.join(root,'helper/claude.mjs'),file);
  const source=fs.readFileSync(file,'utf8');
  scan(file);
  for (const addition of [...forbidden,'style=','style={{'].map(s=>'\n// '+s).concat([
    "\nquery({options:{}})", "\nquery({options:{nested:{permissionMode:'default'}}})",
    "\nquery({options:{permissionMode:'default',...extra}})", "\nsdkQuery({options:config})",
    "\nconst config={'permissionMode':'plan'}", "\noptions.permissionMode=mode",
    "\nconst config={permissionMode:choose()}", "\nquery({options:{permissionMode:'default'+'x'}})"
  ])) {
    fs.writeFileSync(file,source+addition);
    assert.throws(()=>scan(file),undefined,addition);
  }
  fs.writeFileSync(file,source.replace("permissionMode: 'default',",""));
  assert.throws(()=>scan(file),/permissionMode/);
});

