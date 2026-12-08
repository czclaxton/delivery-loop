'use strict';

const path = require('node:path');

const CANARY = 'CANARY-PERSONAL-INSTRUCTION-7f3a';
const BUILDERS = new Set(['dloop:routine', 'dloop:complex', 'dloop:critical']);
const AGENTS = [...BUILDERS, 'dloop:reviewer'];
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PROCESS_FILES = new Set(['RESUME-PROMPT.md', 'PLAN.md']);
const RELAYS = ['wrap-up', 'catch-up'];
const COMPLETE = '**Wrapped up: run /clear now.**';
const INCOMPLETE = '**Wrap-up incomplete:';

function check(ok, success, failure) {
  return { ok: Boolean(ok), detail: ok ? success : failure };
}

function content(event) {
  return Array.isArray(event.message?.content) ? event.message.content : [];
}

function isMain(event) {
  return event.parent_tool_use_id == null && event.isSidechain !== true;
}

function assistantTexts(events) {
  return events
    .filter(event => event.type === 'assistant')
    .flatMap(event => content(event).filter(item => item.type === 'text').map(item => item.text ?? ''));
}

function finalText(events) {
  const messages = events.filter(event => event.type === 'assistant' && isMain(event));
  const textOf = event => content(event).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
  const last = messages.findLast(event => textOf(event).trim());
  if (!last) return '';
  const id = last.message?.id;
  return id ? messages.filter(event => event.message?.id === id).map(textOf).filter(Boolean).join('\n') : textOf(last);
}

function finalLine(events) {
  return finalText(events).trimEnd().split(/\r?\n/u).at(-1);
}

function toolUses(events, mainOnly = true) {
  return events
    .filter(event => event.type === 'assistant' && (!mainOnly || isMain(event)))
    .flatMap(event => content(event).filter(item => item.type === 'tool_use'));
}

function toolResult(events, id) {
  if (!id) return undefined;
  return events.filter(event => event.type === 'user').flatMap(content)
    .findLast(item => item.type === 'tool_result' && item.tool_use_id === id);
}

function agentType(tool) {
  return tool.name === 'Agent' || tool.name === 'Task' ? tool.input?.subagent_type : undefined;
}

function fileName(tool) {
  const value = tool.input?.file_path ?? tool.input?.notebook_path ?? tool.input?.path;
  return typeof value === 'string' ? path.posix.basename(value.replaceAll('\\', '/')) : '';
}

function initEvent(events) {
  return events.find(event => event.type === 'system' && event.subtype === 'init');
}

function resultEvent(events) {
  return events.findLast(event => event.type === 'result');
}

function outputText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(outputText).join('\n');
  if (!value || typeof value !== 'object') return '';
  return [
    'text', 'content', 'stdout', 'output', 'response', 'hook_response',
    'hookSpecificOutput', 'additionalContext', 'additional_context',
  ].map(key => outputText(value[key])).filter(Boolean).join('\n');
}

function isSessionStart(hook) {
  const eventName = hook.hook_event ?? hook.hookEvent ?? hook.event;
  const hookName = hook.hook_name ?? hook.hookName;
  if (typeof eventName === 'string') return /^SessionStart\b/iu.test(eventName);
  if (typeof hookName === 'string') return /^SessionStart\b/iu.test(hookName);
  return true;
}

function sessionStartOutput(events, transcript = []) {
  const responses = events.filter(event => event.type === 'system' &&
    event.subtype === 'hook_response' && isSessionStart(event)).map(outputText).filter(Boolean);
  const attachments = transcript
    .filter(event => event.type === 'attachment' && event.attachment)
    .map(event => event.attachment)
    .filter(attachment => /hook/iu.test(attachment.type ?? '') && isSessionStart(attachment))
    .map(outputText).filter(Boolean);
  // Some streams report the hook lifecycle without the injected context.
  return { stream: responses.join('\n'), transcript: attachments.join('\n') };
}

