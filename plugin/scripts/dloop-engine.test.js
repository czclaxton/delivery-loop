'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { fixture, fakeEngines } = require('./test-fixture.test');

const adapter = path.join(__dirname, 'dloop-engine.js');

function setup(t) {
  const f = fixture(t);
  fakeEngines(f);
  const brief = path.join(f.project, 'the brief.md');
  const out = path.join(f.project, 'the report.md');
  const log = path.join(f.project, 'arguments.jsonl');
  fs.writeFileSync(brief, 'Review this synthetic fixture.\n');
  f.env.DLOOP_ARGS = log;
  const invoke = (...args) => f.node(adapter, args);
  const run = (engine, role, ...args) => invoke('run', '--engine', engine, '--role', role,
    '--cwd', f.project, '--brief', brief, '--out', out, ...args);
  const argv = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { ...f, brief, out, log, invoke, run, argv };
}

function checkRun(result, status, exit, adapterExit = status === 'ok' ? 0 : 1) {
  assert.equal(result.status, adapterExit, result.stdout + result.stderr);
  assert.match(result.stdout.trim(), new RegExp(`^ENGINE \\w+ role=\\w+ status=${status} exit=${exit} secs=\\d+\\.\\d{3} out=.+$`));
}

test('detect uses PATH shims, reuses a fresh cache and reports unavailable engines', t => {
  const f = setup(t);
  const override = path.join(f.temporary, 'another profile');
  const result = f.invoke('detect', '--config-dir', override);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    codex: { available: true, version: 'codex fake' },
    grok: { available: true, version: 'grok fake' },
  });
  assert.deepEqual(f.argv().map(call => call.args), [['--version'], ['--version']]);
  assert.ok(!fs.existsSync(path.join(f.config, 'dloop', 'engines.json')));
  const pathKey = Object.keys(f.env).find(key => key.toUpperCase() === 'PATH');
  f.env[pathKey] = f.project;
  assert.equal(f.invoke('detect', '--config-dir', override).stdout, result.stdout);
  assert.equal(f.argv().length, 2);
  const cache = path.join(override, 'dloop', 'engines.json');
  const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
  fs.utimesSync(cache, old, old);
  assert.deepEqual(JSON.parse(f.invoke('detect', '--config-dir', override).stdout), {
    codex: { available: false, version: null }, grok: { available: false, version: null },
  });
  checkRun(f.run('codex', 'build'), 'unavailable', 127);
});

test('batch shim rejects command metacharacters and prints an ENGINE failure line', {
  skip: process.platform !== 'win32',
}, t => {
  const f = setup(t);
  for (const value of ['x^', 'x&', 'x|', 'x<', 'x>', 'x%', 'x"']) {
    const result = f.run('codex', 'build', '--model', value);
    checkRun(result, 'failed', 2, 2);
    assert.match(result.stderr, /batch shim arguments cannot contain/);
  }
  const caretDir = path.join(f.project, 'end^');
  fs.mkdirSync(caretDir);
  checkRun(f.invoke('run', '--engine', 'codex', '--role', 'build',
    '--cwd', caretDir, '--brief', f.brief, '--out', f.out), 'failed', 2, 2);
  assert.ok(!fs.existsSync(f.log));
});

test('Codex routes stdin and scope and honors settings, overrides and opt-in web', t => {
  const f = setup(t);
  f.env.CLAUDE_PLUGIN_OPTION_CODEX_MODEL = 'sample-model';
  f.env.CLAUDE_PLUGIN_OPTION_CODEX_EFFORT = 'high';
  checkRun(f.run('codex', 'build'), 'ok', 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), fs.readFileSync(f.brief, 'utf8'));
  assert.deepEqual(f.argv()[0], {
    engine: 'codex',
    args: ['exec', '-m', 'sample-model', '-c', 'model_reasoning_effort=high', '--sandbox',
      'workspace-write', '--skip-git-repo-check', '-C', f.project, '-o', f.out, '-'],
  });
  checkRun(f.run('codex', 'review', '--web', '--model', 'override-model', '--effort', 'low'), 'ok', 0);
  assert.deepEqual(f.argv()[1].args.slice(0, 8), ['--search', 'exec', '-m', 'override-model',
    '-c', 'model_reasoning_effort=low', '--sandbox', 'read-only']);
});

