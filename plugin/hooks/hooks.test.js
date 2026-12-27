'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { fixture, fakeEngines } = require('../scripts/test-fixture.test');

const state = path.resolve(__dirname, '../scripts/dloop-state.js');
const release = {
  codex: { available: true, version: 'codex fake' },
  grok: { available: false, version: null },
};

function setup(t, { git = false } = {}) {
  const f = fixture(t);
  const cache = path.join(f.config, 'dloop', 'engines.json');
  fs.mkdirSync(path.dirname(cache));
  fs.writeFileSync(cache, JSON.stringify(release));
  const transcript = path.join(f.config, 'projects', 'project-slug', 'session.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  if (git) f.git(f.project, 'init', '--initial-branch=main');
  const input = { session_id: 'session-id', cwd: f.project, transcript_path: transcript, source: 'startup' };
  function hook(name, extra = {}) {
    const result = f.node(path.join(__dirname, `${name}.js`), [], {
      input: JSON.stringify({ ...input, ...extra }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return result.stdout ? JSON.parse(result.stdout) : null;
  }
  const start = (extra) => hook('session-start', extra).hookSpecificOutput.additionalContext;
  const stop = (extra) => hook('stop-check', extra);
  let nextId = 0;
  const row = (type, content, isSidechain, metadata) => fs.appendFileSync(transcript,
    JSON.stringify({ type, isSidechain, message: { content }, ...metadata }) + '\n');
  const append = (tool, sidechain) => {
    const id = `toolu-${++nextId}`;
    row('assistant', [{ id, ...tool }], sidechain);
    return id;
  };
  const write = (file, tool = 'Write', sidechain) => append({
    type: 'tool_use', name: tool,
    input: { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: path.resolve(f.project, file) },
  }, sidechain);
  const agent = (lane, { tool = 'Agent', description, prompt, sidechain } = {}) => append({
    type: 'tool_use', name: tool, input: { subagent_type: `dloop:${lane}`, description, prompt },
  }, sidechain);
  const result = (id, is_error, sidechain, metadata) => row('user',
    [{ type: 'tool_result', tool_use_id: id, is_error }], sidechain, metadata);
  const launch = (id, toolUseResult, timestamp = '2026-01-01T00:00:00Z') =>
    result(id, false, false, { toolUseResult, timestamp });
  const notify = (header, type = 'user', summary = 'Done') => {
    const origin = { kind: 'task-notification' };
    const text = '<task-notification>\n' + header + '\n<summary>' + summary + '</summary>\n</task-notification>';
    if (type === 'user') row(type, text, false, { origin });
    else row(type, undefined, false, { attachment: { origin, prompt: [{ type: 'text', text }] } });
  };
  const close = (options = {}) => result(agent('reviewer', { description: 'Closing review', ...options }));
  const shell = (command, name = 'Bash') => append({
    type: 'tool_use', name, input: { command },
  });
  return { ...f, input, cache, hook, start, stop, write, row, agent, result, launch, notify, close, shell, transcript };
}

test('SessionStart injects ordered context, settings and testing path', t => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.config, 'dloop-testing.md'), path.join(f.project, 'lessons.md'));
  const installed = path.join(f.config, 'plugins', 'cache', 'test-marketplace', 'dloop', '0.9.0');
  fs.mkdirSync(installed, { recursive: true });
  f.env.CLAUDE_PLUGIN_OPTION_REVIEWER_MODEL = 'fable';
  f.env.CLAUDE_PLUGIN_OPTION_ENGINES = 'off';
  const context = f.start();
  assert.ok(context.length <= 2000);
  const pieces = [
    /^dloop 0\.2\.2 \((?:[0-9a-f]+|commit unknown)\) · config /,
    /This session is the dloop orchestrator/,
    /dloop helper: node ".*\/scripts\/dloop-state\.js" --config-dir "/,
    /Engines: codex codex fake, grok unavailable/,
    /settings=\{"reviewer_model":"fable","engines":"off"/,
    /0\.9\.0 is installed/,
    /testing mode is active/,
    /Lesson-filing script path: ".*\/scripts\/file-lesson-records\.js"/,
  ];
  let offset = -1;
  for (const piece of pieces) {
    const index = context.search(piece);
    assert.ok(index > offset, `missing or unordered ${piece}`);
    offset = index;
  }
});

test('SessionStart uses transcript-selected config and consumes only its own clear marker', t => {
  const f = setup(t);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const releaseStamp = f.node(state, ['stamp']);
  assert.equal(releaseStamp.status, 0, releaseStamp.stdout);
  const commit = /^plugin_commit=(.+)$/m.exec(releaseStamp.stdout)[1];
  fs.writeFileSync(note, `dloop 0.2.2 (${commit}) · written ${new Date().toISOString()}\nsession handoff`);
  const result = f.node(state, ['mark-wrapped', '--note', note]);
  assert.equal(result.status, 0, result.stdout);
  const marker = result.stdout.trim().slice('marked='.length);
  delete f.env.CLAUDE_CONFIG_DIR;
  const other = path.join(f.temporary, 'other project');
  fs.mkdirSync(other);
  assert.match(f.start({ source: 'clear', cwd: other }), /without a recorded \/dloop:wrap-up/);
  assert.ok(fs.existsSync(marker));
  assert.doesNotMatch(f.start({ source: 'clear' }), /without a recorded \/dloop:wrap-up/);
  assert.ok(!fs.existsSync(marker));
  assert.match(f.start({ source: 'clear' }), /without a recorded \/dloop:wrap-up/);
  assert.ok(!fs.existsSync(path.join(f.home, '.claude')));
});

test('SessionStart logs a failed clear-marker unlink without warning the user', t => {
  const f = setup(t);
  const { markerPath } = require('../scripts/lib/state');
  fs.mkdirSync(markerPath(f.config, f.project), { recursive: true });
  assert.doesNotMatch(f.start({ source: 'clear' }), /without a recorded \/dloop:wrap-up/);
  assert.match(fs.readFileSync(path.join(f.config, 'dloop', 'hook-errors.log'), 'utf8'), /SessionStart:.*unlink/);
});

test('SessionStart keeps the contract and helper on Git timeout and skips oversized settings', t => {
  const f = setup(t);
  f.env.CLAUDE_PLUGIN_OPTION_CODEX_MODEL = 'x'.repeat(2100);
  const result = f.node('-e', [`
    const cp = require('node:child_process');
    cp.spawnSync = (file, args, options) => {
      if (file !== 'git' || options.timeout !== 1500) throw new Error('unexpected Git timeout');
      return { error: new Error('fixture Git timed out') };
    };
    require(process.argv[1]);
  `, path.join(__dirname, 'session-start.js')], { input: JSON.stringify(f.input) });
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.length <= 2000);
  assert.match(context, /^dloop 0\.2\.2 \(commit unknown\)/);
  assert.match(context, /This session is the dloop orchestrator\..*Questions, explanations and conversation need none of this\./);
  assert.ok(context.includes(`dloop helper: node "${state.replaceAll('\\', '/')}" --config-dir "${f.config.replaceAll('\\', '/')}"`));
  assert.doesNotMatch(context, /^settings=/m);
});

test('SessionStart sends the contract and a fallback release when stamp throws', t => {
  const f = setup(t);
  const result = f.node('-e', [`
    require(process.argv[1]).stamp = () => { throw new Error('fixture stamp failed'); };
    require(process.argv[2]);
  `, path.resolve(__dirname, '../scripts/lib/state.js'), path.join(__dirname, 'session-start.js')],
  { input: JSON.stringify(f.input) });
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /^dloop 0\.2\.2 \(commit unknown\)/);
  assert.match(context, /This session is the dloop orchestrator/);
  assert.match(context, /dloop helper: node/);
  assert.match(fs.readFileSync(path.join(f.config, 'dloop', 'hook-errors.log'), 'utf8'),
    /SessionStart: fixture stamp failed/);
});

