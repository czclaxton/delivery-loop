// @ts-check
import {toHelper} from '../src/shared/wire.mjs';

// Install only the port/death handlers before assignment. Queue frames during preflight.
export function waitForAssignment(port,epoch,start,exit) {
  let runtime, closed=false;
  const lose = (reason='parent-loss') => { if (!closed) { closed=true; exit(reason); } };
  port.on('close',lose);
  port.on('disconnect',lose);
  port.on('message',({data}) => {
    if (closed || !toHelper(data,{epoch}).ok) return;
    if (!runtime) {
      if (data.type === 'armed') runtime = Promise.resolve().then(() => !closed && start()).catch(()=>lose('setup-error'));
      return;
    }
    if (data.type !== 'armed') void runtime.then(r => !closed && r?.receive(data)).catch(lose);
  });
  return lose;
}
