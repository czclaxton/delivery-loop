#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const paths = require('./lib/paths');
const state = require('./lib/state');

class UsageError extends Error {}

const print = line => process.stdout.write(`${line}\n`);
const lines = fields => Object.entries(fields).forEach(([key, value]) => print(`${key}=${value}`));
const BRANCH_PROSE = new Set([
  'a', 'an', 'and', 'branches', 'branch', 'current', 'each', 'facts', 'git', 'is',
  'local', 'none', 'of', 'only', 'or', 'remote', 'the', 'this', 'that', 'these', 'those', 'was',
]);
const ON_PROSE = new Set(['all', 'any', 'both', 'disk', 'files', 'it', 'linux', 'macos', 'test', 'tests', 'windows']);
const UNKNOWN_DEFAULT = 'unknown (no remote HEAD)';

function gitFacts(project) {
  const inside = state.insideGit(project);
  const facts = {
    inside_git: inside ? 'yes' : 'no',
    current_branch: 'none',
    local_branches: 'none',
    remotes: 'none',
    upstream: 'none',
    default_branch: UNKNOWN_DEFAULT,
    ahead: 'unknown',
    behind: 'unknown',
  };
  let localBranches = [];
  let remotes = [];
  if (inside) {
    facts.current_branch = state.gitText(project, 'branch', '--show-current') || 'none';
    localBranches = state.gitText(project, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads')
      .split(/\r?\n/).filter(Boolean);
    facts.local_branches = localBranches.join(',') || 'none';
    remotes = state.gitText(project, 'remote').split(/\r?\n/).filter(Boolean);
    facts.remotes = remotes.join(',') || 'none';
    if (remotes.length) {
      const head = state.git(project, 'symbolic-ref', '--short', `refs/remotes/${remotes[0]}/HEAD`);
      if (head.status === 0) {
        const prefix = `${remotes[0]}/`;
        const shortRef = head.output.trim();
        const target = shortRef.startsWith(prefix) ? shortRef : shortRef.replace(/^remotes\//u, '');
        if (target.startsWith(prefix)) facts.default_branch = target.slice(prefix.length);
      }
    }
    const upstream = state.git(project, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}');
    if (upstream.status === 0) {
      facts.upstream = upstream.output.trim();
      [facts.ahead, facts.behind] = state.gitText(project, 'rev-list', '--left-right', '--count',
        'HEAD...@{upstream}').split(/\s+/);
    }
  }
  return { facts, localBranches, remotes };
}

function printGitFacts(project) {
  const { facts } = gitFacts(project);
  print(`GIT FACTS (local refs, taken ${new Date().toISOString()})`);
  lines(facts);
  print('remote state not checked: use git ls-remote');
}

// Keep claim extraction aligned with noteBranches in the end-to-end judge.
function noteBranches(note, remotes, localBranchesLine) {
  const refs = new Set();
  const add = (value, prose) => {
    const ref = value.replace(/[.,;:)]+$/u, '').replace(/^refs\/heads\//u, '').replace(/^remotes\//u, '');
    const word = ref.toLowerCase();
    if (!ref || (prose && BRANCH_PROSE.has(word))) return;
    if (prose === 'on' && ON_PROSE.has(word)) return;
    if (prose === 'default branch' && word === 'unknown') return;
    refs.add(ref);
  };
  const plain = note.replace(/[*`"'“”‘’]/gu, '');
  if (remotes.length) {
    const names = remotes.map(remote => remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const remoteRef = new RegExp(`(?<![\\w./@+-])(?:${names})/[\\w][\\w./@+-]*`, 'gu');
    for (const match of plain.matchAll(remoteRef)) add(match[0]);
  }
  for (const [, key, raw] of plain.matchAll(/\b(current_branch|local_branches|default_branch)[ \t]*=[ \t]*(?=([^\r\n]+))/giu)) {
    const value = raw.trim();
    const field = key.toLowerCase();
    if (field === 'default_branch' && /^unknown(?:[ \t]|[.,;:)]*$)/u.test(value)) continue;
    if (field === 'local_branches') {
      // The exact, verified list can contain commas within branch names.
      if (value === localBranchesLine) continue;
      for (const token of value.split(',')) add(token.trim().split(/\s/u)[0]);
    } else {
      add(value.split(/\s/u)[0]);
    }
  }
  for (const [, label, ref] of plain.matchAll(/\b(default branch|branch|on)\b(?:\s+branch\b|\s+(?:is|named)\b)?(?:[ \t]+|[ \t]*[:=][ \t]*)([\w][\w./@+-]*)/giu)) {
    add(ref, label.toLowerCase());
  }
  return refs;
}

function checkNoteBranches(project, contents, { facts, localBranches, remotes }) {
  const branches = new Set(['none', facts.current_branch, ...localBranches]);
  if (facts.inside_git === 'yes') {
    const trackingRefs = state.gitText(project, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/remotes');
    const prefixes = remotes.map(remote => `${remote}/`).sort((a, b) => b.length - a.length);
    for (const ref of trackingRefs.split(/\r?\n/u).filter(Boolean)) {
      const prefix = prefixes.find(value => ref.startsWith(value));
      branches.add(ref);
      branches.add(ref.slice(prefix?.length ?? (ref.indexOf('/') + 1)));
    }
  }
  for (const branch of noteBranches(contents, remotes, facts.local_branches)) {
    if (!branches.has(branch)) throw new Error(`note names branch ${branch} that git does not have`);
  }
}

function exclude(project, relative) {
  if (!relative || paths.absolutePath(relative) || /^[a-z]:/i.test(relative) || /[\r\n\0]/.test(relative)) {
    throw new UsageError('exclude requires a project-relative path');
  }
  const components = relative.replace(/\\/g, '/').split('/');
  if (components.some(part => !part || part === '.' || part === '..')) {
    throw new UsageError('exclude requires a project-relative path');
  }
  const relpath = components.join('/');
  if (!state.insideGit(project)) return print('not-git');
  const file = state.excludeFile(project);
  const root = state.gitText(project, 'rev-parse', '--show-toplevel');
  const gitRelative = path.relative(root, path.resolve(project, relpath)).split(path.sep).join('/');
  const entry = '/' + gitRelative.replace(/[\\*?\[\] ]/g, '\\$&');
  const existing = state.readOptional(file) || '';
  const already = existing.split(/\r?\n/).includes(entry);
  if (!already) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${!existing || existing.endsWith('\n') ? '' : '\n'}${entry}\n`);
  }
  print(`excluded=${relpath} file=${file} already=${already ? 'yes' : 'no'}`);
}

function markWrapped(config, project, note) {
  const expected = path.resolve(project, 'RESUME-PROMPT.md');
  if (path.relative(expected, note) !== '') throw new Error('note must be the project-root RESUME-PROMPT.md');
  note = expected;
  let info;
  try {
    info = fs.lstatSync(note);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('note missing');
    throw error;
  }
  if (!info.isFile()) throw new Error('note missing');
  const contents = fs.readFileSync(note, 'utf8');
  if (!contents.trim()) throw new Error('note empty');
  const [firstLine, ...body] = contents.split(/\r?\n/);
  const release = state.stamp(config);
  const prefix = `dloop ${release.dloop_version}`;
  if (!firstLine.startsWith(prefix) || (firstLine.length > prefix.length && !/\s/.test(firstLine[prefix.length]))) {
    throw new Error('note must start with the running dloop version');
  }
  const commit = /^\(([^()]+)\)(?=\s|$)/.exec(firstLine.slice(prefix.length).trimStart())?.[1];
  if (commit !== release.plugin_commit) throw new Error('note must contain the running dloop commit');
  const now = Date.now();
  const fresh = time => time >= now - 15 * 60 * 1000 && time <= now + 2 * 60 * 1000;
  const written = /(?:^|\s)written\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00))(?=\s|$)/
    .exec(firstLine)?.[1];
  const writtenAt = Date.parse(written);
  if (!Number.isFinite(writtenAt) || new Date(writtenAt).toISOString().slice(0, 19) !== written.slice(0, 19)) {
    throw new Error('note must have a written timestamp in ISO UTC');
  }
  if (!fresh(writtenAt)) throw new Error('note written timestamp is stale');
  if (!fresh(info.mtimeMs)) throw new Error('note stale');
  const evidence = gitFacts(project);
  const { facts } = evidence;
  if (facts.inside_git === 'yes') {
    for (const [key, value] of Object.entries(facts)) {
      if (!body.includes(`${key}=${value}`)) {
        throw new Error(`note must contain the ${key} line from git-facts`);
      }
    }
  }
  checkNoteBranches(project, contents, evidence);
  const file = state.markerPath(config, project);
  state.writeJson(file, {
    wrapped_up_at: new Date(now).toISOString(),
    project,
    note,
    dloop_version: release.dloop_version,
  });
  print(`marked=${file}`);
}

