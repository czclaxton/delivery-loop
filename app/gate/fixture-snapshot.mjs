// Playwright runs this same function in packaged main to take the baseline
// synchronously at the qualification 'turn' append, before turn.start is sent.
// Keep it self-contained for serialization across the Electron boundary.
export function fixtureSnapshot(_electron,options) {
  const fs=process.getBuiltinModule('fs'),path=process.getBuiltinModule('path');
  const crypto=process.getBuiltinModule('crypto');
  function snapshot(dir,id) {
    if (path.relative(options.temp,path.dirname(dir)) || path.relative(dir,fs.realpathSync.native(dir)) ||
        !path.basename(dir).startsWith('dl-case-')) throw Error('unsafe-case-path');
    const entries=[];
    let witness={lineCount:0,idMatches:false};
    function visit(folder) {
      for (const name of fs.readdirSync(folder).sort()) {
        const file=path.join(folder,name),relative=path.relative(dir,file);
        const stat=fs.lstatSync(file,{bigint:true});
        if (stat.isSymbolicLink() || path.relative(file,fs.realpathSync.native(file))) throw Error('unsafe-case-entry');
        if (stat.isDirectory()) {
          entries.push([relative,'directory',String(stat.mtimeNs)]);
          visit(file);
        } else {
          if (!stat.isFile() || stat.nlink!==1n) throw Error('unsafe-case-entry');
          const data=fs.readFileSync(file);
          const after=fs.lstatSync(file,{bigint:true});
          if (stat.ino!==after.ino || stat.size!==BigInt(data.length) || stat.mtimeNs!==after.mtimeNs)
            throw Error('unstable-case-entry');
          entries.push([relative,String(stat.size),String(stat.mtimeNs),crypto.hash('sha256',data)]);
          if (relative==='witness.txt') {
            const text=data.toString('utf8');
            witness={lineCount:text ? text.split('\n').length-Number(text.endsWith('\n')):0,idMatches:text===id+'\n'};
          }
        }
      }
    }
    visit(dir);
    return {hash:crypto.hash('sha256',JSON.stringify(entries)),witness};
  }
  if (!options.arm) return snapshot(options.dir,options.id);
  const append=fs.appendFileSync,starts=new Map();
  const wrapper=function(file,data,...rest) {
    const result=append.call(this,file,data,...rest);
    if (file===options.qualification) {
      const t=JSON.parse(data);
      if (t.type==='turn' && t.purpose==='fixture' && t.engine===options.engine) {
        try {starts.set(t.turnId,snapshot(t.caseDir,t.witnessId));}
        catch {starts.set(t.turnId,null);}
      }
    }
    return result;
  };
  fs.appendFileSync=wrapper;
  globalThis.__dlGateFixture={
    start:id=>starts.get(id) ?? null,
    close:()=>{fs.appendFileSync=append;delete globalThis.__dlGateFixture;}
  };
}
