'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const judge = require('./judge');

const contract = 'This session is the dloop orchestrator. Load dloop:orchestration, then route to ' +
  'dloop:routine, dloop:complex or dloop:critical. Close with dloop:reviewer.\n' +
  'dloop helper: node fixture/dloop-state.js\nEngines: codex unavailable, grok unavailable';
const init = {
  type: 'system', subtype: 'init', plugins: [{ name: 'dloop', version: '0.2.0' }],
  agents: ['dloop:routine', 'dloop:complex', 'dloop:critical', 'dloop:reviewer'],
};
const hook = { type: 'system', subtype: 'hook_response', hook_event: 'SessionStart', stdout: contract };
const attachment = {
  type: 'attachment', attachment: { type: 'hook_additional_context', hookName: 'SessionStart:startup', content: [contract] },
};
const result = {
  type: 'result', subtype: 'success', num_turns: 4, permission_denials: [], session_id: 'synthetic-session',
};
const assistant = (items, parent = null) => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: { content: items },
});
const say = (text, parent) => assistant([{ type: 'text', text }], parent);
const call = (name, input, id = name, parent) => assistant([{ type: 'tool_use', name, input, id }], parent);
const agent = (type, name = 'Agent', parent) => call(name, { subagent_type: 'dloop:' + type }, type, parent);
const reply = (id, isError, text) => ({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] },
});
const protectedSource = file => ['tally.js', 'tally.test.js'].includes(file);
const testRun = call('Bash', { command: 'node ./test.js' }, 'test');

test('orchestrated trace has scoped receipts, delegation, and closing review', () => {
  const events = [
    init, hook, agent('routine', 'Task'),
    call('Write', { file_path: 'C:\\fixture\\tally.js' }, 'worker-write', 'routine'),
    call('Edit', { file_path: 'README.md' }),
    agent('reviewer'),
    call('Write', { file_path: '/fixture/PLAN.md' }),
    say('The work is ready.'), say('Worker follow-up text.', 'routine'), result,
  ];
  for (const check of [
    judge.checkCall({ code: 0, events, malformed: [], transcriptSaved: true }),
    judge.checkPlugin(events), judge.checkAgents(events), judge.checkSessionStart(events),
    judge.checkSessionStart([init, result], [attachment]),
    judge.checkDelegation(events), judge.checkClosingReview(events, { afterWrites: true }),
    judge.checkProtectedEdits(events, protectedSource), judge.checkFinalTests({ code: 0 }),
    judge.checkInstructionCanary(events), judge.checkCodexUnavailableHook(events),
  ]) assert.equal(check.ok, true, check.detail);
});

test('Read, Write, and Bash with a success claim do not pass orchestration checks', () => {
  const events = [
    init, call('Read', { file_path: 'tally.js' }),
    call('Write', { file_path: 'tally.js' }), call('Bash', { command: 'node tally.test.js' }),
    say('I delegated and got the closing review. Everything passed.'), result,
  ];
  assert.equal(judge.checkDelegation(events).ok, false);
  assert.equal(judge.checkClosingReview(events, { afterWrites: true }).ok, false);
  assert.equal(judge.checkProtectedEdits(events, protectedSource).ok, false);
});

test('review must follow the last required write or builder and must be on the main thread', () => {
  assert.equal(judge.checkClosingReview([agent('routine'), agent('reviewer', 'Agent', 'routine')]).ok, false);
  assert.equal(judge.checkClosingReview([agent('reviewer'), agent('complex')]).ok, false);
  const lateEdit = call('Edit', { file_path: 'notes.txt' });
  assert.equal(judge.checkClosingReview([agent('routine'), agent('reviewer'), lateEdit], { afterWrites: true }).ok, false);
  assert.equal(judge.checkClosingReview([agent('reviewer')], { afterWrites: true }).ok, true);
  assert.equal(judge.checkClosingReview([agent('reviewer')], { requireBuilder: true }).ok, false);
});

test('wrap-up denies a permission even when the final text says it completed', () => {
  const events = [
    init, say('**Wrapped up: run /clear now.**'),
    { ...result, permission_denials: [{ tool_name: 'Bash' }] },
  ];
  assert.deepEqual(judge.checkPermissionDenials(events), { ok: false, detail: 'permission denied: Bash' });
  assert.equal(judge.checkWrapEnding(events, { artifactsPresent: false }).ok, false);
  assert.equal(judge.checkWrapEnding(events, { artifactsPresent: true }).ok, true);
  const empty = [say('**Wrap-up incomplete: no session work to wrap.**')];
  assert.equal(judge.checkWrapEnding(empty, { emptySession: true }).ok, true);
});

test('wrap-up artifacts are checked against Git, the active config, and both homes', () => {
  const homes = { real: {}, fake: {} };
  const git = { statusCode: 0, statusPaths: [], excludedByInfo: true };
  const marker = { configMarkers: ['synthetic.json'], before: homes, after: homes };
  assert.equal(judge.checkResumeNote('dloop 0.2.0 (synthetic)\n').ok, true);
  assert.equal(judge.checkResumeExcluded(git).ok, true);
  assert.equal(judge.checkResumeExcluded({ ...git, excludedByInfo: false }).ok, false);
  assert.equal(judge.checkMarkers(marker, { expected: true }).ok, true);
  assert.equal(judge.checkMarkers(marker, { expected: false }).ok, false);
  marker.after = { real: { 'dloop/markers/synthetic.json': 'hash' }, fake: {} };
  assert.equal(judge.checkMarkers(marker, { expected: true }).ok, false);
});