test('Grok refuses build and writes JSON results or raw output with the intended tools', t => {
  const f = setup(t);
  const refusal = f.run('grok', 'build');
  assert.equal(refusal.status, 2);
  assert.equal(refusal.stdout.trim(), 'ERROR: grok does not build');
  assert.ok(!fs.existsSync(f.log));
  f.env.CLAUDE_PLUGIN_OPTION_GROK_MODEL = 'sample-grok';
  checkRun(f.run('grok', 'review'), 'ok', 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), fs.readFileSync(f.brief, 'utf8'));
  assert.deepEqual(f.argv()[0].args, ['--prompt-file', f.brief, '--cwd', f.project, '--output-format', 'json',
    '--permission-mode', 'plan', '--no-subagents', '--tools', 'read_file,grep,list_dir',
    '-m', 'sample-grok', '--disable-web-search']);
  f.env.DLOOP_FAKE = 'raw';
  checkRun(f.run('grok', 'research', '--web', '--effort', 'medium'), 'ok', 0);
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'plain response');
  const web = f.argv()[1].args;
  assert.equal(web[web.indexOf('--tools') + 1], 'read_file,grep,list_dir,web_fetch,web_search');
  assert.deepEqual(web.slice(-6), ['--reasoning-effort', 'medium', '--allow', 'web_fetch', '--allow', 'web_search']);
});

test('failure and empty output cannot look successful when an earlier report exists', t => {
  const f = setup(t);
  for (const engine of ['codex', 'grok']) {
    fs.writeFileSync(f.out, 'an earlier run');
    f.env.DLOOP_FAKE = 'empty';
    checkRun(f.run(engine, 'review'), 'empty', 0);
    fs.writeFileSync(f.out, 'an earlier run');
    f.env.DLOOP_FAKE = 'fail';
    checkRun(f.run(engine, 'review'), 'failed', 7);
  }
});

test('a non-empty engine report can contain only a sign-in diagnostic', t => {
  const f = setup(t);
  f.env.DLOOP_FAKE = 'diagnostic';
  const result = f.run('codex', 'review');
  assert.match(result.stdout, /^ENGINE codex role=review .* out=/);
  // The output artifact needs a content check before it serves as a review.
  assert.equal(fs.readFileSync(f.out, 'utf8'), 'not signed in');
});

test('a run reports timeout promptly even when Windows refuses taskkill', t => {
  const f = setup(t);
  f.env.DLOOP_FAKE = 'timeout';
  const result = f.run('codex', 'build', '--timeout-sec', '1');
  checkRun(result, 'timeout', 124);
  assert.ok(Number(/secs=([\d.]+)/.exec(result.stdout)[1]) < 3.5);
  assert.equal(f.argv().length, 1);
});

test('a run timeout kills the tree before its grandchild can write', async t => {
  const f = setup(t);
  if (process.platform === 'win32') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], {
      stdio: 'ignore', env: f.env, windowsHide: true,
    });
    try {
      const probe = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        encoding: 'utf8', env: f.env, windowsHide: true,
      });
      if (/access (?:is )?denied/i.test(probe.stderr || '')) {
        t.skip('Windows taskkill /T /F returned ERROR: Access denied');
        return;
      }
      assert.ifError(probe.error);
      assert.equal(probe.status, 0, probe.stderr);
    } finally {
      child.kill();
    }
  }
  const late = path.join(f.project, 'late.txt');
  Object.assign(f.env, { DLOOP_FAKE: 'tree-timeout', DLOOP_LATE_FILE: late });
  checkRun(f.run('codex', 'build', '--timeout-sec', '1'), 'timeout', 124);
  assert.equal(f.argv().length, 1);
  await delay(2500);
  assert.ok(!fs.existsSync(late));
});

test('version probes stop independently after four seconds', t => {
  const f = setup(t);
  f.env.DLOOP_FAKE = 'slow-version';
  const result = f.invoke('detect');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    codex: { available: false, version: null }, grok: { available: false, version: null },
  });
});
