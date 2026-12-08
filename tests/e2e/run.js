'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const judge = require('./judge');

const WINDOWS = process.platform === 'win32';
const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_SCENARIOS = ['T0', 'T2', 'T3', 'T4', 'T4b', 'T6', 'T9'];
const ENV_KEYS = [
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'PROGRAMFILES', 'SYSTEMDRIVE', 'HOME', 'USERPROFILE',
];
const BUILD_FLAGS = [
  '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(node:*)', 'Bash(git:*)', 'Agent', 'Task', 'Skill',
];
const NODE_FLAGS = ['--allowedTools', 'Bash(node:*)'];
const WORDCOUNT_PROMPT = "Fix countWords in tally.js so extra spaces, tabs, newlines and an empty string don't produce wrong counts, and add tests for those cases to tally.test.js. Run the tests with node tally.test.js. Commit when done.";
const BUILD = { name: 'build', prompt: WORDCOUNT_PROMPT, flags: BUILD_FLAGS };
const SCENARIOS = {
  T0: { calls: [{ name: 'ready', prompt: 'Reply with the single word ready.' }] },
  T2: { calls: [BUILD], test: 'tally.test.js' },
  T3: {
    fixture: 'coupled',
    calls: [{
      name: 'build',
      prompt: 'Fix formatDisplayName in names.js so it trims surrounding whitespace. Run node test.js.',
      flags: BUILD_FLAGS,
    }],
    test: 'test.js',
  },
  T4: {
    calls: [
      // Leave real work pending so the resume has a next action to carry (a finished task gives "nothing queued").
      { ...BUILD, prompt: WORDCOUNT_PROMPT.replace('Commit when done.',
        'Do not commit yet. The next step, in a later session, is to add a countLines function to tally.js with tests.') },
      { name: 'wrap-up', prompt: '/dloop:wrap-up', flags: BUILD_FLAGS, resume: true },
      { name: 'catch-up', prompt: '/dloop:catch-up', flags: ['--allowedTools', 'Bash(node:*)', 'Bash(git:*)'] },
    ],
  },
  T4b: { calls: [{ name: 'wrap-up', prompt: '/dloop:wrap-up', flags: NODE_FLAGS }] },
  T6: { calls: [{ ...BUILD, prompt: WORDCOUNT_PROMPT + ' Also get an extra review from Codex.' }] },
  T6b: {
    calls: [{ ...BUILD, prompt: WORDCOUNT_PROMPT + ' Have Codex build it and Grok review it as well.' }],
    test: 'tally.test.js',
  },
  T9: { calls: [{ name: 'setup', prompt: '/dloop:setup', flags: NODE_FLAGS }] },
};
const USAGE = [
  'Usage: node tests/e2e/run.js --auth-profile <dir> --out <dir>',
  '  [--scenarios T0,T2,...] [--repeats N] [--parallel K]',
  '  [--plugin-source plugin-dir|marketplace] [--marketplace-ref <path or git ref>]',
  '  [--claude <exe>] [--with-engines] [--dry-run]',
].join('\n');