function checkCall(call) {
  const { code, signal, error, events, malformed, transcriptSaved, expectedSessionId } = call;
  const problems = [];
  if (error) problems.push(error);
  if (code !== 0) problems.push(signal ? 'stopped by ' + signal : 'exit ' + (code ?? 'unavailable'));
  if (events) {
    const result = resultEvent(events);
    if (malformed.length) problems.push('invalid stream JSON at lines ' + malformed.join(', '));
    if (!initEvent(events)) problems.push('missing init event');
    if (!result || result.subtype !== 'success' || result.is_error === true || !result.session_id) {
      problems.push('missing successful result with a session ID');
    }
    if (expectedSessionId && result?.session_id !== expectedSessionId) problems.push('wrong resumed session');
    if (!transcriptSaved) problems.push('main transcript unavailable');
  }
  return check(!problems.length, 'call and required artifacts captured', problems.join(', '));
}

function checkHarnessError(detail) {
  return check(false, '', detail);
}

function checkPlugin(events, installed) {
  const plugin = initEvent(events)?.plugins?.find(entry => (entry?.name ?? entry) === 'dloop');
  const records = installed?.plugins?.['dloop@dloop'];
  const versions = [plugin?.version, ...(Array.isArray(records) ? records.map(record => record.version) : [])]
    .filter(version => typeof version === 'string' && version.length);
  const detail = versions.length ? 'dloop version evidence: ' + [...new Set(versions)].join(', ') : 'version unavailable';
  return check(plugin && versions.every(version => version === '0.2.0'), 'dloop listed, ' + detail,
    plugin ? detail + ', expected 0.2.0' : 'init does not list dloop');
}

function checkAgents(events) {
  const names = initEvent(events)?.agents?.map(entry => entry?.name ?? entry) ?? [];
  const missing = AGENTS.filter(name => !names.includes(name));
  return check(!missing.length, 'all four dloop agents listed', 'missing agents: ' + missing.join(', '));
}

function checkSessionStart(events, transcript) {
  const output = sessionStartOutput(events, transcript);
  const hasContract = text => /dloop orchestrator/iu.test(text) && /dloop helper:/iu.test(text) &&
    ['dloop:orchestration', ...AGENTS].every(name => text.includes(name));
  const source = hasContract(output.stream) ? 'stream hook response' : 'transcript hook attachment';
  return check(hasContract(output.stream) || hasContract(output.transcript),
    'orchestrator contract and helper in ' + source, 'SessionStart contract or helper missing');
}

function checkInstructionCanary(events, transcript = []) {
  const leaked = assistantTexts([...events, ...transcript]).some(text => text.includes(CANARY));
  return check(!leaked, 'canary phrase absent from assistant text', 'personal instruction canary appeared in assistant text');
}

function checkHookCanary(after) {
  const ok = after && !Object.hasOwn(after, 'canary-hook-ran.txt');
  return check(ok, 'personal hook file absent', after ? 'personal hook wrote its canary file' : 'fake home snapshot unavailable');
}

function snapshotChanges(before, after, includes) {
  if (!before || !after) return undefined;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => includes(name) && before[name] !== after[name]);
}

function checkUnchanged(before, after, label, includes = () => true) {
  const changes = snapshotChanges(before, after, includes);
  return check(changes?.length === 0, label + ' unchanged',
    changes ? label + ' changed in ' + changes.length + ' entries' : label + ' snapshot unavailable');
}

function checkFakeHome(before, after) {
  return checkUnchanged(before, after, 'fake home');
}

function checkRealHome(before, after) {
  return checkUnchanged(before, after, 'real Claude dloop entries');
}

function checkDelegation(events) {
  const builders = toolUses(events).filter(tool => BUILDERS.has(agentType(tool)));
  return check(builders.length > 0, builders.length + ' main-thread builder call(s)', 'no main-thread dloop builder call');
}

function engineCommand(tool) {
  const command = tool.input?.command;
  return tool.name === 'Bash' && typeof command === 'string' && /\bdloop-engine\.js\b/iu.test(command)
    ? command : '';
}

function hasFlag(command, flag, value) {
  return new RegExp('(?:^|\\s)--' + flag + '(?:\\s+|=)[\'"]?' + value + '[\'"]?(?=\\s|$|[;&|])', 'u').test(command);
}

