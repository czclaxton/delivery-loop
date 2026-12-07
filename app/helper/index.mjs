// @ts-check
import {waitForAssignment} from './arming.mjs';
const [epoch,parent,qualification] = process.argv.slice(2);
const port = process.parentPort;
if (!port || !epoch || !/^\d+$/.test(parent)) throw Error('parent-required');
const lost = waitForAssignment(port,epoch,async () => {
  const {start} = await import('./runtime.mjs');
  return start(port,epoch,qualification === 'qualify',qualification === 'gate');
},reason => process.exit(reason==='setup-error' ? 2 : 1));
process.once('disconnect',lost);
// Electron's ParentPort only documents message events. Also check for parent death.
setInterval(() => { try { process.kill(Number(parent),0); } catch { lost(); } },250).unref();