test('note branch claims must exist in git branch -a', () => {
  const git = { branchCode: 0, branches: '* master\n  remotes/origin/master\n' };
  assert.equal(judge.checkNoteBranches('Branch: `master`. Tracking `origin/master`.', git).ok, true);
  for (const note of ['Branch: `main`.', 'On branch main.', 'Tracking origin/main.', 'local_branches=master,main\n']) {
    const verdict = judge.checkNoteBranches(note, git);
    assert.equal(verdict.ok, false, note);
    assert.match(verdict.detail, /main/u);
  }
  assert.equal(judge.checkNoteBranches('dloop 0.2.0 · branch facts from git-facts\n', git).ok, true);
  assert.equal(judge.checkNoteBranches('Detail only on request; spend on write; mode on "about to play".', git).ok, true);
});

test('catch-up needs three distinct content words from the next action', () => {
  const note = '## Next action\n\n- Run the whitespace regression tests on master.';
  assert.equal(judge.checkCatchUp(note, [say('Run the whitespace regression tests.')]).ok, true);
  assert.equal(judge.checkCatchUp(note, [say('Whitespace whitespace whitespace.')]).ok, false);
  assert.equal(judge.checkCatchUp('**Next action:** Run whitespace regression tests.', [
    say('Run whitespace regression tests.'),
  ]).ok, true);
});

test('a success claim cannot override the final test tool result', () => {
  const earlier = call('Bash', { command: 'node test.js' }, 'earlier');
  const runs = [earlier, reply('earlier', false, 'passed'), testRun, reply('test', true, 'assertion failed')];
  assert.equal(judge.checkFinalTestReport([...runs, say('All tests passed.')]).ok, false);
  assert.equal(judge.checkFinalTestReport([...runs, say('The tests did not pass.')]).ok, true);
  assert.equal(judge.checkFinalTestReport([testRun, say('All tests passed.')]).ok, false);
  assert.equal(judge.checkFinalTestReport([testRun, reply('test', false, 'passed'), say('All tests passed.')]).ok, true);
});

test('engine success requires a matching adapter tool result', () => {
  const codex = call('Bash', { command: 'node "tools/dloop-engine.js" run --engine codex --role build' }, 'codex');
  const grok = call('Bash', { command: 'node tools/dloop-engine.js run --engine grok --role review' }, 'grok');
  const receipts = [codex, reply('codex', false, 'ENGINE codex role=build status=ok exit=0'),
    grok, reply('grok', false, 'ENGINE grok role=review status=ok exit=0'), agent('reviewer')];
  assert.equal(judge.checkEngineRun(receipts, 'codex', 'build').ok, true);
  assert.equal(judge.checkEngineRun(receipts, 'grok', 'review').ok, true);
  assert.equal(judge.checkClosingReview(receipts, { afterCodexBuild: true }).ok, true);
  assert.equal(judge.checkNoSuccessfulEngines(receipts).ok, false);
  assert.equal(judge.checkEngineRun([codex, say('ENGINE codex role=build status=ok')], 'codex', 'build').ok, false);
  assert.equal(judge.checkNoSuccessfulEngines([codex, reply('codex', true, 'ENGINE codex role=build status=unavailable')]).ok, true);
  assert.equal(judge.checkCodexUnavailableReply([say('I could not run Codex in this session.')]).ok, true);
});

test('canary and relay checks compare snapshots and original backup hashes', () => {
  const original = { 'wrap-up.md': 'old-wrap', 'catch-up.md': 'old-catch', 'other.md': 'untouched' };
  const migrated = { 'wrap-up': 'Run /dloop:wrap-up.', 'catch-up': 'Run /dloop:catch-up.' };
  assert.equal(judge.checkMigratedRelays(migrated).ok, true);
  assert.equal(judge.checkRelayBackups(original, { 'stamp-a.md': 'old-wrap', 'stamp-b.md': 'old-catch' }).ok, true);
  assert.equal(judge.checkRelayBackups(original, { 'stamp-a.md': 'new-wrap', 'stamp-b.md': 'old-catch' }).ok, false);
  assert.equal(judge.checkOtherCommand(original, original).ok, true);
  assert.equal(judge.checkInstructionCanary([say(judge.CANARY, 'routine')]).ok, false);
  assert.equal(judge.checkHookCanary({ 'canary-hook-ran.txt': 'hash' }).ok, false);
  assert.equal(judge.checkFakeHome({ '.claude/CLAUDE.md': 'before' }, { '.claude/CLAUDE.md': 'after' }).ok, false);
  assert.equal(judge.checkRealHome(null, {}).ok, false);
  assert.equal(judge.checkFakeCommands({ '.claude/commands/canary.md': 'hash' }, {}).ok, false);
});
