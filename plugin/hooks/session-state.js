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

function hashWorktreeFile(digest, file, buffer) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) {
    digest.update(JSON.stringify(['link', fs.readlinkSync(file)]));
  } else if (info?.isFile()) {
    const contents = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      let bytes;
      while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        contents.update(buffer.subarray(0, bytes));
      }
    } finally {
      fs.closeSync(fd);
    }
    digest.update(JSON.stringify(['file', info.mode, contents.digest('hex')]));
  } else {
    digest.update(info ? 'other' : 'missing');
  }
}

const cleanHash = hash('');

function snapshot(project) {
  if (!state.insideGit(project)) {
    return { inside: false, head: '', status_hash: cleanHash, content_hash: cleanHash };
  }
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
  const changedPaths = new Set();
  let staged = false;
  const relevant = name => !ignored.has(name) && !isProcessFile(name, root)
    && !isProcessFile(path.resolve(root, name), project);
  for (let i = 0; i < records.length && records[i]; i++) {
    const record = records[i];
    const file = record.slice(3);
    const original = /[RC]/.test(record.slice(0, 2)) ? records[++i] : null;
    if (relevant(file) || (original && relevant(original))) {
      included.push(record);
      if (original) included.push(original);
      if (relevant(file)) changedPaths.add(file);
      if (original && relevant(original)) changedPaths.add(original);
      staged ||= ![' ', '?'].includes(record[0]);
    }
  }
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const file of [...changedPaths].sort()) {
    digest.update(JSON.stringify(file));
    hashWorktreeFile(digest, path.resolve(root, file), buffer);
  }
  if (staged) {
    const index = state.git(root, 'ls-files', '--stage', '-z');
    if (index.status !== 0) throw new Error('git index inspection failed');
    for (const entry of index.output.split('\0')) {
      if (changedPaths.has(entry.slice(entry.indexOf('\t') + 1))) digest.update(entry + '\0');
    }
  }
  return { inside: true, head: state.gitHead(root),
    status_hash: hash(included.join('\0')), content_hash: digest.digest('hex') };
}

function saveBaseline(file, { head, status_hash, content_hash }) {
  try {
    state.writeJson(file, { head, status_hash, content_hash }, { ifAbsent: true });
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

module.exports = { hash, cleanHash, sessionFile, isProcessFile, snapshot, saveBaseline, logHookError };
