// In prose, keep source indentation and line breaks.
export function visibleText(text:string) {
  const controls=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  return text.replace(controls,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}

export function commandParts(text:string) {
  const control=/([\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069])/;
  const short:Record<string,string>={'\n':'\\n','\r':'\\r','\t':'\\t'};
  return text.split(control).map((part,index)=>{
    if (index%2===0) return {text:part};
    const code=part.charCodeAt(0), hex=code.toString(16);
    return {text:short[part] ?? (code<256?'\\x'+hex.padStart(2,'0'):'\\u'+hex),
      label:'Control character U+'+hex.toUpperCase().padStart(4,'0')};
  });
}

export function engineName(engine:string) { return engine==='claude'?'Claude':'Codex'; }

const problems:Record<string,string>={
  'helper-exited':'The helper stopped',
  'helper-error':'The helper encountered an error',
  'helper-launch':'The helper could not start',
  'helper-manifest-mismatch':'The helper files failed verification',
  'helper-preflight':'The helper failed its startup checks',
  'preflight':'The engine configuration failed its startup checks',
  'session-init':'The engine reported unexpected session settings',
  'setup-error':'The engine session could not start',
  'crash':'The engine session stopped unexpectedly',
  'record-write-error':'The app could not save its records',
  'job-termination-error':'The app could not stop its background processes',
  'job-close-error':'The app could not finish closing its background processes',
  'helper-shutdown-error':'The helper encountered an error during shutdown',
  'write-error':'The app could not save the request',
  busy:'The session is busy',
  unavailable:'The request is unavailable',
  stale:'The request is no longer available',
  'already-decided':'This request already has a decision',
  stopping:'The app is shutting down'
};
export function problemText(code:string) {
  return Object.hasOwn(problems,code)?problems[code]+' ('+code+').':code;
}
export function helperProblem(status:string,code?:string) {
  if (!code && status!=='down') return '';
  const message=code ? problemText(code) : 'The helper is down.';
  if (status==='starting') return message+' The helper is restarting. Chat and relay checks are paused.';
  if (status==='down') return message+' Chat and relay checks are paused until it restarts.';
  return message;
}

export function splitReply(text:string) {
  const parts:{code:boolean,text:string}[]=[];
  let fence='', buffer='';
  function flush() { if (buffer) parts.push({code:!!fence,text:buffer}); buffer=''; }
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker=/^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
    if (marker && (!fence || (marker[1][0]===fence[0] && marker[1].length>=fence.length && !marker[2].trim()))) {
      flush();
      fence=fence ? '' : marker[1];
    } else buffer+=line;
  }
  flush();
  return parts;
}