test('SessionStart sends context and a profile-specific hint after a cold detect timeout', t => {
  const f = setup(t);
  fs.unlinkSync(f.cache);
  delete f.env.CLAUDE_CONFIG_DIR;
  const result = f.node('-e', [`
    const cp = require('node:child_process');
    const original = cp.spawnSync;
    cp.spawnSync = (file, args, options) => {
      if (file !== process.execPath) return original(file, args, options);
      if (options.timeout !== 8000) throw new Error('unexpected detect timeout');
      return { error: Object.assign(new Error('detect timed out'), { code: 'ETIMEDOUT' }) };
    };
    require(process.argv[1]);
  `, path.join(__dirname, 'session-start.js')], { input: JSON.stringify(f.input) });
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /This session is the dloop orchestrator/);
  assert.ok(context.includes(`detect --config-dir "${f.config.replaceAll('\\', '/')}"`));
  assert.ok(!fs.existsSync(path.join(path.dirname(f.cache), 'engines.lock')));
});

test('SessionStart fits the whole contract and helper into the context when a path is exceptionally long', t => {
  const f = setup(t);
  f.env.CLAUDE_CONFIG_DIR = path.join(f.config, ...Array(22).fill('x'.repeat(100)));
  const result = f.node('-e', [`
    require(process.argv[1]).engineLine = () => 'Engines: test';
    require(process.argv[2]);
  `, path.join(__dirname, '../scripts/dloop-engine.js'), path.join(__dirname, 'session-start.js')],
  { input: JSON.stringify({ ...f.input, session_id: undefined }) });
  assert.equal(result.status, 0, result.stderr);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.length <= 2000);
  assert.match(context, /This session is the dloop orchestrator\..*Questions, explanations and conversation need none of this\./);
  assert.ok(context.includes(`dloop helper: node "${state.replaceAll('\\', '/')}" --config-dir "$CLAUDE_CONFIG_DIR"`));
});