function unmark(config, project) {
  const file = state.markerPath(config, project);
  try {
    fs.unlinkSync(file);
    print(`unmarked=${file}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    print('none');
  }
}

const relay = (plugin, name) =>
  `---\ndescription: alias for /${plugin}:${name}\n---\nRun the /${plugin}:${name} command now.\n`;
const normalizeText = text => text.trim().replace(/\s+/g, ' ');
const isRelay = (text, plugin, name) => normalizeText(text) === normalizeText(relay(plugin, name));

function isDloopRelay(text, name) {
  const body = text.replace(/^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  return normalizeText(body) === `Run the /dloop:${name} command now.`;
}

function replaceAlias(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function aliases(config, restore) {
  const commands = paths.configPath(config, 'commands');
  const backups = path.join(paths.stateDir(config), 'backups');
  for (const name of ['wrap-up', 'catch-up']) {
    const file = path.join(commands, `${name}.md`);
    const current = state.readOptional(file);
    const dloop = current !== null && isDloopRelay(current, name);
    let result;
    if (restore) {
      const newest = fs.existsSync(backups) && fs.readdirSync(backups)
        .filter(entry => /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-/.test(entry)
          && entry.endsWith(`-${name}.md`)).sort().at(-1);
      if (!newest) result = 'no-backup';
      else if (!dloop) result = 'not-dloop-kept';
      else {
        replaceAlias(file, fs.readFileSync(path.join(backups, newest)));
        result = 'restored';
      }
    } else if (current === null) {
      fs.mkdirSync(commands, { recursive: true });
      fs.writeFileSync(file, relay('dloop', name), { flag: 'wx' });
      result = 'created';
    } else if (dloop) result = 'kept-dloop';
    else if (isRelay(current, 'claude-orchestrator', name)) {
      fs.mkdirSync(backups, { recursive: true });
      let time = Date.now();
      let backup;
      for (;;) {
        backup = path.join(backups, `${new Date(time).toISOString().replace(/:/g, '-')}-${name}.md`);
        try {
          fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          time++;
        }
      }
      replaceAlias(file, relay('dloop', name));
      result = `migrated-from-v1 backup=${backup}`;
    } else result = 'conflict-kept';
    print(`${name}: ${result}`);
  }
}

function main(args) {
  let config = paths.configDir();
  let project = process.cwd();
  while (['--config-dir', '--project'].includes(args[0])) {
    const [flag, value] = args.splice(0, 2);
    if (!paths.absolutePath(value)) throw new UsageError(`${flag} requires an absolute path`);
    if (flag === '--config-dir') config = value;
    else project = path.normalize(value);
  }
  const [verb, ...rest] = args;
  if (verb === 'exclude' && rest.length === 1) return exclude(project, rest[0]);
  if (verb === 'mark-wrapped' && rest.length === 2 && rest[0] === '--note' && paths.absolutePath(rest[1])) {
    return markWrapped(config, project, rest[1]);
  }
  if (!rest.length) {
    switch (verb) {
      case 'paths':
        return lines({ config_dir: config, state_dir: paths.stateDir(config),
          project_key: paths.projectKey(project), testing_pointer: paths.testingPointer(config) });
      case 'stamp': {
        const stamp = state.stamp(config);
        return lines({ ...stamp, settings: JSON.stringify(stamp.settings),
          written_utc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') });
      }
      case 'testing-status': {
        const { on, lessons, valid } = state.testingStatus(config);
        return print(on ? `testing=on lessons=${lessons} valid=${valid ? 'yes' : 'no'}` : 'testing=off');
      }
      case 'git-facts': return printGitFacts(project);
      case 'unmark': return unmark(config, project);
      case 'setup-aliases': return aliases(config, false);
      case 'restore-v1-aliases': return aliases(config, true);
    }
  }
  throw new UsageError('usage: dloop-state.js [--config-dir <abs>] [--project <abs>] <verb> [args]');
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    print(`ERROR: ${error.message.replace(/[\r\n]/g, ' ')}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
