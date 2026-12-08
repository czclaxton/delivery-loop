'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
  const append = (tool, sidechain = false) => fs.appendFileSync(transcript,
    JSON.stringify({ type: 'assistant', isSidechain: sidechain, message: { content: [tool] } }) + '\n');
  const write = (file, tool = 'Write', sidechain = false) => append({
    type: 'tool_use', name: tool, input: { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: file },
  }, sidechain);
  const worker = (lane, tool = 'Agent', sidechain = false) => append({
    type: 'tool_use', name: tool, input: { subagent_type: `dloop:${lane}` },
  }, sidechain);
  return { ...f, input, sessions, cache, hook, start, stop, write, worker, append };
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
  fs.writeFileSync(note, 'session handoff');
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

test('SessionStart prints cached engines while refreshing a stale cache in the background', async t => {
  const f = setup(t);
  fakeEngines(f);
  const past = new Date(Date.now() - 13 * 60 * 60 * 1000);
  fs.utimesSync(f.cache, past, past);
  assert.match(f.start(), /Engines: codex codex fake, grok unavailable/);
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (JSON.parse(fs.readFileSync(f.cache, 'utf8')).grok.available) break;
    await delay(30);
  }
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
  fs.writeFileSync(path.join(f.project, 'source.txt'), 'new work');
  assert.equal(f.stop({ stop_hook_active: false }).decision, 'block');
  assert.equal(f.stop({ stop_hook_active: true }), null);
  const ack = path.join(f.sessions, 'session-id.acked');
  assert.match(fs.readFileSync(ack, 'utf8'), /^[a-f0-9]{64}\n$/);
  assert.equal(f.stop({ stop_hook_active: false }), null);
  fs.writeFileSync(path.join(f.project, 'more.txt'), 'more new work');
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
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  f.append({ type: 'tool_use', name: 'Bash', input: { command: 'node "dloop-engine.js" run --engine codex --role build' } });
  assert.equal(f.stop().decision, 'block');
  f.worker('reviewer');
  f.write(path.join(f.project, 'PLAN.md'));
  f.write(source, 'MultiEdit', true);
  assert.equal(f.stop(), null);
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
    '"C:\\Program Files\\Git\\git.exe" commit']) {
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
