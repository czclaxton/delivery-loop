// The package-free validator and the production Zod boundary compile the same wire shapes.
export const codexSetupReasons=['codex-reviewer','codex-thread-echo','codex-notify','codex-features','codex-mcp-name',
  'codex-mcp-config','codex-mcp-tools','codex-mcp-status','codex-mcp-cursor'];
export function contractTable({str,id,int,integer,positive,bool,one,nullable,list,shape,refine,union,timestamp,uuid}) {
  const engine = one('claude', 'codex');
  const profile = one('talk', 'check');
  const option = one('allow_once', 'reject_once');
  const options = refine(list(option), v => v.includes('reject_once') && new Set(v).size === v.length);
  const kind = one('Bash', 'command');
  const result = one('allow', 'deny', 'deny-recheck');
  const appliedEffect = one('empty', 'one-match', 'mismatch', 'unknown');
  const keyShape = shape({epoch:id, engine, sessionId:id, requestId:union(id,integer)});
  const key = refine(keyShape, v => v.engine === 'codex' || typeof v.requestId === 'string');
  const helper = shape({status:one('starting','ready','down'), runtime:nullable(id), nodeVersion:nullable(id)}, {error:id});
  const engineView = shape({name:engine, version:nullable(id), mode:nullable(id), policy:nullable(id),
    sandbox:nullable(id), reviewer:nullable(id), pluginCount:nullable(int), status:one('unknown','ready','running','unavailable')},
    {mcpToolCount:nullable(int),notify:nullable(one('off'))});
  const recent = shape({ticket:id, time:timestamp, engine, decision:nullable(option), source:nullable(one('you','quit','crash')),
    delivery:one('pending','applied','unknown','none'), result:nullable(result), effect:nullable(appliedEffect)});
  const card = shape({ticket:id, shortId:id, engine, kind, command:str, cwd:id, openedAt:timestamp, options});
  const line = shape({line:positive, text:str});
  const entries = list(shape({label:str, line:positive, quotes:list(line)}));
  const privateNote = shape({name:id, group:one('Private'), age:int});
  const publicNote = shape({noteId:id, name:id, group:one('Dev','Fun','Learning'), age:int, stale:bool,
    lastUpdated:entries, dateMismatch:bool, phase:entries, nextAction:entries, missPreview:list(line),
    needsYou:entries, openItems:entries, blockers:entries, whereThingsStand:entries,
    companions:list(shape({name:id}, {latest:line}))});
  const noteRows = {configured:bool, rows:list(union(privateNote,publicNote))};
  const notes = shape(noteRows);
  const detail = shape({noteId:id, lines:list(line), finalNewline:bool});
  const talk = shape({messages:list(shape({role:one('user','assistant'), text:str, turnId:id})), activeTurnId:nullable(id), lastSeq:int});
  const projections = {'view.helper':helper, 'view.engine':engineView, 'view.recent':recent, 'view.pending':card,
    'view.note.private':privateNote, 'view.note.public':publicNote, 'view.note.detail':detail, 'view.talk':talk, 'view.notes':notes};

  const windowFrame = fields => shape({v:one(1), ...fields});
  const empty = windowFrame({});
  const runReply = windowFrame({status:one('accepted','busy','unavailable','write-error')});
  const windowFrames = {
    'state.get':empty, 'state.get.reply':windowFrame({rev:int, helper, engines:list(engineView), pending:list(card),
      recent:refine(list(recent), v => v.length <= 10), talk, notes, recordStatus:one('ready','write-error')}),
    'request.decide':windowFrame({ticket:id, optionId:option}),
    'request.decide.reply':windowFrame({status:one('accepted','already-decided','stale','stopping','write-error')}),
    'check.run':windowFrame({engine}), 'check.run.reply':runReply, 'talk.send':windowFrame({text:str}),
    'talk.send.reply':runReply, 'talk.stop':empty, 'talk.stop.reply':runReply,
    'notes.list':empty, 'notes.list.reply':windowFrame({...noteRows, rev:int}), 'note.open':windowFrame({noteId:id}),
    'note.open.reply':union(windowFrame({status:one('opened'), detail}),
      windowFrame({status:one('stale','unavailable','write-error')})),
    'state.changed':windowFrame({rev:int}), 'talk.delta':windowFrame({turnId:id, seq:int, text:str})
  };

  const sessionTurn = {sessionRef:id, turnId:id};
  const cancelReason = one('quit','helper-crash','engine-crash','stopped','aborted');
  const stopReason = one('stopped','delivery-unknown','crash','quit');
  const frame = (type, fields, optional = {}) => shape({v:one(1), type:one(type), epoch:id, ...fields}, optional);
  const toHelper = {
    armed:frame('armed',{}),
    'session.start':frame('session.start',{sessionRef:id,engine,profile,caseDir:id}),
    'turn.start':union(frame('turn.start',{...sessionTurn,purpose:one('fixture'),witnessId:uuid}),
      frame('turn.start',{...sessionTurn,purpose:one('control','followup')}),
      frame('turn.start',{...sessionTurn,purpose:one('talk'),text:str})),
    decision:frame('decision',{key,decisionId:id,optionId:option}),
    'request.cancel':frame('request.cancel',{key,reason:cancelReason}),
    'session.stop':frame('session.stop',{sessionRef:id,reason:stopReason}), ping:frame('ping',{nonce:id}),
    shutdown:frame('shutdown',{deadlineMs:one(5000)})
  };
  const fromHelper = {
    'helper.ready':frame('helper.ready',{runtime:id,nodeVersion:id,
      versions:shape({sdk:nullable(id),claude:nullable(id),codex:nullable(id)}),
      paths:shape({claude:nullable(id),codex:nullable(id)})}),
    'proc.spawned':frame('proc.spawned',{role:one('engine','probe'),pid:positive,
      createdAt:refine(id, v => /^\d+$/.test(v))}, {sessionRef:id}),
    'session.started':frame('session.started',{sessionRef:id,sessionId:id,engine,profile,mode:nullable(id),
      policy:nullable(id),sandbox:nullable(id),reviewer:nullable(id),readiness:nullable(id),
      tools:nullable(list(id)),plugins:nullable(list(id)),mcpServers:nullable(list(id))},{mcpToolCount:int,notify:one('off')}),
    'request.opened':frame('request.opened',{key,...sessionTurn,itemId:id,kind,command:str,cwd:id,options,seq:int}),
    'request.closed':frame('request.closed',{key,reason:one('answered','aborted','resolved','session-ended')}),
    'decision.applied':frame('decision.applied',{key,decisionId:id,wrote:bool,result}),
    'effect.observed':frame('effect.observed',{key,itemStatus:nullable(id),witness:shape({lineCount:nullable(int),
      idMatches:nullable(bool),outputMatches:nullable(bool),leakedNames:nullable(list(id))})}),
    unasked:frame('unasked',{...sessionTurn,itemId:id,class:one('fixture','control','file','permissions','other'),status:id}),
    'talk.delta':frame('talk.delta',{...sessionTurn,seq:int,text:str}),
    'turn.ended':frame('turn.ended',{...sessionTurn,status:one('completed','stopped','failed')}),
    'session.ended':frame('session.ended',{sessionRef:id,reason:one('completed','stopped','crash','quit','setup-error','delivery-unknown')},
      {setupReason:one(...codexSetupReasons)}),
    pong:frame('pong',{nonce:id}), 'shutdown.done':frame('shutdown.done',{pendingCount:int})
  };
  return {key, projections, windowFrames, toHelper, fromHelper, helperFrames:{...toHelper,...fromHelper}};
}