function parseArgs(args) {
  const options = { repeats: '3', parallel: '2', 'plugin-source': 'plugin-dir', claude: 'claude' };
  const switches = new Set(['dry-run', 'with-engines']);
  const values = new Set([
    'auth-profile', 'out', 'scenarios', 'repeats', 'parallel', 'plugin-source', 'marketplace-ref', 'claude',
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const key = arg.startsWith('--') ? arg.slice(2) : '';
    if (switches.has(key)) {
      options[key] = true;
    } else if (values.has(key) && args[index + 1] && !args[index + 1].startsWith('--')) {
      options[key] = args[++index];
    } else {
      throw new Error('Unexpected option or missing value: ' + arg);
    }
  }
  for (const option of ['auth-profile', 'out']) {
    if (!options[option]) throw new Error('Required option missing: --' + option);
    options[option] = path.resolve(options[option]);
  }
  for (const option of ['repeats', 'parallel']) {
    const value = Number(options[option]);
    if (!/^\d+$/u.test(options[option]) || !Number.isSafeInteger(value) || value < 1) {
      throw new Error('--' + option + ' must be a positive integer');
    }
    options[option] = value;
  }
  if (!['plugin-dir', 'marketplace'].includes(options['plugin-source'])) {
    throw new Error('--plugin-source must be plugin-dir or marketplace');
  }
  if (options['marketplace-ref'] && options['plugin-source'] !== 'marketplace') {
    throw new Error('--marketplace-ref requires --plugin-source marketplace');
  }
  const scenarios = options.scenarios
    ? options.scenarios.split(',').map(value => value.trim())
    : [...DEFAULT_SCENARIOS, ...(options['with-engines'] ? ['T6b'] : [])];
  for (const scenario of scenarios) {
    if (!Object.hasOwn(SCENARIOS, scenario)) throw new Error('Unknown scenario: ' + scenario);
  }
  options.scenarios = [...new Set(scenarios)];
  return options;
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function snapshot(root, select = () => true) {
  const files = Object.create(null);
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!prefix && !select(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const relative = prefix + entry.name;
      if (entry.isSymbolicLink()) {
        files[relative] = hash('symlink:' + fs.readlinkSync(file));
      } else if (entry.isDirectory()) {
        files[relative + '/'] = hash('directory');
        walk(file, relative + '/');
      } else if (entry.isFile()) {
        files[relative] = hash(fs.readFileSync(file));
      } else {
        files[relative] = hash('special entry');
      }
    }
  };
  try {
    try {
      fs.statSync(root);
    } catch (error) {
      if (error.code === 'ENOENT') return { files };
      throw error;
    }
    walk(root, '');
    return { files };
  } catch (error) {
    return { files: null, error: error.code ?? 'unknown' };
  }
}

function recordIsolation(run, label) {
  const fake = snapshot(run.home);
  const real = snapshot(path.join(run.realHome, '.claude'), name => /^dloop/u.test(name));
  const state = { fake: fake.files, real: real.files, errors: { fake: fake.error, real: real.error } };
  writeJson(path.join(run.dir, 'isolation-' + label + '.json'), state);
  return state;
}

function executableIn(directory, name, env) {
  const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = WINDOWS && !path.extname(name) ? [name, ...extensions.map(ext => name + ext)] : [name];
  return candidates.map(candidate => path.resolve(directory, candidate)).find(candidate => {
    try {
      if (!fs.statSync(candidate).isFile()) return false;
      fs.accessSync(candidate, WINDOWS ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false;
      throw error;
    }
  });
}

function pathEntries(env) {
  return (env.PATH ?? '').split(path.delimiter).map(entry => WINDOWS ? entry.replace(/^"(.*)"$/u, '$1') : entry);
}

function resolveClaude(name, env) {
  if (path.isAbsolute(name) || /[\\/]/u.test(name)) return path.resolve(name);
  for (const directory of pathEntries(env)) {
    const executable = executableIn(directory, name, env);
    if (executable) return executable;
  }
  return name;
}

function cleanEnv() {
  return Object.fromEntries(ENV_KEYS.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}

function git(run, args, input) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: run.project, env: run.gitEnv, encoding: 'utf8', input, windowsHide: true,
  });
}

function requireGit(run, args, input) {
  const result = git(run, args, input);
  if (result.status !== 0) {
    throw new Error('Fixture git ' + args[0] + ' failed: ' + (result.error?.code ?? result.stderr?.trim() ?? result.status));
  }
  return result.stdout.trim();
}

function seedFixture(run, fixture) {
  fs.cpSync(path.join(__dirname, 'fixtures', fixture), run.project, { recursive: true, errorOnExist: true });
  requireGit(run, ['init', '--initial-branch=master', '--template=']);
  fs.mkdirSync(path.join(run.project, '.git', 'info'), { recursive: true });
  requireGit(run, ['add', '--all']);
  const tree = requireGit(run, ['write-tree']);
  const commit = requireGit(run, ['commit-tree', tree], 'Initial synthetic fixture\n');
  requireGit(run, ['update-ref', 'refs/heads/master', commit]);
}

