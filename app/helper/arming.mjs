// @ts-check
import {validate} from '../src/shared/contract.mjs';

// Install only the port/death handlers before assignment. Queue frames during preflight.
export function waitForAssignment(port,epoch,start,exit) {
  let runtime, closed=false;
  const lose = () => { if (!closed) { closed=true; exit(); } };
  port.on('close',lose);
  port.on('disconnect',lose);
  port.on('message',({data}) => {
    if (closed || !data || !validate(data.type,data,{epoch}).ok) return;
    if (!runtime) {
      if (data.type === 'armed') runtime = Promise.resolve().then(() => !closed && start()).catch(lose);
      return;
    }
    if (data.type !== 'armed') void runtime.then(r => !closed && r?.receive(data)).catch(lose);
  });
  return lose;
}
