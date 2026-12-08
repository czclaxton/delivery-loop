'use strict';

const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const paths = require('./paths');

const pluginRoot = path.resolve(__dirname, '../..');
const manifest = require('../../.claude-plugin/plugin.json');

function settings(env = process.env) {
  return Object.fromEntries(Object.entries(manifest.userConfig).map(([key, option]) => {
    const value = env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`];
    return [key, value !== undefined && (!option.options || option.options.includes(value))
      ? value : option.default];
  }));
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    encoding: 'utf8', timeout: 1500, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout, errorOutput: result.stderr };
}

function insideGit(cwd) {
  const result = git(cwd, 'rev-parse', '--is-inside-work-tree');
  if (result.status !== 0 && !/^fatal: not a git repository\b/i.test(result.errorOutput)) {
    throw new Error('git could not determine the work tree');
  }
  return result.status === 0 && result.output.trim() === 'true';
}

function gitText(cwd, ...args) {
  const result = git(cwd, ...args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
  return result.output.trim();
}

function gitHead(cwd) {
  const result = git(cwd, 'rev-parse', '--verify', 'HEAD');
  return result.status === 0 ? result.output.trim() : '';
}

function excludeFile(cwd) {
  return path.resolve(cwd, gitText(cwd, 'rev-parse', '--git-path', 'info/exclude'));
}

function stamp(config) {
  let commit = 'unknown';
  try {
    commit = gitHead(pluginRoot) || commit;
  } catch {
    // A packaged plugin or a machine without Git still has a manifest stamp.
  }
  return {
    dloop_version: manifest.version,
    plugin_commit: commit,
    plugin_root: pluginRoot,
    config_dir: config,
    settings: settings(),
  };
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(file, data, { ifAbsent = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const contents = `${JSON.stringify(data)}\n`;
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx' });
    if (!ifAbsent) {
      fs.renameSync(temporary, file);
      return;
    }
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if (error.code === 'EEXIST') throw error;
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, contents);
      } catch (writeError) {
        fs.closeSync(fd);
        fs.unlinkSync(file);
        throw writeError;
      }
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function decode(bytes) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw new Error('encoding');
  return text;
}

function testingStatus(config) {
  let lessons = '';
  try {
    const bytes = fs.readFileSync(paths.testingPointer(config));
    lessons = decode(bytes).split(/\r\n|\n|\r/).find(line => line.trim())?.trim() || '';
    const valid = paths.absolutePath(lessons) && fs.statSync(path.dirname(lessons)).isDirectory();
    return { on: true, lessons, valid };
  } catch (error) {
    return { on: error.code !== 'ENOENT' || Boolean(lessons), lessons, valid: false };
  }
}

function markerPath(config, project) {
  return path.join(paths.stateDir(config), 'markers', `${paths.projectKey(project)}.json`);
}

module.exports = {
  pluginRoot, manifest, settings, stamp, git, gitText, insideGit, gitHead, excludeFile,
  readOptional, writeJson, decode, testingStatus, markerPath,
};
