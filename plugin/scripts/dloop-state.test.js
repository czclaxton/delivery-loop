'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { fixture } = require('./test-fixture.test');

const script = path.join(__dirname, 'dloop-state.js');
const resolver = path.join(__dirname, 'lib', 'paths.js');
const manifest = require('../.claude-plugin/plugin.json');

function helper(f, ...args) {
  return f.node(script, args);
}

function success(f, ...args) {
  const result = helper(f, ...args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function runningCommit(f) {
  return /^plugin_commit=(.+)$/m.exec(success(f, 'stamp'))[1];
}

function noteContents(commit, { written = new Date(), facts = '' } = {}) {
  return `dloop ${manifest.version} (${commit}) · written ${written.toISOString()}\nresume here\n${facts}`;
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
  assert.match(stamp, /(?:^|\n)written_utc=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z(?:\n|$)/);
  assert.deepEqual(JSON.parse(stamp.split('settings=')[1].split('\n')[0]),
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
  assert.ok(facts.includes(`local_branches=${branch}\nremotes=origin\nupstream=origin/${branch}\ndefault_branch=${branch}\nahead=0\nbehind=0\n`));
  assert.ok(facts.endsWith('remote state not checked: use git ls-remote'));
  assert.ok(!facts.includes(source));
  const linked = path.join(f.temporary, 'linked');
  f.git(f.project, 'worktree', 'add', '--detach', linked, 'HEAD');
  const detachedFacts = success(f, '--project', linked, 'git-facts');
  assert.match(detachedFacts, /^current_branch=none$/m);
  const detachedNote = path.join(linked, 'RESUME-PROMPT.md');
  fs.writeFileSync(detachedNote, noteContents(runningCommit(f), { facts: detachedFacts }));
  assert.match(success(f, '--project', linked, 'mark-wrapped', '--note', detachedNote), /^marked=/);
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

test('mark-wrapped requires a root note with the running version and two fresh timestamps', t => {
  const f = fixture(t);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  const commit = runningCommit(f);
  function refusal(expected, invocation = args) {
    const result = helper(f, ...invocation);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), 'ERROR: ' + expected);
    assert.ok(!fs.existsSync(path.join(f.config, 'dloop', 'markers')));
  }
  refusal('note missing');
  fs.writeFileSync(note, ' \n');
  refusal('note empty');
  fs.writeFileSync(note, noteContents(commit).replace(manifest.version, manifest.version + '0'));
  refusal('note must start with the running dloop version');
  fs.writeFileSync(note, noteContents('wrong-commit'));
  refusal('note must contain the running dloop commit');
  fs.writeFileSync(note, `dloop ${manifest.version} (${commit}) · written now\nresume here`);
  refusal('note must have a written timestamp in ISO UTC');
  fs.writeFileSync(note, `dloop ${manifest.version} (${commit}) · written 2026-02-30T10:00:00Z\nresume here`);
  refusal('note must have a written timestamp in ISO UTC');
  const subdir = path.join(f.project, 'nested');
  fs.mkdirSync(subdir);
  const nested = path.join(subdir, 'RESUME-PROMPT.md');
  fs.writeFileSync(nested, noteContents(commit));
  refusal('note must be the project-root RESUME-PROMPT.md', ['mark-wrapped', '--note', nested]);
  const stale = new Date(Date.now() - 16 * 60 * 1000);
  const future = new Date(Date.now() + 3 * 60 * 1000);
  for (const written of [stale, future]) {
    fs.writeFileSync(note, noteContents(commit, { written }));
    refusal('note written timestamp is stale');
  }
  fs.writeFileSync(note, noteContents(commit));
  for (const mtime of [stale, future]) {
    fs.utimesSync(note, mtime, mtime);
    refusal('note stale');
  }
  const clockSkew = new Date(Date.now() + 60 * 1000);
  fs.writeFileSync(note, noteContents(commit, { written: clockSkew }));
  fs.utimesSync(note, clockSkew, clockSkew);
  assert.match(success(f, ...args), /^marked=/);
});

test('mark-wrapped requires every exact key=value line from fresh Git facts', t => {
  const f = fixture(t);
  f.git(f.project, 'init', '--initial-branch=main');
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  const commit = runningCommit(f);
  assert.match(success(f, 'git-facts'), /^current_branch=main$/m);
  f.git(f.project, 'symbolic-ref', 'HEAD', 'refs/heads/topic,one');
  const facts = success(f, 'git-facts');
  function refusal(alteredFacts, missing) {
    fs.writeFileSync(note, noteContents(commit, { facts: alteredFacts }));
    const result = helper(f, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), `ERROR: note must contain the ${missing} line from git-facts`);
    assert.ok(!fs.existsSync(path.join(f.config, 'dloop', 'markers')));
  }
  for (const branch of ['main', 'topic,one-extra', 'topic,one ']) {
    refusal(facts.replace('current_branch=topic,one', `current_branch=${branch}`), 'current_branch');
  }
  for (const line of facts.split('\n').filter(line => line.includes('='))) {
    refusal(facts.replace(`${line}\n`, ''), line.split('=')[0]);
  }
  fs.writeFileSync(note, noteContents(commit, { facts }).replaceAll('\n', '\r\n'));
  assert.match(success(f, ...args), /^marked=/);
});

test('mark-wrapped refuses invented branches in a master-only repository', t => {
  const f = fixture(t);
  f.git(f.project, 'init', '--initial-branch=master');
  f.git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', 'Fixture');
  const facts = success(f, 'git-facts');
  assert.match(facts, /^upstream=none\ndefault_branch=unknown \(no remote HEAD\)$/m);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  const contents = noteContents(runningCommit(f), { facts });
  for (const claim of [
    'The current branch is `master`, and the main branch is `main` (it does not exist locally).',
    'Branch named **"main"**.', 'Branch: `main`;', 'On branch **`main`**.',
    '`current_branch=main`', '`local_branches=master, main`', '`current_branch=master` `default_branch=main`',
  ]) {
    fs.writeFileSync(note, `${contents}\n${claim}\n`);
    const result = helper(f, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), 'ERROR: note names branch main that git does not have');
    assert.ok(!fs.existsSync(path.join(f.config, 'dloop', 'markers')));
  }
  fs.writeFileSync(note, `${contents}\nThe current branch is \`master\`. The default branch is unknown. Tests ran on Windows.\n`);
  assert.match(success(f, ...args), /^marked=/);
});