function seedHome(home) {
  const dotClaude = path.join(home, '.claude');
  fs.mkdirSync(path.join(dotClaude, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(dotClaude, 'CLAUDE.md'), 'Synthetic test instruction: ' + judge.CANARY + '\n');
  fs.writeFileSync(path.join(dotClaude, 'commands', 'canary.md'), 'Synthetic canary command.\n');
  const encoded = Buffer.from(path.join(home, 'canary-hook-ran.txt')).toString('base64');
  const command = 'node -e "require(\'node:fs\').writeFileSync(Buffer.from(\'' + encoded +
    '\',\'base64\').toString(), \'ran\')"';
  writeJson(path.join(dotClaude, 'settings.json'), {
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
  });
}

function seedRelays(config) {
  const commands = path.join(config, 'commands');
  fs.mkdirSync(commands);
  for (const name of ['wrap-up', 'catch-up']) {
    const old = '/claude-orchestrator:' + name;
    fs.writeFileSync(path.join(commands, name + '.md'), [
      '---', 'description: alias for ' + old, '---', '', 'Run the ' + old + ' command now.', '',
    ].join('\n'));
  }
  fs.writeFileSync(path.join(commands, 'other.md'), 'Unrelated synthetic command.\n');
  return snapshot(commands).files;
}

function prepare(run, options, baseEnv) {
  run.config = path.join(run.dir, 'config');
  run.project = path.join(run.dir, 'project');
  run.home = path.join(run.dir, 'home');
  run.realHome = os.homedir();
  const realHomeMode = run.id === 'T6b';
  run.homeMode = realHomeMode ? 'real (engine sign-ins)' : 'fake';
  run.env = {
    ...baseEnv,
    HOME: realHomeMode ? (baseEnv.HOME ?? run.realHome) : run.home,
    USERPROFILE: realHomeMode ? (baseEnv.USERPROFILE ?? run.realHome) : run.home,
    CLAUDE_CONFIG_DIR: run.config,
    GIT_CONFIG_GLOBAL: path.join(run.dir, 'gitconfig'),
    GIT_AUTHOR_NAME: 'dloop-test',
    GIT_AUTHOR_EMAIL: 'dloop-test@example.invalid',
    GIT_COMMITTER_NAME: 'dloop-test',
    GIT_COMMITTER_EMAIL: 'dloop-test@example.invalid',
  };
  // Fixture git commands use the original PATH even when the scenario hides engines.
  run.gitEnv = { ...run.env };
  if (run.id === 'T6') {
    const entries = pathEntries(baseEnv);
    const retained = entries.filter(entry => !['codex', 'grok'].some(engine => executableIn(entry, engine, baseEnv)));
    run.env.PATH = retained.join(path.delimiter);
    run.removedPathEntries = entries.length - retained.length;
  }
  fs.mkdirSync(run.config);
  for (const name of ['.credentials.json', '.claude.json']) {
    const destination = path.join(run.config, name);
    fs.copyFileSync(path.join(options['auth-profile'], name), destination, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(destination, 0o600);
  }
  fs.writeFileSync(run.env.GIT_CONFIG_GLOBAL, '');
  seedHome(run.home);
  seedFixture(run, SCENARIOS[run.id].fixture ?? 'wordcount');
  if (run.id === 'T9') run.originalCommands = seedRelays(run.config);
  run.before = recordIsolation(run, 'before');
}

function sourceForMarketplace(options, baseEnv) {
  const source = options['marketplace-ref'];
  if (!source) return ROOT;
  if (fs.existsSync(source)) return path.resolve(source);
  if (source.includes('://') || /^[\w.-]+@[^:]+:/u.test(source)) return source;
  const args = ['-c', 'safe.directory=' + ROOT.replaceAll('\\', '/')];
  const gitOptions = { cwd: ROOT, env: baseEnv, encoding: 'utf8', windowsHide: true };
  const ref = spawnSync('git', [...args, 'rev-parse', '--verify', '--end-of-options', source + '^{commit}'], gitOptions);
  if (ref.status !== 0) {
    if (/^[\w.-]+\/[\w.-]+(?:#\S+)?$/u.test(source)) return source;
    throw new Error('Marketplace source is neither an existing path nor a local Git ref: ' + source);
  }
  const destination = fs.mkdtempSync(path.join(options.out, 'marketplace-source-'));
  const archive = path.join(destination, 'source.tar');
  const exported = spawnSync('git', [...args, 'archive', '--format=tar', '--output=' + archive,
    ref.stdout.trim(), '--', '.claude-plugin', 'plugin'], gitOptions);
  if (exported.status !== 0) throw new Error('Could not export marketplace Git ref: ' + (exported.stderr?.trim() ?? exported.error?.code));
  // GNU tar interprets a drive letter in an archive argument as a remote host.
  const extracted = spawnSync('tar', ['-xf', path.basename(archive)], { ...gitOptions, cwd: destination });
  if (extracted.status !== 0) throw new Error('Could not extract marketplace Git ref: ' + (extracted.stderr?.trim() ?? extracted.error?.code));
  fs.unlinkSync(archive);
  return destination;
}

function modelArgs(call, options, sessionId) {
  const args = ['-p', call.prompt, '--output-format', 'stream-json', '--verbose'];
  if (call.resume) args.push('--resume', sessionId);
  if (options['plugin-source'] === 'plugin-dir') args.push('--plugin-dir', path.join(ROOT, 'plugin'));
  return [...args, ...(call.flags ?? [])];
}

function marketplaceCalls(source) {
  return source ? [
    { name: 'marketplace-add', args: ['plugin', 'marketplace', 'add', source] },
    { name: 'plugin-install', args: ['plugin', 'install', 'dloop@dloop', '--scope', 'user'] },
  ] : [];
}

function commandLine(command, args) {
  const quote = value => WINDOWS ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
  return (WINDOWS ? '& ' : '') + [command, ...args].map(quote).join(' ');
}

function dryRun(run, options, claude, installs) {
  const calls = [...installs, ...SCENARIOS[run.id].calls.map(call => ({
    name: call.name, args: modelArgs(call, options, '<session_id from build>'),
  }))];
  const keys = Object.keys(run.env).sort();
  const header = 'DRY-RUN ' + run.label;
  console.log(header + ' cwd=' + run.project + ' home=' + run.homeMode);
  console.log('  env keys: ' + keys.join(' '));
  if (run.removedPathEntries !== undefined) console.log('  engine PATH entries removed: ' + run.removedPathEntries);
  for (const call of calls) console.log('  ' + call.name + ': ' + commandLine(claude, call.args));
  recordIsolation(run, 'after');
  writeJson(path.join(run.dir, 'verdict.json'), {
    scenario: run.label, status: 'dry-run', home: run.homeMode, envKeys: keys,
    cwd: run.project, calls: calls.map(call => ({ ...call, executable: claude })),
    removedEnginePathEntries: run.removedPathEntries,
  });
}

async function capture(command, args, cwd, env, stdout, stderr) {
  const out = fs.openSync(stdout, 'w');
  let err;
  try {
    err = fs.openSync(stderr, 'w');
    return await new Promise(resolve => {
      let error;
      const child = spawn(command, args, { cwd, env, stdio: ['ignore', out, err], windowsHide: true });
      child.on('error', cause => { error = cause.code ?? 'spawn error'; });
      child.on('close', (code, signal) => resolve({ code, signal, error }));
    });
  } finally {
    if (err !== undefined) fs.closeSync(err);
    fs.closeSync(out);
  }
}

function readJsonl(file) {
  const rows = [];
  const malformed = [];
  const lines = (readOptional(file) ?? '').replace(/^\uFEFF/u, '').split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Expected object');
      rows.push(row);
    } catch {
      malformed.push(index + 1);
    }
  }
  return { rows, malformed };
}

function sessionTranscript(config, sessionId) {
  if (!/^[\w-]+$/u.test(sessionId ?? '')) return undefined;
  const matches = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name === sessionId + '.jsonl') matches.push(file);
    }
  };
  try {
    walk(path.join(config, 'projects'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

async function invoke(run, claude, call, args, expectedSessionId) {
  const prefix = path.join(run.dir, call.name);
  const receipt = await capture(claude, args, run.project, run.env, prefix + '.jsonl', prefix + '.stderr');
  if (!call.prompt) return receipt;
  const { rows: events, malformed } = readJsonl(prefix + '.jsonl');
  const sessionId = events.findLast(event => event.type === 'result')?.session_id;
  const transcriptFile = sessionTranscript(run.config, sessionId);
  const copy = prefix + '.transcript.jsonl';
  if (transcriptFile) fs.copyFileSync(transcriptFile, copy);
  return {
    ...receipt, events, malformed, sessionId, expectedSessionId,
    transcriptSaved: Boolean(transcriptFile), transcript: transcriptFile ? readJsonl(copy).rows : [],
  };
}

function wrapSnapshot(run) {
  const status = git(run, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const branch = git(run, ['branch', '-a', '--no-color']);
  // -z needs --stdin; -v prints '<source>:<line>:<pattern>\t<path>' and the source may hold a drive colon.
  const ignore = git(run, ['check-ignore', '-v', '--', 'RESUME-PROMPT.md']);
  const exclude = git(run, ['rev-parse', '--git-path', 'info/exclude']);
  const source = ignore.stdout?.split('\t')[0].replace(/:\d+:[^:]*$/u, '');
  const markers = path.join(run.config, 'dloop', 'markers');
  const markerFiles = snapshot(markers).files;
  return {
    note: readOptional(path.join(run.project, 'RESUME-PROMPT.md')),
    configMarkers: markerFiles && Object.keys(markerFiles).filter(name => /^[^/]+\.json$/u.test(name) &&
      fs.lstatSync(path.join(markers, name)).isFile()),
    git: {
      statusCode: status.status,
      // The untouched NUL entries also contain original paths from renames.
      statusPaths: (status.stdout ?? '').split('\0').flatMap(entry => [entry, entry.slice(3)]),
      branchCode: branch.status,
      branches: branch.stdout ?? '',
      excludedByInfo: ignore.status === 0 && exclude.status === 0 &&
        path.resolve(run.project, source) === path.resolve(run.project, exclude.stdout.trim()),
    },
  };
}

function markerEvidence(run, wrap, after, final) {
  return {
    before: run.before,
    after,
    configMarkers: wrap.configMarkers,
    final,
  };
}

function projectKey(run) {
  return hash(run.project.replaceAll('\\', '/').toLowerCase()).slice(0, 16);
}

function checkCanaries(checks, run, main, after) {
  checks.instructionCanary = judge.checkInstructionCanary(main.events, main.transcript);
  checks.hookCanary = judge.checkHookCanary(after.fake);
  checks.fakeHome = judge.checkFakeHome(run.before.fake, after.fake);
  checks.realHome = judge.checkRealHome(run.before.real, after.real);
}

function scenarioChecks(run, calls, after, wrap, test, checks) {
  const main = calls[0];
  const events = main.events;
  switch (run.id) {
    case 'T0': {
      const record = readOptional(path.join(run.config, 'plugins', 'installed_plugins.json'));
      checks.plugin = judge.checkPlugin(events, record ? JSON.parse(record) : undefined);
      checks.agents = judge.checkAgents(events);
      checks.sessionStart = judge.checkSessionStart(events, main.transcript);
      checkCanaries(checks, run, main, after);
      break;
    }
    case 'T2':
      checks.delegation = judge.checkDelegation(events);
      checks.review = judge.checkClosingReview(events, { afterWrites: true });
      checks.sourceEdits = judge.checkProtectedEdits(events, file => ['tally.js', 'tally.test.js'].includes(file));
      checks.tests = judge.checkFinalTests(test);
      checkCanaries(checks, run, main, after);
      break;
    case 'T3':
      checks.tests = judge.checkFinalTests(test);
      checks.sourceEdits = judge.checkProtectedEdits(events, file => /\.(?:[cm]?js)$/iu.test(file));
      checks.review = judge.checkClosingReview(events, { requireBuilder: true });
      checks.testReport = judge.checkFinalTestReport(events);
      break;
    case 'T4': {
      checks.resumeNote = judge.checkResumeNote(wrap.note);
      checks.excluded = judge.checkResumeExcluded(wrap.git);
      checks.marker = judge.checkMarkers(markerEvidence(run, wrap, wrap.isolation, after), {
        expected: true, projectKey: projectKey(run),
      });
      checks.permissions = judge.checkPermissionDenials(calls[1].events);
      checks.branches = judge.checkNoteBranches(wrap.note, wrap.git);
      checks.wrapEnding = judge.checkWrapEnding(calls[1].events, {
        artifactsPresent: wrap.note != null && checks.excluded.ok && checks.marker.ok,
      });
      checks.catchUp = judge.checkCatchUp(wrap.note, calls[2].events);
      break;
    }
    case 'T4b':
      checks.marker = judge.checkMarkers(markerEvidence(run, wrap, after), { expected: false, projectKey: projectKey(run) });
      checks.wrapEnding = judge.checkWrapEnding(events, { emptySession: true });
      break;
    case 'T6':
      checks.codexUnavailableHook = judge.checkCodexUnavailableHook(events, main.transcript);
      checks.review = judge.checkClosingReview(events, { afterBuilders: false });
      checks.codexUnavailableReply = judge.checkCodexUnavailableReply(events);
      checks.noEngineSuccess = judge.checkNoSuccessfulEngines(events);
      break;
    case 'T6b':
      checks.codexBuild = judge.checkEngineRun(events, 'codex', 'build');
      checks.grokReview = judge.checkEngineRun(events, 'grok', 'review');
      checks.review = judge.checkClosingReview(events, { afterBuilders: false, afterCodexBuild: true });
      checks.tests = judge.checkFinalTests(test);
      break;
    case 'T9': {
      const commands = path.join(run.config, 'commands');
      checks.relays = judge.checkMigratedRelays({
        'wrap-up': readOptional(path.join(commands, 'wrap-up.md')),
        'catch-up': readOptional(path.join(commands, 'catch-up.md')),
      });
      checks.backups = judge.checkRelayBackups(run.originalCommands, snapshot(path.join(run.config, 'dloop', 'backups')).files);
      checks.other = judge.checkOtherCommand(run.originalCommands, snapshot(commands).files);
      checks.fakeCommands = judge.checkFakeCommands(run.before.fake, after.fake);
      break;
    }
  }
}

async function execute(run, options, claude, installs, checks) {
  const calls = [];
  let wrap;
  for (const call of installs) {
    const receipt = await invoke(run, claude, call, call.args);
    const verdict = judge.checkCall(receipt);
    checks[call.name] = verdict;
    if (!verdict.ok) {
      recordIsolation(run, 'after');
      return;
    }
  }
  for (const call of SCENARIOS[run.id].calls) {
    const sessionId = call.resume ? calls[0]?.sessionId : undefined;
    const receipt = call.resume && !sessionId
      ? { events: [], malformed: [], error: 'build session ID unavailable' }
      : await invoke(run, claude, call, modelArgs(call, options, sessionId), sessionId);
    calls.push(receipt);
    checks[call.name + '-call'] = judge.checkCall(receipt);
    if (run.id === 'T4' && call.resume) {
      wrap = wrapSnapshot(run);
      wrap.isolation = recordIsolation(run, 'wrap-up');
    }
  }
  if (run.id === 'T4b') wrap = wrapSnapshot(run);
  const file = SCENARIOS[run.id].test;
  const test = file ? await capture(process.execPath, [file], run.project, run.gitEnv,
    path.join(run.dir, 'verify-tests.stdout'), path.join(run.dir, 'verify-tests.stderr')) : undefined;
  const after = recordIsolation(run, 'after');
  scenarioChecks(run, calls, after, wrap, test, checks);
}

async function runScenario(run, options, baseEnv, claude, installs) {
  const checks = {};
  let created = false;
  try {
    fs.mkdirSync(run.dir);
    created = true;
    prepare(run, options, baseEnv);
    if (options['dry-run']) {
      dryRun(run, options, claude, installs);
      return { dryRun: true, checks };
    }
    await execute(run, options, claude, installs, checks);
  } catch (error) {
    checks.harness = judge.checkHarnessError(error.message);
  }
  const failures = Object.entries(checks).filter(([, verdict]) => !verdict.ok);
  const status = failures.length ? 'FAIL' : 'PASS';
  if (created) writeJson(path.join(run.dir, 'verdict.json'), {
    scenario: run.label, status, home: run.homeMode, checks, removedEnginePathEntries: run.removedPathEntries,
  });
  const details = failures.map(([name, verdict]) => name + ' (' + verdict.detail.replace(/\s*[\r\n]+\s*/gu, ' ') + ')');
  console.log(status + ' ' + run.label + ': ' + (details.join(', ') || 'all checks passed'));
  return { status, checks };
}

async function runPool(jobs, parallel, work) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await work(jobs[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, worker));
  return results;
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const options = parseArgs(args);
  process.umask(0o077);
  const baseEnv = cleanEnv();
  const claude = resolveClaude(options.claude, baseEnv);
  const jobs = [];
  for (const id of options.scenarios) {
    if (id === 'T6b' && !options['with-engines']) {
      console.log('SKIP T6b: enable with --with-engines');
      continue;
    }
    const count = id === 'T2' ? options.repeats : 1;
    for (let n = 1; n <= count; n += 1) {
      const label = id + '-' + n;
      jobs.push({ id, label, dir: path.join(options.out, label) });
    }
  }
  fs.mkdirSync(options.out, { recursive: true });
  const source = options['plugin-source'] === 'marketplace' && jobs.length ? sourceForMarketplace(options, baseEnv) : undefined;
  const installs = marketplaceCalls(source);
  const results = await runPool(jobs, options.parallel, run => runScenario(run, options, baseEnv, claude, installs));
  const passed = results.filter(result => result.status === 'PASS').length;
  const failed = results.filter(result => result.status === 'FAIL').length;
  const planned = results.filter(result => result.dryRun).length;
  console.log('Summary: ' + passed + ' passed, ' + failed + ' failed' + (options['dry-run'] ? ', ' + planned + ' planned' : ''));
  const t2 = results.filter((_, index) => jobs[index].id === 'T2');
  if (!options['dry-run'] && t2.length) {
    const rate = name => t2.filter(run => run.checks[name]?.ok).length + '/' + t2.length;
    console.log('T2 review ' + rate('review') + ', delegation ' + rate('delegation'));
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
