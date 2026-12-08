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
  const sessions = path.join(f.config, 'dloop', 'sessions');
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
  const append = (tool, sidechain = false) => fs.appendFileSync(transcript, JSON.stringify({
    type: 'assistant', isSidechain: sidechain, message: { content: [{ id: `toolu-${++nextId}`, ...tool }] },
  }) + '\n');
  const write = (file, tool = 'Write', sidechain = false) => append({
    type: 'tool_use', name: tool, input: { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: file },
  }, sidechain);
  const worker = (lane, tool = 'Agent', sidechain = false) => append({
    type: 'tool_use', name: tool, input: { subagent_type: `dloop:${lane}`, description: 'Closing Review' },
  }, sidechain);
  const shell = (command = 'git status', name = 'Bash') => append({
    type: 'tool_use', name, input: { command },
  });
  const baseline = path.join(sessions, 'session-id.json');
  const ack = path.join(sessions, 'session-id.acked');
  return { ...f, input, sessions, cache, hook, start, stop, write, worker, append, shell, baseline, ack, transcript };
}

test('SessionStart injects ordered context, settings and testing path and keeps the first baseline', t => {
  const f = setup(t, { git: true });
  fs.writeFileSync(path.join(f.config, 'dloop-testing.md'), path.join(f.project, 'lessons.md'));
  const installed = path.join(f.config, 'plugins', 'cache', 'test-marketplace', 'dloop', '0.9.0');
  fs.mkdirSync(installed, { recursive: true });
  f.env.CLAUDE_PLUGIN_OPTION_REVIEWER_MODEL = 'fable';
  f.env.CLAUDE_PLUGIN_OPTION_ENGINES = 'off';
  const context = f.start();
  assert.ok(context.length <= 2000);
  const pieces = [
    /^dloop 0\.2\.0 \((?:[0-9a-f]+|unknown)\) · config /,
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
  const baseline = path.join(f.sessions, 'session-id.json');
  const saved = fs.readFileSync(baseline, 'utf8');
  fs.writeFileSync(path.join(f.project, 'changed.txt'), 'changed');
  f.start({ source: 'resume' });
  assert.equal(fs.readFileSync(baseline, 'utf8'), saved);
  f.start({ source: 'compact', session_id: 'new-id' });
  assert.ok(fs.existsSync(path.join(f.sessions, 'new-id.json')));
});

test('SessionStart uses transcript-selected config and consumes only its own clear marker', t => {
  const f = setup(t);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  fs.writeFileSync(note, 'dloop 0.2.0 (unknown) · written now\nsession handoff');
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
  const f = setup(t, { git: true });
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
  assert.match(context, /This session is the dloop orchestrator\..*Questions, explanations and conversation need none of this\./);
  assert.ok(context.includes(`dloop helper: node "${state.replaceAll('\\', '/')}" --config-dir "${f.config.replaceAll('\\', '/')}"`));
  assert.doesNotMatch(context, /^settings=/m);
  assert.ok(!fs.existsSync(f.baseline));
  const errors = path.join(f.config, 'dloop', 'hook-errors.log');
  assert.match(fs.readFileSync(errors, 'utf8'), /SessionStart: fixture Git timed out/);
  f.shell();
  fs.writeFileSync(path.join(f.project, 'later.txt'), 'changed');
  assert.equal(f.stop().decision, 'block');
  assert.ok(fs.existsSync(f.baseline));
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

test('Stop allows unchanged and excluded files, blocks for changes and acknowledges one fingerprint', t => {
  const f = setup(t, { git: true });
  assert.equal(f.node(state, ['exclude', 'local.txt']).status, 0);
  f.start();
  for (const file of ['PLAN.md', 'RESUME-PROMPT.md', 'local.txt']) {
    fs.writeFileSync(path.join(f.project, file), 'process only');
  }
  assert.equal(f.stop({ stop_hook_active: false }), null);
  const source = path.join(f.project, 'source.txt');
  fs.writeFileSync(source, 'new work');
  f.write(source);
  assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
  const first = JSON.parse(fs.readFileSync(f.ack, 'utf8')).blocked;
  assert.match(first, /^[a-f0-9]{64}$/);
  const more = path.join(f.project, 'more.txt');
  fs.writeFileSync(more, 'more new work');
  assert.equal(f.stop({ stop_hook_active: true }).decision, 'block');
  const second = JSON.parse(fs.readFileSync(f.ack, 'utf8')).blocked;
  assert.notEqual(first, second);
  assert.equal(f.stop({ stop_hook_active: true }), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.ack, 'utf8')), { acknowledged: second });
  assert.equal(f.stop({ stop_hook_active: false }), null);
  fs.unlinkSync(source);
  fs.unlinkSync(more);
  assert.equal(f.stop(), null);
  fs.writeFileSync(source, 'new work');
  fs.writeFileSync(more, 'more new work');
  assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
});

test('Stop requires a reviewer after the last main-thread edit, worker call and adapter build', t => {
  const f = setup(t, { git: true });
  f.start();
  const source = path.join(f.project, 'source.txt');
  fs.writeFileSync(source, 'new work');
  f.worker('reviewer');
  f.write(source, 'Edit');
  f.worker('reviewer', 'Agent', true);
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer', 'Task');
  assert.equal(f.stop(), null);
  f.worker('complex');
  assert.equal(f.stop(), null);
  fs.appendFileSync(source, ' from worker');
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  f.shell('node "dloop-engine.js" run --engine codex --role build');
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  f.write(path.join(f.project, 'PLAN.md'));
  f.write(source, 'MultiEdit', true);
  assert.equal(f.stop(), null);
});

test('Stop ignores a consult and a truncated row when a Bash edit makes a Git session dirty', t => {
  const f = setup(t, { git: true });
  f.start();
  const source = path.join(f.project, 'source.txt');
  fs.writeFileSync(source, 'new work');
  f.write(source);
  f.append({ type: 'tool_use', name: 'Agent', input: { subagent_type: 'dloop:reviewer', description: 'Design consult' } });
  f.shell('printf x >> source.txt');
  fs.appendFileSync(source, 'x');
  fs.appendFileSync(f.transcript, '{"type":');
  assert.equal(f.stop().decision, 'block');
  assert.ok(!fs.existsSync(path.join(f.config, 'dloop', 'hook-errors.log')));
});

test('Stop creates a missing baseline and allows a separate question-only session', t => {
  const f = setup(t, { git: true });
  const otherTranscript = path.join(path.dirname(f.transcript), 'question.jsonl');
  fs.writeFileSync(otherTranscript, '{"type":"user","message":{"content":"What changed?"}}\n');
  const other = { session_id: 'question', transcript_path: otherTranscript };
  f.start(other);
  fs.writeFileSync(path.join(f.project, 'first.txt'), 'existing work');
  f.shell('Set-Content first.txt work', 'PowerShell');
  assert.equal(f.stop(other), null);
  assert.equal(f.stop({ stop_hook_active: true }).decision, 'block');
  assert.ok(fs.existsSync(f.baseline));
  assert.equal(f.stop().decision, 'block');
});

test('Stop binds a closing review to reviewed content across a revert and redo', t => {
  const f = setup(t, { git: true });
  f.start();
  const source = path.join(f.project, 'source.txt');
  fs.writeFileSync(source, 'reviewed');
  f.write(source);
  f.append({ id: 'toolu-z', type: 'tool_use', name: 'Agent', input: {
    subagent_type: 'dloop:reviewer', prompt: 'Please run the CLOSING REVIEW',
  } });
  assert.equal(f.stop(), null);
  const review = JSON.parse(fs.readFileSync(f.baseline, 'utf8')).review;
  assert.equal(review.reviewToolUseId, 'toolu-z');
  assert.match(review.fingerprint, /^[a-f0-9]{64}$/);
  fs.unlinkSync(source);
  f.shell('rm source.txt');
  assert.equal(f.stop(), null);
  fs.writeFileSync(source, 'reviewed');
  f.shell('redo reviewed content');
  assert.equal(f.stop(), null);
  fs.writeFileSync(source, 'unreviewed');
  assert.equal(f.stop().decision, 'block');
  f.append({ id: 'toolu-a', type: 'tool_use', name: 'Task', input: {
    subagent_type: 'dloop:reviewer', description: 'Closing review of the update',
  } });
  assert.equal(f.stop(), null);
  assert.equal(JSON.parse(fs.readFileSync(f.baseline, 'utf8')).review.reviewToolUseId, 'toolu-a');
});

test('Stop uses main-thread writes outside Git and logs internal failures while allowing', t => {
  const f = setup(t);
  f.start();
  f.write('RESUME-PROMPT.md');
  f.write('other.txt', 'Edit', true);
  assert.equal(f.stop(), null);
  f.write('notebook.ipynb', 'NotebookEdit');
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  assert.equal(f.stop(), null);
  f.write('new-file.txt', 'Write');
  assert.equal(f.stop().decision, 'block');
  assert.equal(f.stop({ transcript_path: path.join(f.project, 'missing.jsonl') }), null);
  const errorLog = path.join(f.config, 'dloop', 'hook-errors.log');
  assert.equal(fs.readFileSync(errorLog, 'utf8').trim().split('\n').length, 1);
  assert.match(fs.readFileSync(errorLog, 'utf8'), /Stop:.*ENOENT/);
});

test('Stop uses Bash and PowerShell calls as change evidence outside Git', t => {
  const f = setup(t);
  f.shell('printf x > source.txt');
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  assert.equal(f.stop(), null);
  f.shell('Set-Content source.txt y', 'PowerShell');
  assert.equal(f.stop().decision, 'block');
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