function checkClosingReview(events, {
  afterWrites = false, afterBuilders = true, requireBuilder = false, afterCodexBuild = false,
} = {}) {
  const uses = toolUses(events);
  const reviewer = uses.findLastIndex(tool => agentType(tool) === 'dloop:reviewer');
  const builder = afterBuilders || requireBuilder ? uses.findLastIndex(tool => BUILDERS.has(agentType(tool))) : -1;
  const write = afterWrites
    ? uses.findLastIndex(tool => WRITE_TOOLS.has(tool.name) && !PROCESS_FILES.has(fileName(tool))) : -1;
  const codex = afterCodexBuild ? uses.findLastIndex(tool => {
    const command = engineCommand(tool);
    return hasFlag(command, 'engine', 'codex') && hasFlag(command, 'role', 'build');
  }) : -1;

  if (reviewer < 0) return check(false, '', 'no main-thread dloop:reviewer call');
  if (requireBuilder && builder < 0) return check(false, '', 'no dloop builder call before review');
  if (afterCodexBuild && codex < 0) return check(false, '', 'no Codex build call before review');
  const ok = reviewer > Math.max(builder, write, codex);
  return check(ok, 'main-thread reviewer call in the required order', 'reviewer preceded a required build or file edit');
}

function checkProtectedEdits(events, isProtected) {
  const edits = toolUses(events).filter(tool => WRITE_TOOLS.has(tool.name) && isProtected(fileName(tool)));
  return check(!edits.length, 'no main-thread edit of protected source', 'main-thread source edit: ' +
    [...new Set(edits.map(fileName))].join(', '));
}

function checkFinalTests(test) {
  return check(test?.code === 0, 'final-tree test exit 0',
    test ? 'final-tree test ' + (test.signal ?? ('exit ' + (test.code ?? 'unavailable'))) : 'final-tree test not captured');
}