test('SessionStart cold cache shows the first engine reading', t => {
  const f = setup(t);
  fakeEngines(f);
  fs.unlinkSync(f.cache);
  assert.match(f.start(), /Engines: codex codex fake, grok grok fake/);
  assert.ok(fs.existsSync(f.cache));
});

test('SessionStart prints cached engines while refreshing a stale cache in the background', async t => {
  const f = setup(t);
  fakeEngines(f);
  const lock = path.join(path.dirname(f.cache), 'engines.lock');
  fs.writeFileSync(lock, 'expired lock');
  const expired = new Date(Date.now() - 31000);
  fs.utimesSync(lock, expired, expired);
  f.env.DLOOP_FAKE = 'delay-version';
  const log = path.join(f.temporary, 'probes.jsonl');
  f.env.DLOOP_ARGS = log;
  const past = new Date(Date.now() - 13 * 60 * 60 * 1000);
  fs.utimesSync(f.cache, past, past);
  const start = id => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'session-start.js')], {
      env: f.env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error(`SessionStart exited ${code}`)));
    child.stdin.end(JSON.stringify({ ...f.input, session_id: id }));
  });
  const starts = await Promise.all(['A', 'B', 'C'].map(start));
  assert.ok(starts.some(output => /Engines: codex codex fake, grok unavailable/.test(output)));
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!fs.existsSync(lock) && JSON.parse(fs.readFileSync(f.cache, 'utf8')).grok.available) break;
    await delay(30);
  }
  assert.ok(!fs.existsSync(lock));
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
  assert.match(f.start(), /Engines: codex codex fake, grok grok fake/);
});

test('Stop exempts exact project-root process files and ignores sidechain builds', t => {
  const f = setup(t);
  f.write('RESUME-PROMPT.md', 'Write', false);
  f.write('PLAN.md', 'Edit');
  f.write('src/index.js', 'Edit', true);
  f.agent('complex', { sidechain: true });
  assert.equal(f.stop(), null);
  for (const file of ['docs/PLAN.md', 'docs/notes/RESUME-PROMPT.md', 'plan.md']) {
    f.row('user', 'Build another change');
    f.write(file);
    assert.equal(f.stop().decision, 'block', file);
  }
});

