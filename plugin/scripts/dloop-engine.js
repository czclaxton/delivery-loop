#!/usr/bin/env node
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const paths = require('./lib/paths');
const { readOptional, settings, writeJson } = require('./lib/state');

const engines = ['codex', 'grok'];
const cacheLifetime = 12 * 60 * 60 * 1000;
const lockLifetime = 30 * 1000;
const windows = process.platform === 'win32';
const unavailable = () => ({ available: false, version: null });

class UsageError extends Error {}

function executable(name) {
  const suffixes = windows
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
      .filter(suffix => /^\.(com|exe|bat|cmd)$/i.test(suffix))
    : [''];
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const file = path.resolve(directory.replace(/^"(.*)"$/, '$1'), name + suffix);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (!windows) fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // Check the next PATH entry.
      }
    }
  }
  return null;
}

function invocation(file, args) {
  if (!windows || !/\.(?:cmd|bat)$/i.test(file)) return { file, args };
  // cmd expands percent variables even within quotes. Reject values that cannot
  // travel literally through a batch shim and keep delayed expansion disabled.
  const words = [file, ...args];
  if (words.some(word => /[%"^&|<>\r\n]/.test(word))) {
    throw new UsageError('batch shim arguments cannot contain %, ", ^, &, |, <, > or newlines');
  }
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${words.map(word => `"${word}"`).join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

function killTree(child, onStopped) {
  if (!child.pid) return onStopped(false);
  if (windows) {
    const taskkill = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true });
    const fallback = () => {
      child.kill();
      onStopped(false);
    };
    const deadline = setTimeout(() => {
      killer.kill();
      fallback();
    }, 2000);
    killer.on('error', () => {
      clearTimeout(deadline);
      fallback();
    });
    killer.on('close', code => {
      clearTimeout(deadline);
      if (code !== 0) fallback();
      else onStopped(true);
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') {
      child.kill('SIGKILL');
      return onStopped(false);
    }
  }
  onStopped(true);
}

function runProcess(command, { cwd, input, timeout, env } = {}) {
  return new Promise(resolve => {
    const child = spawn(command.file, command.args, {
      cwd, env, detached: !windows, windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    let bytes = 0;
    let error;
    let timedOut = false;
    let overflow = false;
    let stopping = false;
    let treeStopped;
    const finish = code => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(stdout).toString('utf8'), code, timedOut, overflow, error, treeStopped });
    };
    const terminate = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      killTree(child, success => {
        treeStopped = success;
        child.unref();
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          stream?.unref?.();
          stream?.destroy();
        }
        finish(null);
      });
    };
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= 32 * 1024 * 1024) stdout.push(chunk);
      else if (!overflow) {
        overflow = true;
        terminate();
      }
    });
    child.stderr.resume();
    child.on('error', cause => { error = cause; });
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeout);
    child.on('close', code => {
      if (!stopping) finish(code);
    });
  });
}

async function probe(engine) {
  try {
    const file = executable(engine);
    if (!file) return unavailable();
    const result = await runProcess(invocation(file, ['--version']), { timeout: 4000 });
    if (result.code !== 0 || result.error || result.timedOut) return unavailable();
    return { available: true, version: result.stdout.trim().split(/\r?\n/)[0] || null };
  } catch {
    return unavailable();
  }
}

const cacheFile = config => path.join(paths.stateDir(config), 'engines.json');
const lockFile = config => path.join(paths.stateDir(config), 'engines.lock');

function releaseLock(file, token) {
  try {
    if (readOptional(file) === token) fs.unlinkSync(file);
  } catch {
    // A lock left behind can be reclaimed after 30 seconds.
  }
}

function claimLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const create = () => fs.writeFileSync(file, token, { flag: 'wx' });
  try {
    create();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const age = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (age !== undefined && Date.now() - age < lockLifetime) return null;
    try {
      if (age !== undefined && fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs === age) fs.unlinkSync(file);
      create();
    } catch (retryError) {
      if (['EEXIST', 'ENOENT'].includes(retryError.code)) return null;
      throw retryError;
    }
  }
  return token;
}

