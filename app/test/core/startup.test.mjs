import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {startupFailure,windowCheck} from '../../src/main/startup.mjs';

test('only qualified launches honor the window hook',()=>{
  for (const qualified of [false,true]) for (const flag of ['0','1'])
    assert.equal(windowCheck(qualified,flag),qualified && flag==='1');
});
test('startup dialog precedes exit and excludes paths and settings content',()=>{
  for (const message of ['invalid-settings','C:/private/secret']) {
    const calls=[];
    startupFailure(Error(message),(title,text)=>calls.push([title,text]),code=>calls.push(code));
    assert.deepEqual(calls,[['Delivery Loop','Delivery Loop could not start ('+
      (message==='invalid-settings'?message:'startup-error')+').'],1]);
  }
});
test('main disables the default menu before constructing the window',()=>{
  const source=fs.readFileSync(new URL('../../src/main/index.ts',import.meta.url),'utf8');
  assert.match(source,/Menu\.setApplicationMenu\(null\)[\s\S]*new BrowserWindow/);
});