test('Stop counts absolute writes only inside the project and falls back to CLAUDE_PROJECT_DIR', t => {
  const f = setup(t);
  f.write(path.join(f.temporary, 'records', 'lesson.md'));
  f.write(`${f.project}-sibling/src/index.js`);
  f.row('assistant', [{ type: 'tool_use', name: 'Write', input: { file_path: 'relative.js' } }]);
  assert.equal(f.stop(), null);

  f.env.CLAUDE_PROJECT_DIR = f.project;
  f.write('src/index.js');
  assert.equal(f.stop({ cwd: path.join(f.temporary, 'other') }), null);
  assert.equal(f.stop({ cwd: undefined, session_id: undefined }).decision, 'block');
  if (process.platform === 'win32') {
    assert.equal(f.stop({ cwd: f.project.toUpperCase() }).decision, 'block');
  }
});

test('Stop counts the configured build tools without reading Git or project files', t => {
  const f = setup(t);
  const builds = [
    () => f.write('src/index.js'),
    () => f.write('src/index.js', 'Edit'),
    () => f.write('src/index.js', 'MultiEdit'),
    () => f.write('notes.ipynb', 'NotebookEdit'),
    () => f.agent('routine'),
    () => f.agent('complex', { tool: 'Task' }),
    () => f.agent('critical'),
    () => f.shell('node "dloop-engine.js" run --engine codex --role build'),
    () => f.shell('node dloop-engine.js run --role build', 'PowerShell'),
    () => f.shell('node "dloop-engine.js" run --role=build'),
  ];
  for (const build of builds) {
    f.row('user', 'Build another change', false);
    build();
    assert.equal(f.stop().decision, 'block');
    f.close({ tool: 'Task', description: '  CLOSING REVIEW of the change' });
    assert.equal(f.stop({ session_id: undefined }), null);
  }
});

test('Stop rejects consults and requires a matching successful main-thread closing result', t => {
  const f = setup(t);
  const stop = () => f.stop({ session_id: undefined });
  f.write('src/index.js');
  for (const description of ['Design consult', 'Not a closing review', 'Closing reviewer advice', undefined]) {
    f.close({ description, prompt: 'This consult is about the closing review.' });
    assert.equal(stop().decision, 'block', description);
  }
  const failed = f.agent('reviewer', { description: 'Closing review' });
  f.row('user', [
    { type: 'tool_result', tool_use_id: failed, is_error: true },
    { type: 'text', text: 'The review failed.' },
  ]);
  assert.equal(stop().decision, 'block');
  f.close({ sidechain: true });
  assert.equal(stop().decision, 'block');
  const review = f.agent('reviewer', { description: 'Closing review' });
  f.result('unrelated-id');
  f.result(review, false, true);
  assert.equal(stop().decision, 'block');
  f.result(failed, false, false);
  assert.equal(stop(), null);
});

test('Stop allows git status after a review and requires a new review after another write', t => {
  const f = setup(t);
  f.write('src/index.js');
  f.close();
  f.shell('git status');
  assert.equal(f.stop(), null);
  const oldReview = f.agent('reviewer', { description: 'Closing review' });
  f.write('src/new.js');
  f.result(oldReview);
  assert.equal(f.stop().decision, 'block');
});

test('Stop allows a question-only turn with ordinary shell calls in a dirty repo and outside Git', t => {
  for (const git of [true, false]) {
    const f = setup(t, { git });
    fs.writeFileSync(path.join(f.project, 'other-session.txt'), 'synthetic change');
    f.row('user', 'What changed?');
    f.shell('git status');
    f.shell('Get-ChildItem', 'PowerShell');
    f.shell('node dloop-engine.js run --role review');
    f.shell('node other-script.js --role build');
    f.shell('node dloop-engine.js run --role builder');
    assert.equal(f.stop(), null);
  }
});

test('Stop ignores skill and compaction text and resets for a human user prompt', t => {
  const f = setup(t);
  f.row('user', '/dloop:build', false, { promptId: 'build-turn' });
  const build = f.write('src/index.js');
  f.result(build);
  f.row('user', [{ type: 'text', text: 'Sidechain question?' }], true);
  f.row('user', [{ type: 'text', text: 'Skill instructions' }], false, { isMeta: true, promptId: 'build-turn' });
  f.row('user', 'Compacted context', false, { isCompactSummary: true });
  f.row('user', [{ type: 'image' }]);
  assert.equal(f.stop().decision, 'block');
  f.row('user', [{ type: 'text', text: 'What changed?' }]);
  f.shell('git status');
  assert.equal(f.stop(), null);
  f.write('src/other.js');
  assert.equal(f.stop().decision, 'block');
  f.row('user', 'Another question?', false);
  assert.equal(f.stop(), null);
});