function cachedEngines(config) {
  try {
    const file = cacheFile(config);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!engines.every(engine => typeof data[engine]?.available === 'boolean'
      && (data[engine].version === null || typeof data[engine].version === 'string'))) return null;
    return { data: { codex: data.codex, grok: data.grok }, age: Date.now() - fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

async function detect(config) {
  const cached = cachedEngines(config);
  if (cached && cached.age < cacheLifetime) return cached.data;
  const entries = await Promise.all(engines.map(async engine => [engine, await probe(engine)]));
  const data = Object.fromEntries(entries);
  writeJson(cacheFile(config), data);
  return data;
}

function engineLine(config) {
  let cached = cachedEngines(config);
  if (!cached || cached.age >= cacheLifetime) {
    const file = lockFile(config);
    const token = claimLock(file);
    if (token) {
      const args = [__filename, 'detect', '--config-dir', config];
      const options = {
        env: { ...process.env, DLOOP_ENGINE_LOCK_TOKEN: token }, stdio: 'ignore', windowsHide: true,
      };
      try {
        const refreshed = cachedEngines(config);
        if (refreshed && refreshed.age < cacheLifetime) {
          cached = refreshed;
          releaseLock(file, token);
        } else if (!cached) {
          spawnSync(process.execPath, args, { ...options, timeout: 8000 });
          releaseLock(file, token);
          cached = cachedEngines(config);
        } else {
          const child = spawn(process.execPath, args, { ...options, detached: true });
          child.on('error', () => releaseLock(file, token));
          child.unref();
        }
      } catch (error) {
        releaseLock(file, token);
        throw error;
      }
    }
  }
  if (!cached) {
    return 'Engines: not checked yet (run `node "' + __filename.replace(/\\/g, '/') +
      '" detect --config-dir "' + config.replace(/\\/g, '/') + '"` for a reading)';
  }
  return 'Engines: ' + engines.map(engine => {
    const info = cached?.data[engine];
    const version = info?.version?.split(/\r?\n/)[0].slice(0, 120);
    return `${engine} ${info?.available ? version || 'version unknown' : 'unavailable'}`;
  }).join(', ');
}

function runOptions(args) {
  const options = {};
  const keys = ['engine', 'role', 'cwd', 'brief', 'out', 'model', 'effort', 'timeout-sec', 'web'];
  while (args.length) {
    const flag = args.shift();
    const key = flag.slice(2);
    if (!flag.startsWith('--') || !keys.includes(key) || Object.hasOwn(options, key)) {
      throw new UsageError(`invalid option: ${flag}`);
    }
    if (key === 'web') options.web = true;
    else {
      const value = args.shift();
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} requires a value`);
      options[key] = value;
    }
  }
  if (!engines.includes(options.engine)) throw new UsageError('--engine must be codex or grok');
  if (!['build', 'review', 'research'].includes(options.role)) {
    throw new UsageError('--role must be build, review or research');
  }
  if (options.engine === 'grok' && options.role === 'build') throw new UsageError('grok does not build');
  for (const key of ['cwd', 'brief', 'out']) {
    if (!paths.absolutePath(options[key]) || /[\r\n]/.test(options[key])) {
      throw new UsageError(`--${key} requires an absolute path`);
    }
  }
  const timeout = Number(options['timeout-sec'] ?? 1800) * 1000;
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 2147483647) {
    throw new UsageError('--timeout-sec must be a positive supported timeout');
  }
  const defaults = settings();
  options.model ??= defaults[`${options.engine}_model`];
  options.effort ??= options.engine === 'codex' ? defaults.codex_effort : '';
  return { ...options, timeout };
}

function engineArgs({ engine, role, cwd, brief, out, model, effort, web }) {
  const modelFlag = model ? ['-m', model] : [];
  if (engine === 'codex') {
    return [...(web ? ['--search'] : []), 'exec', ...modelFlag,
      ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      '--sandbox', role === 'build' ? 'workspace-write' : 'read-only',
      '--skip-git-repo-check', '-C', cwd, '-o', out, '-'];
  }
  // xAI exposes glob through list_dir.
  const tools = ['read_file', 'grep', 'list_dir'];
  if (web) tools.push('web_fetch', 'web_search');
  return ['--prompt-file', brief, '--cwd', cwd, '--output-format', 'json',
    '--permission-mode', 'plan', '--no-subagents', '--tools', tools.join(','), ...modelFlag,
    ...(effort ? ['--reasoning-effort', effort] : []),
    ...(web ? ['--allow', 'web_fetch', '--allow', 'web_search'] : ['--disable-web-search'])];
}

function grokResult(stdout) {
  try {
    const data = JSON.parse(stdout);
    if (typeof data?.result === 'string') return data.result;
  } catch {
    // Preserve plain output from CLI versions that do not return one JSON object.
  }
  return stdout;
}

function prepareOutput(brief, out) {
  if (!fs.statSync(brief).isFile()) throw new Error('brief must be a file');
  const current = fs.lstatSync(out, { throwIfNoEntry: false });
  if (!current) return;
  const input = fs.statSync(brief);
  if (!current.isFile() || (current.dev === input.dev && current.ino === input.ino)) {
    throw new Error('output must be a separate regular file');
  }
  fs.unlinkSync(out);
}

async function run(options) {
  const start = Date.now();
  const { engine, role, cwd, brief, out, timeout, web } = options;
  const report = (status, exit) => {
    process.stdout.write(`ENGINE ${engine} role=${role} status=${status} exit=${exit} ` +
      `secs=${((Date.now() - start) / 1000).toFixed(3)} out=${out}\n`);
    return status === 'ok' ? 0 : 1;
  };
  try {
    const file = executable(engine);
    if (!file) return report('unavailable', 127);
    const command = invocation(file, engineArgs(options));
    if (!fs.statSync(cwd).isDirectory()) throw new Error('cwd must be a directory');
    prepareOutput(brief, out);
    const input = engine === 'codex' ? fs.readFileSync(brief) : undefined;
    const env = engine === 'grok' && web ? { ...process.env, GROK_WEB_FETCH: '1' } : process.env;
    const result = await runProcess(command, { cwd, input, timeout, env });
    if (result.treeStopped === false) {
      process.stderr.write('ERROR: could not confirm that the engine process tree was terminated\n');
    }
    if (result.timedOut) return report('timeout', 124);
    if (result.error?.code === 'ENOENT') return report('unavailable', 127);
    if (result.error || result.overflow || result.code !== 0) return report('failed', result.code || 1);
    if (engine === 'grok') fs.writeFileSync(out, grokResult(result.stdout), { flag: 'wx' });
    const output = fs.lstatSync(out, { throwIfNoEntry: false });
    return report(output?.isFile() && output.size > 0 ? 'ok' : 'empty', 0);
  } catch (error) {
    process.stderr.write(`ERROR: ${error.message.replace(/[\r\n]/g, ' ')}\n`);
    const exit = error instanceof UsageError ? 2 : 1;
    report('failed', exit);
    return exit;
  }
}

async function main([verb, ...args]) {
  if (verb === 'detect') {
    if (args.length && (args.length !== 2 || args[0] !== '--config-dir' || !paths.absolutePath(args[1]))) {
      throw new UsageError('detect takes only --config-dir <abs>');
    }
    const config = args[1] || paths.configDir();
    const token = process.env.DLOOP_ENGINE_LOCK_TOKEN;
    const file = lockFile(config);
    if (token && readOptional(file) !== token) return 0;
    try {
      process.stdout.write(`${JSON.stringify(await detect(config))}\n`);
      return 0;
    } finally {
      if (token) releaseLock(file, token);
    }
  }
  if (verb === 'run') return run(runOptions(args));
  throw new UsageError('usage: dloop-engine.js detect [--config-dir <abs>] | run --engine <engine> --role <role> --cwd <abs> --brief <abs> --out <abs>');
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    process.stdout.write(`ERROR: ${error.message.replace(/[\r\n]/g, ' ')}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}

module.exports = { engineLine };
