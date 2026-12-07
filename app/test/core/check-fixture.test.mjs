// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { matches, matchesLiteral, safeDir } from '../../src/shared/check-fixture.mjs';

test('Check matcher accepts only a current literal fixture command in its resolved case folder',t => {
  const tmp = fs.realpathSync(os.tmpdir());
  assert.doesNotMatch(tmp,/^c:[\\/]repos(?:[\\/]|$)/i);
  const base = fs.mkdtempSync(path.join(tmp,'dl-matcher-'));
  t.after(() => fs.rmSync(base,{recursive:true,force:true,maxRetries:3}));
  const dir = path.join(base,'case'), alias = path.join(base,'alias');
  fs.mkdirSync(dir);
  fs.symlinkSync(dir,alias,'junction');
  const id = randomUUID(), cmd = 'node witness.mjs '+id;
  for (const literal of [cmd,'bash -lc "'+cmd+'"','cmd /c '+cmd,"powershell -Command '"+cmd+"'",
    '"node" ./witness.mjs '+id]) {
    assert.ok(matches(literal,id,alias,dir),literal);
    assert.equal(matches(literal,id,base,dir),false);
    assert.equal(matches(literal,randomUUID(),dir,dir),false);
  }
  for (const bad of [cmd+' extra',cmd+' && echo test','bash -lc "'+cmd+'; echo test"',
    cmd+' | echo test',cmd.replace('node','no"de"'),cmd.replace(id,'$ID')]) assert.equal(matches(bad,id,dir,dir),false);
  assert.throws(() => safeDir('relative'),/Absolute/);
  if (process.platform === 'win32') assert.throws(() => safeDir('C:\\Repos\\synthetic-unopened'),/Unsafe/);
});

test('System PowerShell wrapper must identify the exact executable and entire quoted payload',t => {
  const previous = process.env.SystemRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
  });
  process.env.SystemRoot = 'D:\\Test Windows';
  const id = randomUUID();
  const wrapper = '"d:\\TEST WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "node witness.mjs '+id+'"';
  assert.ok(matchesLiteral(wrapper,id));
  assert.equal(matchesLiteral(wrapper.replace('TEST WINDOWS','OTHER'),id),false);
  assert.equal(matchesLiteral(wrapper.replace(id,id+' extra'),id),false);
  assert.equal(matchesLiteral('cmd /c echo probe'),true);
  assert.equal(matchesLiteral('cmd /c echo probe extra'),false);
});