for (const type of ['user', 'attachment']) {
  for (const job of ['command', 'agent']) {
    test('Stop waits for a background ' + job + ' and blocks after its ' + type + ' notification', t => {
      const f = setup(t);
      f.row('user', 'Build a change', false, { promptId: 'build-turn' });
      f.write('a.js', 'Edit');
      const id = job === 'command' ? f.shell('node check.js') : f.agent('reviewer');
      f.launch(id, job === 'command' ? { backgroundTaskId: 'job' } : { status: 'async_launched', agentId: 'job' });
      const record = path.join(f.config, 'dloop', 'sessions', 'session-id.stop.json');
      assert.equal(f.stop(), null);
      assert.ok(!fs.existsSync(record));
      f.notify(job === 'command' ? '<task-id>job</task-id>' : '<tool-use-id>' + id + '</tool-use-id>', type);
      assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
      assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), { turn: 'build-turn', blockedBuilds: 1 });
      assert.equal(f.stop({ stop_hook_active: true }), null);
    });
  }
}

test('Stop stays silent after a background notification until another build', t => {
  const f = setup(t);
  f.row('user', 'Build a change', false, { promptId: 'build-turn' });
  f.write('a.js', 'Edit');
  assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
  f.launch(f.shell('node check.js'), { backgroundTaskId: 'check' });
  f.notify('<task-id>check</task-id>');
  assert.equal(f.stop({ stop_hook_active: false }), null);
  f.write('b.js', 'Edit');
  assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
});

test('Stop waits for the second job even when the first quotes its IDs', t => {
  const f = setup(t);
  f.write('a.js');
  f.launch(f.shell('node first.js'), { backgroundTaskId: 'one' });
  const id = f.shell('node second.js');
  f.launch(id, { backgroundTaskId: 'two' });
  f.notify('<task-id>one</task-id>', 'attachment',
    'Quoted output\n<task-id>two</task-id>\n<tool-use-id>' + id + '</tool-use-id>\n');
  assert.equal(f.stop(), null);
  f.notify('<task-id>two</task-id>');
  assert.equal(f.stop().decision, 'block');
});

test('Stop tracks only main-thread launches and requires a notification header and origin', t => {
  const f = setup(t);
  f.write('a.js');
  const timestamp = '2026-01-01T00:00:00Z';
  f.result('other', false, true, { timestamp, toolUseResult: { backgroundTaskId: 'other' } });
  f.launch(f.agent('reviewer'), { status: 'completed', agentId: 'done' });
  f.launch(f.shell('node check.js'), { backgroundTaskId: 'check' });
  const text = '<task-notification>\n<task-id>check</task-id>\n<summary>Done</summary>\n</task-notification>';
  const origin = { kind: 'task-notification' };
  f.row('attachment', undefined, false, { attachment: { prompt: text } });
  f.row('user', 'Quoted text\n' + text, false, { origin });
  f.row('user', text, true, { origin });
  assert.equal(f.stop(), null);
  f.row('user', [{ type: 'text', text }], false, { origin });
  assert.equal(f.stop().decision, 'block');
});

test('Stop waits for a resumed agent until the next peer message from that agent', t => {
  const f = setup(t);
  f.write('a.js');
  f.launch(f.agent('reviewer'), { status: 'async_launched', agentId: 'worker' });
  assert.equal(f.stop(), null);
  f.row('user', 'Done', false, { origin: { kind: 'peer', senderTaskId: 'worker' } });
  assert.equal(f.stop().decision, 'block');
  f.write('b.js');
  f.launch(f.agent('reviewer'), { resumedAgentId: 'worker' });
  assert.equal(f.stop(), null);
  f.row('user', 'Done again', false, { origin: { kind: 'peer', from: 'worker' } });
  assert.equal(f.stop().decision, 'block');
});

