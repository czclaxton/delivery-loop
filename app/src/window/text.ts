// In prose, keep source indentation and line breaks. Commands occupy one literal line.
export function visibleText(text:string, command=false) {
  const controls=command ? /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g
    : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  return text.replace(controls,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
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
