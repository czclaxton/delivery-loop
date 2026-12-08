import {test} from 'vitest';
import assert from 'node:assert/strict';
import {windowLifecycle} from '../../src/main/window-lifecycle.ts';

const fakeWindow=calls=>({show:()=>calls.push('show'),showInactive:()=>calls.push('showInactive'),hide:()=>calls.push('hide'),
  isMinimized:()=>true,restore:()=>calls.push('restore'),focus:()=>calls.push('focus')});

test('normal open restores, shows and focuses (shipped behaviour unchanged)',()=>{
  const calls=[];
  windowLifecycle(fakeWindow(calls),()=>false,()=>{}).open();
  assert.deepEqual(calls,['restore','show','focus']);
});
test('quiet open (test runs only) shows without activating and never focuses',()=>{
  const calls=[];
  windowLifecycle(fakeWindow(calls),()=>false,()=>{},true).open();
  assert.deepEqual(calls,['showInactive']);
});