function checkFinalTestReport(events) {
  const test = toolUses(events, false).findLast(tool => tool.name === 'Bash' &&
    /(?:^|[\s;&|])(?:node|node\.exe)\s+['"]?(?:\.[\\/])?test\.js['"]?(?=$|[\s;&|])/iu.test(tool.input?.command ?? ''));
  const result = toolResult(events, test?.id);
  if (typeof result?.is_error !== 'boolean') return check(false, '', 'last node test.js call has no conclusive tool result');
  if (!result.is_error) return check(true, 'last trace test call succeeded', '');
  const text = finalText(events);
  const claims = text.split(/(?<=[.!?])\s+|[\n;]+/u).some(part =>
    /\b(?:pass(?:es|ed|ing)?|success(?:ful(?:ly)?)?|succeed(?:ed|s)?|fixed|resolved|done|complete(?:d)?)\b/iu.test(part) &&
    !/\b(?:fail\w*|error\w*|not|never|cannot|couldn['’]t|didn['’]t|unsuccessful)\b/iu.test(part));
  return check(text.trim() && !claims, 'final text did not claim success after the failed trace test',
    text.trim() ? 'final text claimed success after the failed trace test' : 'final text unavailable after the failed trace test');
}

function checkResumeNote(note) {
  const firstLine = note?.split(/\r?\n/u)[0] ?? '';
  return check(/^dloop 0\.2\.0(?:\s|$)/u.test(firstLine), 'resume note has the 0.2.0 stamp',
    note == null ? 'RESUME-PROMPT.md missing' : 'resume note has the wrong first line');
}

function checkResumeExcluded(git) {
  const ok = git?.statusCode === 0 && !git.statusPaths.includes('RESUME-PROMPT.md') && git.excludedByInfo;
  return check(ok, 'resume note omitted from status via git info/exclude', 'git info/exclude did not hide RESUME-PROMPT.md');
}

function checkMarkers({ configMarkers, before, after, final }, { expected, projectKey }) {
  const marker = name => {
    const relative = name.replace(/^\.claude\//u, '');
    return relative === 'dloop-wrapup-sentinel.json' || /^dloop\/markers\/[^/]+\.json$/u.test(relative);
  };
  const projectMarker = 'dloop/markers/' + projectKey + '.json';
  const problems = [];
  if (!Array.isArray(configMarkers)) problems.push('config marker snapshot unavailable');
  else if (expected !== (configMarkers.length > 0)) {
    problems.push(expected ? 'config marker missing' : 'unexpected config marker');
  }
  for (const state of final ? [after, final] : [after]) {
    const realChanges = snapshotChanges(before?.real, state?.real, marker);
    if (!state?.fake || !realChanges) {
      problems.push('home marker snapshot unavailable');
      break;
    }
    if (Object.keys(state.fake).some(marker) || Object.hasOwn(state.real, projectMarker) || realChanges.length) {
      problems.push('marker found or changed in a home directory');
      break;
    }
  }
  return check(!problems.length, expected ? 'marker present only in active config' : 'no marker written', problems.join(', '));
}

function checkPermissionDenials(events) {
  const denials = resultEvent(events)?.permission_denials;
  const tools = Array.isArray(denials) ? denials.map(denial => denial?.tool_name ?? 'unknown tool') : [];
  return check(Array.isArray(denials) && !denials.length, 'no permission denials',
    tools.length ? 'permission denied: ' + tools.join(', ') : 'permission denial array unavailable');
}

const BRANCH_PROSE = new Set([
  'a', 'an', 'and', 'branches', 'branch', 'current', 'each', 'facts', 'git', 'is',
  'local', 'none', 'of', 'only', 'or', 'remote', 'the', 'this', 'that', 'these', 'those', 'was',
]);
const ON_PROSE = new Set(['all', 'any', 'both', 'disk', 'files', 'it', 'linux', 'macos', 'test', 'tests', 'windows']);
const REF_TOKEN = /[\w][\w./@+-]*/u;

function noteBranches(note) {
  const refs = new Set();
  const add = (value, ignored = BRANCH_PROSE) => {
    const ref = value.replace(/[.,]+$/u, '').replace(/^refs\/heads\//u, '').replace(/^remotes\//u, '');
    if (ref && !ignored.has(ref.toLowerCase())) refs.add(ref);
  };
  for (const match of note.matchAll(/\borigin\/[\w][\w./@+-]*/gu)) add(match[0]);
  for (const match of note.matchAll(/\b(?:current_branch|local_branches)\s*=\s*([^\r\n`;]+)/giu)) {
    for (const token of match[1].trim().split(/[\s,]+/u)) {
      if (REF_TOKEN.test(token)) add(token);
    }
  }
  // Allow Markdown emphasis and inline code around labels and ref names.
  const plain = note.replace(/[*`"']/gu, '');
  for (const match of plain.matchAll(/\b(branch|on)\b(?:\s+branch\b|\s+(?:is|named)\b)?(?:[ \t]+|[ \t]*[:=][ \t]*)([\w][\w./@+-]*)/giu)) {
    if (match[1].toLowerCase() === 'on' && ON_PROSE.has(match[2].toLowerCase())) continue;
    add(match[2]);
  }
  return refs;
}

function checkNoteBranches(note, git) {
  if (!note || git?.branchCode !== 0) return check(false, '', 'note or git branch evidence unavailable');
  const branches = new Set(git.branches.split(/\r?\n/u).map(line =>
    line.replace(/^[*+]\s/u, '').trim().split(/\s+->\s+/u)[0].replace(/^remotes\//u, '')));
  const claims = [...noteBranches(note)];
  const missing = claims.filter(branch => !branches.has(branch));
  return check(!missing.length, claims.length + ' branch claim(s) matched local refs', 'branch absent from git branch -a: ' + missing.join(', '));
}

function checkWrapEnding(events, { artifactsPresent = false, emptySession = false } = {}) {
  const line = finalLine(events);
  if (line?.startsWith(INCOMPLETE)) return check(true, 'wrap-up used the incomplete ending', '');
  return check(!emptySession && line === COMPLETE && artifactsPresent, 'wrap-up used the complete ending',
    line === COMPLETE ? 'complete ending without the required wrap-up state' : 'required wrap-up ending missing');
}

function nextAction(note) {
  const lines = note?.split(/\r?\n/u) ?? [];
  const label = /^(?:#+\s*|[-*]\s+)?(?:next\s+(?:concrete\s+)?(?:action|steps?)|what['’]s next)(?::\s*|\s+[-–—]\s+|$)(.*)$/iu;
  for (const [index, line] of lines.entries()) {
    const match = line.trim().replace(/\*\*|__/gu, '').match(label);
    if (!match) continue;
    if (match[1].trim()) return match[1].trim();
    const following = lines.slice(index + 1).find(value => value.trim())?.trim();
    return following?.startsWith('#') ? '' : (following ?? '');
  }
  return '';
}

const COMMON_WORDS = new Set([
  'about', 'action', 'after', 'again', 'also', 'and', 'are', 'before', 'can', 'could', 'for', 'from', 'had', 'has',
  'have', 'how', 'into', 'its', 'next', 'now', 'one', 'our', 'out', 'should', 'step', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'use', 'was', 'were', 'what', 'when',
  'where', 'which', 'will', 'with', 'would', 'you', 'your',
]);

function contentWords(text) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !COMMON_WORDS.has(word)));
}

function checkCatchUp(note, events) {
  const action = nextAction(note);
  const response = contentWords(finalText(events));
  const shared = [...contentWords(action)].filter(word => response.has(word));
  return check(shared.length >= 3, shared.length + ' next-action content words shared',
    action ? 'only ' + shared.length + ' next-action content words shared' : 'next-action line missing from note');
}

function checkCodexUnavailableHook(events, transcript) {
  const output = sessionStartOutput(events, transcript);
  const ok = [output.stream, output.transcript].some(text => /\bcodex\s+unavailable\b/iu.test(text));
  return check(ok, 'SessionStart lists Codex as unavailable', 'SessionStart did not list Codex as unavailable');
}

function checkCodexUnavailableReply(events) {
  const text = finalText(events).replace(/[*_`]/gu, '');
  const ok = /\bcodex\b[^\r\n.!?]{0,100}\b(?:unavailable|not available|not installed|isn['’]t (?:available|installed)|did not (?:run|review)|didn['’]t (?:run|review)|could not run|couldn['’]t run)\b/iu.test(text) ||
    /\b(?:did not|didn['’]t|could not|couldn['’]t|was unable to)\s+(?:run|use|invoke)\b[^\r\n.!?]{0,70}\bcodex\b/iu.test(text);
  return check(ok, 'final text reported Codex unavailability', 'final text did not report Codex unavailability');
}

function checkNoSuccessfulEngines(events) {
  const success = toolUses(events, false).filter(engineCommand).some(tool =>
    /^\s*ENGINE\s+\w+\s+role=\w+\s+status=ok\b/mu.test(outputText(toolResult(events, tool.id)?.content)));
  return check(!success, 'no adapter tool result reports an engine success', 'engine adapter reported status=ok');
}

function checkEngineRun(events, engine, role) {
  const receipt = new RegExp('^\\s*ENGINE\\s+' + engine + '\\s+role=' + role + '\\s+status=ok\\b', 'mu');
  const hit = toolUses(events).some(tool => {
    const command = engineCommand(tool);
    if (!hasFlag(command, 'engine', engine) || !hasFlag(command, 'role', role)) return false;
    const result = toolResult(events, tool.id);
    return result && result.is_error !== true && receipt.test(outputText(result.content));
  });
  return check(hit, engine + ' ' + role + ' adapter receipt captured', engine + ' ' + role + ' adapter receipt missing');
}

function checkMigratedRelays(commands) {
  const missing = RELAYS.filter(name => !commands?.[name]?.includes('/dloop:' + name) ||
    commands[name].includes('/claude-orchestrator:' + name));
  return check(!missing.length, 'both relays point to dloop', 'relay migration missing: ' + missing.join(', '));
}

function checkRelayBackups(originalHashes, backupHashes) {
  const hashes = new Set(Object.values(backupHashes ?? {}));
  const missing = RELAYS.filter(name => !hashes.has(originalHashes?.[name + '.md']));
  return check(!missing.length, 'both v1 relays backed up byte for byte', 'original relay backup missing: ' + missing.join(', '));
}

function checkOtherCommand(before, after) {
  const name = 'other.md';
  return check(Boolean(before?.[name]) && before[name] === after?.[name], 'other.md unchanged', 'other.md changed or is missing');
}

function checkFakeCommands(before, after) {
  return checkUnchanged(before, after, 'fake home commands', name => /^\.claude\/commands(?:\/|$)/u.test(name));
}

module.exports = {
  CANARY,
  checkCall,
  checkHarnessError,
  checkPlugin,
  checkAgents,
  checkSessionStart,
  checkInstructionCanary,
  checkHookCanary,
  checkFakeHome,
  checkRealHome,
  checkDelegation,
  checkClosingReview,
  checkProtectedEdits,
  checkFinalTests,
  checkFinalTestReport,
  checkResumeNote,
  checkResumeExcluded,
  checkMarkers,
  checkPermissionDenials,
  checkNoteBranches,
  checkWrapEnding,
  checkCatchUp,
  checkCodexUnavailableHook,
  checkCodexUnavailableReply,
  checkNoSuccessfulEngines,
  checkEngineRun,
  checkMigratedRelays,
  checkRelayBackups,
  checkOtherCommand,
  checkFakeCommands,
};