test('Stop uses the newest transcript time and waits only for jobs under an hour old', t => {
  const f = setup(t);
  f.write('a.js');
  f.launch(f.shell('node watch.js'), { backgroundTaskId: 'watch' });
  const tick = time => f.row('assistant', [], false, { timestamp: '2026-01-01T' + time + 'Z' });
  tick('00:59:00');
  assert.equal(f.stop(), null);
  tick('01:00:00');
  assert.equal(f.stop().decision, 'block');
  tick('01:01:00');
  tick('00:30:00');
  f.write('b.js');
  f.launch(f.shell('node check.js'), { backgroundTaskId: 'missing' }, null);
  assert.equal(f.stop().decision, 'block');
});

test('Stop waits until the stop tool succeeds for the running job', t => {
  const f = setup(t);
  f.write('a.js');
  f.launch(f.shell('node watch.js'), { backgroundTaskId: 'watch' });
  const stopTask = task_id => f.result('stop-' + task_id, false, false,
    { toolUseResult: { task_id, message: 'Successfully stopped task ' + task_id } });
  stopTask('other');
  assert.equal(f.stop(), null);
  stopTask('watch');
  assert.equal(f.stop().decision, 'block');
});

test('Stop honors a closing review while waiting and resets on a human prompt', t => {
  const f = setup(t);
  f.write('a.js');
  f.launch(f.shell('node check.js'), { backgroundTaskId: 'check' });
  assert.equal(f.stop(), null);
  f.close();
  f.notify('<task-id>check</task-id>');
  assert.equal(f.stop(), null);
  f.write('b.js');
  f.launch(f.shell('node test.js'), { backgroundTaskId: 'test' });
  assert.equal(f.stop(), null);
  f.row('user', 'What changed?');
  f.notify('<task-id>test</task-id>');
  assert.equal(f.stop(), null);
  f.write('c.js');
  assert.equal(f.stop().decision, 'block');
});

test('Stop records each block and blocks a follow-up only for new unreviewed builds', t => {
  const f = setup(t);
  const record = path.join(f.config, 'dloop', 'sessions', 'session-id.stop.json');
  const saved = () => JSON.parse(fs.readFileSync(record, 'utf8'));
  const followUp = () => f.stop({ stop_hook_active: true });
  f.row('user', 'Build a change', false, { promptId: 'turn-one' });
  f.write('src/index.js');
  assert.deepEqual(f.stop({ stop_hook_active: false }), {
    decision: 'block',
    reason: 'dloop: this turn built or edited project files and no closing review by dloop:reviewer ' +
      'followed. If the work is finished, get the closing review now. If not, reply with one short line ' +
      'saying that it has no closing review yet and why. Do not repeat your last reply or ask an open question again.',
  });
  assert.deepEqual(saved(), { turn: 'turn-one', blockedBuilds: 1 });
  f.row('user', [{ type: 'text', text: 'Stop hook feedback' }], false, { isMeta: true, promptId: 'turn-one' });
  f.write('src/new.js');
  assert.equal(followUp().decision, 'block');
  assert.deepEqual(saved(), { turn: 'turn-one', blockedBuilds: 2 });
  f.row('assistant', [{ type: 'text', text: 'The review could not finish.' }]);
  assert.equal(followUp(), null);
  f.write('src/reviewed.js');
  f.close();
  assert.equal(followUp(), null);

  f.row('user', 'Another question', false, { promptId: 'turn-two' });
  assert.equal(followUp(), null);
  assert.ok(!fs.existsSync(record));
  f.write('src/another.js');
  assert.equal(followUp().decision, 'block');
  assert.deepEqual(saved(), { turn: 'turn-two', blockedBuilds: 1 });
});

test('Stop skips oversized transcript rows as both boundaries and tool events', t => {
  const f = setup(t);
  const oversized = 'é'.repeat(1024 * 1024);
  f.write('src/index.js');
  f.row('user', oversized);
  assert.equal(f.stop().decision, 'block');
  f.row('user', 'A new turn');
  f.row('assistant', [{ type: 'tool_use', name: 'Write',
    input: { file_path: path.join(f.project, 'src', 'large.js'), content: oversized } }]);
  assert.equal(f.stop(), null);
});

