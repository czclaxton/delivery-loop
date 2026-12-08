'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { fixture } = require('./test-fixture.test');

const script = path.join(__dirname, 'dloop-state.js');
const resolver = path.join(__dirname, 'lib', 'paths.js');

function helper(f, ...args) {
  return f.node(script, args);
}

function success(f, ...args) {
  const result = helper(f, ...args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

test('resolver prefers absolute environment, then transcript, then isolated home', t => {
  const f = fixture(t);
  const transcriptConfig = path.join(f.temporary, 'transcript profile');
  const transcript = path.join(transcriptConfig, 'projects', 'slug', 'session.jsonl');
  const code = `const paths = require(process.argv[1]);
    console.log(paths.configDir({ env: process.env, transcriptPath: process.argv[2] }));`;
  function resolved(config, transcriptPath) {
    return f.node('-e', [code, resolver, transcriptPath], { env: { ...f.env, CLAUDE_CONFIG_DIR: config } }).stdout.trim();
  }
  assert.equal(resolved(f.config, transcript), f.config);
  assert.equal(resolved('relative', transcript), transcriptConfig);
  assert.equal(resolved('', 'projects/slug/session.jsonl'), path.join(f.home, '.claude'));
  assert.equal(resolved('', 'C:\\profile\\projects\\slug\\session.jsonl'), 'C:\\profile');
  assert.equal(resolved('', '/projects/slug/session.jsonl'), '/');
});

test('paths, stamp and testing pointer respect overrides and do not read a home pointer', t => {
  const f = fixture(t);
  const config = path.join(f.temporary, 'override');
  const expectedKey = createHash('sha256').update(f.project.replaceAll('\\', '/').toLowerCase()).digest('hex').slice(0, 16);
  assert.deepEqual(success(f, '--config-dir', config, '--project', f.project, 'paths').split(/\r?\n/), [
    `config_dir=${config}`, `state_dir=${path.join(config, 'dloop')}`, `project_key=${expectedKey}`,
    `testing_pointer=${path.join(config, 'dloop-testing.md')}`,
  ]);
  f.env.CLAUDE_PLUGIN_OPTION_REVIEWER_MODEL = 'sonnet';
  f.env.CLAUDE_PLUGIN_OPTION_CODEX_EFFORT = 'invalid';
  const stamp = success(f, '--config-dir', config, 'stamp');
  assert.match(stamp, /^dloop_version=0\.2\.0\nplugin_commit=(?:[0-9a-f]+|unknown)\n/);
  assert.deepEqual(JSON.parse(stamp.split('settings=')[1]),
    { reviewer_model: 'sonnet', engines: 'auto', codex_model: '', codex_effort: 'medium', grok_model: '' });
  fs.mkdirSync(path.join(f.home, '.claude'));
  fs.writeFileSync(path.join(f.home, '.claude', 'dloop-testing.md'), path.join(f.project, 'lessons.md'));
  assert.equal(success(f, '--config-dir', config, 'testing-status'), 'testing=off');
  fs.mkdirSync(config);
  const pointer = path.join(config, 'dloop-testing.md');
  fs.writeFileSync(pointer, '\nrelative.md\n');
  assert.equal(success(f, '--config-dir', config, 'testing-status'), 'testing=on lessons=relative.md valid=no');
  const lessons = path.join(f.project, 'lessons.md');
  fs.writeFileSync(pointer, '\n' + lessons + '\nignored line\n');
  assert.equal(success(f, '--config-dir', config, 'testing-status'), `testing=on lessons=${lessons} valid=yes`);
  assert.equal(helper(f, '--config-dir', 'relative', 'paths').status, 2);
});

test('Git facts contain names and local upstream counts, and worktree exclude is shared', t => {
  const f = fixture(t);
  assert.match(success(f, 'git-facts'), /inside_git=no/);
  assert.equal(success(f, 'exclude', 'PLAN.md'), 'not-git');
  const source = path.resolve(__dirname, '../..');
  f.env.GIT_CONFIG_COUNT = '1';
  f.env.GIT_CONFIG_KEY_0 = 'safe.directory';
  f.env.GIT_CONFIG_VALUE_0 = source.replaceAll('\\', '/');
  f.git(f.temporary, 'clone', '--no-local', source, f.project);
  const branch = f.git(f.project, 'branch', '--show-current');
  const facts = success(f, 'git-facts');
  assert.match(facts, /^GIT FACTS \(local refs, taken \d{4}-\d\d-\d\dT/);
  assert.ok(facts.includes(`current_branch=${branch}\n`));
  assert.ok(facts.includes(`local_branches=${branch}\nremotes=origin\nupstream=origin/${branch}\nahead=0\nbehind=0\n`));
  assert.ok(facts.endsWith('remote state not checked: use git ls-remote'));
  assert.ok(!facts.includes(source));
  const linked = path.join(f.temporary, 'linked');
  f.git(f.project, 'worktree', 'add', '--detach', linked, 'HEAD');
  assert.match(success(f, '--project', linked, 'exclude', 'RESUME-PROMPT.md'), /already=no$/);
  assert.match(success(f, 'exclude', 'RESUME-PROMPT.md'), /already=yes$/);
  assert.match(fs.readFileSync(path.join(f.project, '.git', 'info', 'exclude'), 'utf8'), /^\/RESUME-PROMPT\.md$/m);
  const sub = path.join(linked, 'nested');
  fs.mkdirSync(sub);
  assert.match(success(f, '--project', sub, 'exclude', 'Plan [draft].md'), /already=no$/);
  fs.writeFileSync(path.join(sub, 'Plan [draft].md'), 'private plan');
  assert.equal(f.git(linked, 'check-ignore', 'nested/Plan [draft].md'), 'nested/Plan [draft].md');
  assert.equal(helper(f, 'exclude', '../PLAN.md').status, 2);
});

test('mark-wrapped checks the note location, release header and mtime', t => {
  const f = fixture(t);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  assert.deepEqual([helper(f, ...args).status, helper(f, ...args).stdout.trim()], [1, 'ERROR: note missing']);
  fs.writeFileSync(note, ' \n');
  assert.equal(helper(f, ...args).stdout.trim(), 'ERROR: note empty');
  fs.writeFileSync(note, 'dloop 0.2.00 (unknown) · written now\nresume here');
  assert.equal(helper(f, ...args).stdout.trim(), 'ERROR: note must start with the running dloop version');
  const contents = 'dloop 0.2.0 (unknown) · written now\nresume here';
  const source = path.join(f.project, 'source.txt');
  fs.writeFileSync(source, contents);
  const badPath = helper(f, 'mark-wrapped', '--note', source);
  assert.equal(badPath.status, 1);
  assert.match(badPath.stdout, /ERROR: note must be the project-root RESUME-PROMPT\.md/);
  fs.writeFileSync(note, contents);
  const stale = new Date(Date.now() - 31 * 60 * 1000);
  fs.utimesSync(note, stale, stale);
  assert.equal(helper(f, ...args).stdout.trim(), 'ERROR: note stale');
  const tooFar = new Date(Date.now() + 3 * 60 * 1000);
  fs.utimesSync(note, tooFar, tooFar);
  assert.equal(helper(f, ...args).stdout.trim(), 'ERROR: note stale');
  const clockSkew = new Date(Date.now() + 60 * 1000);
  fs.utimesSync(note, clockSkew, clockSkew);
  const marker = success(f, ...args).slice('marked='.length);
  const data = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(data.project, f.project);
  assert.equal(data.note, note);
  assert.equal(data.dloop_version, '0.2.0');
  assert.ok(Math.abs(Date.parse(data.wrapped_up_at) - Date.now()) < 5000);
});

test('conditional JSON creation falls back to exclusive writing on a filesystem without hard links', t => {
  const f = fixture(t);
  const file = path.join(f.config, 'dloop', 'fallback.json');
  const code = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    fs.linkSync = () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); };
    const { writeJson } = require(process.argv[1]);
    writeJson(process.argv[2], { one: 1 }, { ifAbsent: true });
    assert.throws(() => writeJson(process.argv[2], { two: 2 }, { ifAbsent: true }), { code: 'EEXIST' });
  `;
  const result = f.node('-e', [code, path.resolve(__dirname, 'lib/state.js'), file]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { one: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['fallback.json']);
});

test('wrap-up instructions gate the success line on every receipt from the current run', () => {
  const command = fs.readFileSync(path.resolve(__dirname, '../commands/wrap-up.md'), 'utf8');
  assert.match(command, /^allowed-tools:.*\bAgent\b/m);
  assert.match(command, /If either command fails or its output is missing, leave the existing note and marker alone/);
  assert.match(command, /same `--config-dir "<absolute path>"` as the dloop helper/);
  const ending = command.split('## 6.')[1].split('**Wrapped up: run /clear now.**')[0];
  for (const requirement of [
    '`git-facts` and `stamp` succeeded', 'first line matches the stamp', '`exclude` printed `excluded=`',
    '`mark-wrapped` printed `marked=`', 'Any required handoff check ran', 'had no unresolved stop',
  ]) assert.ok(ending.includes(requirement), requirement);
});

test('setup and restore preserve conflicts, back up exact v1 relays and are retryable', t => {
  const f = fixture(t);
  const commands = path.join(f.config, 'commands');
  fs.mkdirSync(commands);
  const wrap = path.join(commands, 'wrap-up.md');
  const catchUp = path.join(commands, 'catch-up.md');
  const old = '---\r\ndescription:   alias for /claude-orchestrator:wrap-up\r\n---\r\n\r\nRun the /claude-orchestrator:wrap-up command now.\r\n';
  fs.writeFileSync(wrap, old);
  assert.equal(success(f, 'restore-v1-aliases'), 'wrap-up: no-backup\ncatch-up: no-backup');
  const lines = success(f, 'setup-aliases').split(/\r?\n/);
  assert.match(lines[0], /^wrap-up: migrated-from-v1 backup=/);
  assert.equal(fs.readFileSync(lines[0].split('backup=')[1], 'utf8'), old);
  assert.equal(lines[1], 'catch-up: created');
  assert.equal(success(f, 'setup-aliases'), 'wrap-up: kept-dloop\ncatch-up: kept-dloop');
  assert.equal(success(f, 'restore-v1-aliases'), 'wrap-up: restored\ncatch-up: no-backup');
  assert.equal(fs.readFileSync(wrap, 'utf8'), old);
  success(f, 'setup-aliases');
  fs.writeFileSync(wrap, 'Run something different here. Mentions /dloop:wrap-up.');
  fs.writeFileSync(catchUp, 'Another command');
  assert.equal(success(f, 'setup-aliases'), 'wrap-up: conflict-kept\ncatch-up: conflict-kept');
  assert.equal(success(f, 'restore-v1-aliases'), 'wrap-up: not-dloop-kept\ncatch-up: no-backup');
  assert.equal(fs.readFileSync(catchUp, 'utf8'), 'Another command');
});
