export function opened(engine='codex',epoch='e') {
  return {v:1,type:'request.opened',epoch,key:{epoch,engine,sessionId:'session',requestId:engine==='codex' ? 1:'1'},
    sessionRef:'ref-'+engine,turnId:'turn',itemId:'item',kind:engine==='codex' ? 'command':'Bash',
    command:'fixture',cwd:'case',options:['allow_once','reject_once'],seq:0};
}