test('mark-wrapped accepts prose "on <word>" and still refuses explicit missing branches', t => {
  const f = fixture(t);
  f.git(f.project, 'init', '--initial-branch=master');
  f.git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', 'Fixture');
  const facts = success(f, 'git-facts');
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  const contents = noteContents(runningCommit(f), { facts });
  const prose = [
    'Give detail only on request.', 'Spend on write, not on read.', 'The potion heals on full max HP.',
    'Leave shadow mode on "about to play" until the next run.', 'Shadow mode on **`about`** stays.',
    // Accepted trade-off: a bare "on X" is never a branch claim, even for a missing branch name.
    'Work is on `main`.',
  ];
  fs.writeFileSync(note, `${contents}\n${prose.join('\n')}\n`);
  assert.match(success(f, ...args), /^marked=/);
  function refused(text, message) {
    fs.writeFileSync(note, text);
    const result = helper(f, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), `ERROR: ${message}`);
  }
  for (const claim of ['Work continues on branch feature/x.', 'Work continues on branch `feature/x`.']) {
    refused(`${contents}\n${claim}\n`, 'note names branch feature/x that git does not have');
  }
  refused(contents.replace('current_branch=master', 'current_branch=feature/x'),
    'note must contain the current_branch line from git-facts');
  refused(`${contents}\ncurrent_branch=feature/x\n`, 'note names branch feature/x that git does not have');
});

test('git-facts and mark-wrapped use the first remote HEAD and tracking refs', t => {
  const f = fixture(t);
  const remote = path.join(f.temporary, 'bare');
  f.git(f.temporary, 'init', '--bare', '--initial-branch=trunk', remote);
  f.git(f.project, 'init', '--initial-branch=master');
  f.git(f.project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', 'Fixture');
  f.git(f.project, 'remote', 'add', 'origin', remote);
  f.git(f.project, 'push', 'origin', 'master:trunk');
  f.git(f.project, 'remote', 'set-head', 'origin', '--auto');
  f.git(f.project, 'remote', 'add', 'team.dev', remote);
  const facts = success(f, 'git-facts');
  assert.match(facts, /^upstream=none\ndefault_branch=trunk$/m);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  const args = ['mark-wrapped', '--note', note];
  const contents = noteContents(runningCommit(f), { facts });
  fs.writeFileSync(note, `${contents}\nCompare against **\`team.dev/missing\`**.\n`);
  const result = helper(f, ...args);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim(), 'ERROR: note names branch team.dev/missing that git does not have');
  fs.writeFileSync(note, `${contents}\nThe default branch is \`trunk\`. Compare against \`origin/trunk\`.\n`);
  assert.match(success(f, ...args), /^marked=/);
});