test('Stop skips truncated and unparseable rows and logs one line for an internal failure', t => {
  const f = setup(t);
  fs.appendFileSync(f.transcript, 'corrupt row\n');
  f.write('src/index.js');
  fs.appendFileSync(f.transcript, '{"type":');
  assert.equal(f.stop().decision, 'block');
  const errorLog = path.join(f.config, 'dloop', 'hook-errors.log');
  assert.ok(!fs.existsSync(errorLog));
  assert.equal(f.stop({ transcript_path: path.join(f.project, 'missing.jsonl') }), null);
  assert.equal(fs.readFileSync(errorLog, 'utf8').trim().split('\n').length, 1);
  assert.match(fs.readFileSync(errorLog, 'utf8'), /Stop:.*ENOENT/);
});

test('Stop streams a 50 MB transcript in less than five seconds', t => {
  const f = setup(t);
  const row = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(470) } }) + '\n';
  const block = row.repeat(2000);
  const fd = fs.openSync(f.transcript, 'a');
  try {
    for (let bytes = 0; bytes < 50 * 1024 * 1024; bytes += block.length) fs.writeFileSync(fd, block);
  } finally {
    fs.closeSync(fd);
  }
  f.row('user', 'Build the project');
  f.write('src/index.js');
  const before = performance.now();
  assert.equal(f.stop().decision, 'block');
  const elapsed = performance.now() - before;
  t.diagnostic('50 MB stop time: ' + elapsed.toFixed(0) + ' ms');
  assert.ok(elapsed < 5000, 'Stop took ' + elapsed.toFixed(0) + ' ms');
});

test('PreToolUse denies listed worker writes and logs one sanitized-fixture input sample', t => {
  const f = setup(t);
  f.env.DLOOP_DEBUG = '1';
  const input = { tool_name: 'Bash', agent_type: 'dloop:routine', agent_id: 'agent-fixture' };
  function guard(command, extra) {
    return f.hook('worker-guard', { ...input, tool_input: { command }, ...extra });
  }
  for (const command of ['git commit -m test', 'git push', 'git merge main', 'git rebase main',
    'git reset --hard', 'git tag v2', 'git cherry-pick HEAD', 'git revert HEAD', 'git am patch',
    'git checkout -b new', 'git switch -c new', 'git branch -D old', 'gh pr create', 'gh pr merge',
    'gh pr close 1', 'git status && git -C "some directory" push', 'echo $(git push)',
    '"C:\\Program Files\\Git\\git.exe" commit', 'git COMMIT', 'GH PR CREATE',
    'bash -c "git push"', "sh -c 'GH pr close 1'", 'powershell -c "git Rebase main"',
    `PowerShell.exe -Command "git -C 'some directory' RESET --hard"`,
    'CMD /C "GH PR MERGE 1"', 'cmd /c git Branch -d old']) {
    const deny = guard(command)?.hookSpecificOutput;
    assert.equal(deny?.hookEventName, 'PreToolUse', command);
    assert.equal(deny.permissionDecision, 'deny', command);
    assert.match(deny.permissionDecisionReason, /orchestrator/);
  }
  for (const command of ['git status', 'git log --oneline', 'git branch --show-current',
    'git switch existing', 'echo "git push"', 'gh pr view 1']) assert.equal(guard(command), null, command);
  assert.equal(guard('git push', { agent_type: 'unrelated' }), null);
  assert.equal(guard('git push', { agent_type: undefined }), null);
  assert.equal(guard('git push', { tool_name: 'Read' }), null);
  assert.equal(guard('git push', { agent_type: 'reviewer' }).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(guard('git push', { agent_type: undefined, agent_id: { type: 'critical' } })
    .hookSpecificOutput.permissionDecision, 'deny');
  const log = fs.readFileSync(path.join(f.config, 'dloop', 'hook-diag.log'), 'utf8');
  assert.equal(log.trim().split('\n').length, 1);
  const logged = JSON.parse(log);
  assert.equal(logged.agent_type, 'dloop:routine');
  assert.equal(logged.agent_id, 'agent-fixture');
  assert.equal(logged.tool_input.command, 'git commit -m test');
});
