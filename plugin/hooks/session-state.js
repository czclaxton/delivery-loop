'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const paths = require('../scripts/lib/paths');
const state = require('../scripts/lib/state');

const hash = text => createHash('sha256').update(text).digest('hex');

function sessionFile(config, id) {
  if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) throw new Error('invalid session_id');
  return path.join(paths.stateDir(config), 'sessions', `${id}.json`);
}

function isProcessFile(file, project) {
  if (typeof file !== 'string' || !file) return false;
  const relative = path.relative(project, path.resolve(project, file));
  return process.platform === 'win32'
    ? /^(?:RESUME-PROMPT|PLAN)\.md$/i.test(relative)
    : relative === 'RESUME-PROMPT.md' || relative === 'PLAN.md';
}

function snapshot(project) {
  if (!state.insideGit(project)) return { inside: false, head: '', status_hash: hash('') };
  const root = state.gitText(project, 'rev-parse', '--show-toplevel');
  const result = state.git(root, 'status', '--porcelain', '-z', '--untracked-files=all');
  if (result.status !== 0) throw new Error('git status failed');
  const exclude = state.excludeFile(root);
  const ignored = new Set();
  if (fs.existsSync(exclude)) {
    const listed = state.git(root, 'ls-files', '--cached', '--ignored', `--exclude-from=${exclude}`, '-z');
    if (listed.status !== 0) throw new Error('git exclude inspection failed');
    for (const file of listed.output.split('\0')) if (file) ignored.add(file);
  }
  const records = result.output.split('\0');
  const included = [];
  for (let i = 0; i < records.length && records[i]; i++) {
    const record = records[i];
    const file = record.slice(3);
    const original = /[RC]/.test(record.slice(0, 2)) ? records[++i] : null;
    const relevant = name => !ignored.has(name) && !isProcessFile(name, root)
      && !isProcessFile(path.resolve(root, name), project);
    if (relevant(file) || (original && relevant(original))) {
      included.push(record);
      if (original) included.push(original);
    }
  }
  return { inside: true, head: state.gitHead(root), status_hash: hash(included.join('\0')) };
}

function recordBaseline(config, id, project) {
  const file = sessionFile(config, id);
  if (fs.existsSync(file)) return;
  const { head, status_hash } = snapshot(project);
  try {
    state.writeJson(file, { head, status_hash }, { ifAbsent: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function logHookError(config, hook, error) {
  try {
    const folder = paths.stateDir(config);
    fs.mkdirSync(folder, { recursive: true });
    const message = String(error.message || error).replace(/[\r\n]/g, ' ');
    fs.appendFileSync(path.join(folder, 'hook-errors.log'), `${new Date().toISOString()} ${hook}: ${message}\n`);
  } catch {
    // A hook still allows the session to proceed if diagnostics cannot be written.
  }
}

module.exports = { hash, sessionFile, isProcessFile, snapshot, recordBaseline, logHookError };
