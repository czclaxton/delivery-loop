'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function fixture(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dloop-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|pathext|systemroot|comspec|windir|systemdrive|temp|tmp|tmpdir|programfiles)$/i.test(key)));
  const config = path.join(temporary, 'active profile');
  const project = path.join(temporary, 'project files');
  const home = path.join(temporary, 'home');
  for (const dir of [config, project, home]) fs.mkdirSync(dir);
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: home,
    APPDATA: home, LOCALAPPDATA: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
  });
  const node = (file, args = [], options = {}) => {
    const result = spawnSync(process.execPath, [file, ...args], {
      env, cwd: project, timeout: 20000, encoding: 'utf8', ...options,
    });
    assert.ifError(result.error);
    return result;
  };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { temporary, env, config, project, home, node, git };
}

function fakeEngines(test) {
  const bin = path.join(test.temporary, 'fake bin');
  fs.mkdirSync(bin);
  const pathKey = Object.keys(test.env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  test.env[pathKey] = bin + path.delimiter + (test.env[pathKey] || '');
  const source = path.join(bin, 'engine.js');
  for (const engine of ['codex', 'grok']) {
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(bin, `${engine}.cmd`), `@echo off\r\n"${process.execPath}" "${source}" ${engine} %*\r\n`);
    } else {
      const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
      fs.writeFileSync(path.join(bin, engine),
        `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(source)} '${engine}' "$@"\n`, { mode: 0o755 });
    }
  }
  fs.writeFileSync(source, String.raw`
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [engine, ...args] = process.argv.slice(2);
const mode = process.env.DLOOP_FAKE || 'ok';
if (process.env.DLOOP_ARGS) fs.appendFileSync(process.env.DLOOP_ARGS, JSON.stringify({ engine, args }) + '\n');
if (mode === 'slow-version' || mode === 'timeout') process.chdir(require('node:os').tmpdir());
if (args[0] === '--version') {
  if (mode === 'slow-version') setTimeout(() => console.log(engine + ' fake'), 6000);
  else if (mode === 'delay-version') setTimeout(() => console.log(engine + ' fake'), 700);
  else console.log(engine + ' fake');
} else if (mode === 'fail') {
  process.exitCode = 7;
} else if (mode === 'tree-timeout') {
  spawn(process.execPath, ['-e',
    'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "survived"), 2200)',
    process.env.DLOOP_LATE_FILE], { stdio: 'ignore', windowsHide: true });
  setTimeout(() => {}, 30000);
} else if (mode === 'timeout') {
  setTimeout(() => {}, 3000);
} else if (mode === 'diagnostic') {
  fs.writeFileSync(args[args.indexOf('-o') + 1], 'not signed in');
} else if (mode !== 'empty') {
  if (engine === 'codex') fs.writeFileSync(args[args.indexOf('-o') + 1], fs.readFileSync(0));
  else if (mode === 'raw') process.stdout.write('plain response');
  else process.stdout.write(JSON.stringify({ result: fs.readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8') }));
}
`);
  return bin;
}

module.exports = { fixture, fakeEngines };
