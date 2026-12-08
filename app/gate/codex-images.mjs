import {processes} from './process-table.mjs';
import {identity} from '../src/shared/windows-process.mjs';

export const addonImages=['codex-computer-use.exe','node_repl.exe'];

// Follow only this launch. Keep the creation time when a sampled parent exits or a PID is reused.
export function watchCodexImages(root,onImage,read=processes) {
  let previous=new Map(),failed=false;
  function sample() {
    const rows=new Map(read().map(p=>[p.pid,p])),owned=new Map(),visiting=new Set();
    function branch(p) {
      if (!p || !p.pid || visiting.has(p.pid)) return null;
      if (owned.has(p.pid)) return owned.get(p.pid);
      let codex=false;
      if (p.pid!==root.pid || p.createdAt!==root.createdAt) {
        visiting.add(p.pid);
        const old=previous.get(p.pid);
        const live=rows.get(p.parentPid);
        const parent=live && BigInt(live.createdAt)<=BigInt(p.createdAt)?branch(live):previous.get(p.parentPid);
        visiting.delete(p.pid);
        if (old?.createdAt===p.createdAt) codex=old.codex;
        else if (parent && BigInt(parent.createdAt)<=BigInt(p.createdAt)) {
          codex=parent.codex;
          if (codex && p.image) onImage(p.image.toLowerCase());
        } else return null;
      }
      const state={createdAt:p.createdAt,codex:codex || p.image?.toLowerCase()==='codex.exe'};
      owned.set(p.pid,state);
      return state;
    }
    for (const p of rows.values()) branch(p);
    previous=owned;
  }
  sample();
  if (!previous.has(root.pid)) throw Error('image-root-unobserved');
  const timer=setInterval(()=>{try {sample();} catch {failed=true;}},75);
  return ()=>{
    clearInterval(timer);
    sample();
    if (failed) throw Error('image-observation-incomplete');
  };
}
export function watchLaunch(pid,onImage) {return watchCodexImages(identity(pid),onImage);}