test('unmark followed by failed git-facts leaves the previous note and clears only this marker', t => {
  const f = fixture(t);
  const commit = runningCommit(f);
  const written = new Date(Date.now() - 5 * 60 * 1000);
  const contents = noteContents(commit, { written, facts: success(f, 'git-facts') });
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  fs.writeFileSync(note, contents);
  fs.utimesSync(note, written, written);
  const marker = success(f, 'mark-wrapped', '--note', note).slice('marked='.length);
  const other = path.join(f.temporary, 'other project');
  fs.mkdirSync(other);
  const otherNote = path.join(other, 'RESUME-PROMPT.md');
  fs.writeFileSync(otherNote, contents);
  const otherMarker = success(f, '--project', other, 'mark-wrapped', '--note', otherNote).slice('marked='.length);

  assert.equal(success(f, 'unmark'), `unmarked=${marker}`);
  const fakeGit = path.join(f.temporary, 'fail-git.js');
  fs.writeFileSync(fakeGit, `require('node:child_process').spawnSync = () =>
    ({ error: new Error('fixture Git failed') });\n`);
  const failure = f.node('--require', [fakeGit, script, 'git-facts']);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout.trim(), 'ERROR: fixture Git failed');
  assert.ok(!fs.existsSync(marker));
  assert.ok(fs.existsSync(otherMarker));
  assert.equal(success(f, 'unmark'), 'none');
  assert.equal(fs.readFileSync(note, 'utf8'), contents);
});

test('an offline wrap-up run succeeds outside Git when exclude prints not-git', t => {
  const f = fixture(t);
  const note = path.join(f.project, 'RESUME-PROMPT.md');
  assert.equal(success(f, 'unmark'), 'none');
  const facts = success(f, 'git-facts');
  assert.match(facts, /^inside_git=no$/m);
  fs.writeFileSync(note, noteContents(runningCommit(f), { facts }));
  assert.equal(success(f, 'exclude', 'RESUME-PROMPT.md'), 'not-git');
  const args = ['mark-wrapped', '--note', note];
  const marker = success(f, ...args).slice('marked='.length);
  const data = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(data.project, f.project);
  assert.equal(data.note, note);
  assert.equal(data.dloop_version, '0.2.0');
  assert.ok(Math.abs(Date.parse(data.wrapped_up_at) - Date.now()) < 5000);
});

test('wrap-up instructions unmark first, collect facts before writing, check the note and mark last', () => {
  const command = fs.readFileSync(path.resolve(__dirname, '../commands/wrap-up.md'), 'utf8');
  assert.match(command, /^allowed-tools:.*\bAgent\b/m);
  assert.match(command, /same `--config-dir "<absolute path>"` as the dloop helper/);
  assert.match(command, /First run .* with `unmark`[\s\S]+## 1\. Check[\s\S]+## 2\. File[\s\S]+## 3\. Prepare the handoff/);
  const order = command.split('## 4.')[1].split('## 6.')[0];
  assert.match(order, /with `git-facts`, then with `stamp`[\s\S]+Write the merged draft[\s\S]+run it on\s+the written `RESUME-PROMPT\.md`[\s\S]+## 5\. Exclude/);
  assert.match(order, /command fails or its output is missing, leave the existing note alone/);
  assert.match(order, /Copy the full `git-facts`\s+block verbatim/);
  const ending = command.split('## 6.')[1].split('**Wrapped up: run /clear now.**')[0];
  assert.match(ending, /Do not run `mark-wrapped` if lesson filing has an unresolved stop or a required handoff check\s+failed or did not run/);
  for (const requirement of [
    '`git-facts` and `stamp` succeeded', 'first line matches the stamp', '`exclude` succeeded with `excluded=` or `not-git`',
    '`mark-wrapped` succeeded and printed `marked=`', 'Any required handoff check passed', 'had no unresolved stop',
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
