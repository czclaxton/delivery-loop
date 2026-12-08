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

function gitFacts(project) {
  const inside = state.insideGit(project);
  const facts = {
    inside_git: inside ? 'yes' : 'no',
    current_branch: 'none',
    local_branches: 'none',
    remotes: 'none',
    upstream: 'none',
    ahead: 'unknown',
    behind: 'unknown',
  };
  if (inside) {
    facts.current_branch = state.gitText(project, 'branch', '--show-current') || 'none';
    facts.local_branches = state.gitText(project, 'branch', '--format=%(refname:short)')
      .split(/\r?\n/).filter(Boolean).join(',') || 'none';
    facts.remotes = [...new Set(state.gitText(project, 'remote', '-v')
      .split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/)[0]))].join(',') || 'none';
    const upstream = state.git(project, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}');
    if (upstream.status === 0) {
      facts.upstream = upstream.output.trim();
      [facts.ahead, facts.behind] = state.gitText(project, 'rev-list', '--left-right', '--count',
        'HEAD...@{upstream}').split(/\s+/);
    }
  }
  return facts;
}

function printGitFacts(project) {
  const facts = gitFacts(project);
  print(`GIT FACTS (local refs, taken ${new Date().toISOString()})`);
  lines(facts);
  print('remote state not checked: use git ls-remote');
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
  const facts = gitFacts(project);
  if (facts.inside_git === 'yes') {
    for (const [key, value] of Object.entries(facts)) {
      if (!body.includes(`${key}=${value}`)) {
        throw new Error(`note must contain the ${key} line from git-facts`);
      }
    }
  }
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
        return lines({ ...stamp, settings: JSON.stringify(stamp.settings) });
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
