'use strict';

const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

function absolutePath(value) {
  return typeof value === 'string' && (path.posix.isAbsolute(value) ||
    /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(value));
}

function configDir({ env = process.env, transcriptPath } = {}) {
  if (absolutePath(env.CLAUDE_CONFIG_DIR)) return env.CLAUDE_CONFIG_DIR;
  if (absolutePath(transcriptPath)) {
    const match = /^(.*)[\\/]projects[\\/][^\\/]+[\\/][^\\/]+\.jsonl$/.exec(transcriptPath);
    if (match) {
      if (!match[1] || /^[a-z]:$/i.test(match[1])) {
        return transcriptPath.slice(0, match[1].length + 1);
      }
      if (absolutePath(match[1])) return match[1];
    }
  }
  return path.join(os.homedir(), '.claude');
}

function projectKey(dir) {
  const resolved = path.win32.isAbsolute(dir) && !dir.startsWith('/')
    ? path.win32.normalize(dir)
    : path.resolve(dir);
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  const canonical = /^(?:[a-z]:)?\/$/.test(normalized) ? normalized : normalized.replace(/\/$/, '');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function configPath(config, ...parts) {
  const join = /^[a-z]:[\\/]|^\\\\/i.test(config) ? path.win32.join : path.join;
  return join(config, ...parts);
}

const stateDir = config => configPath(config, 'dloop');
const testingPointer = config => configPath(config, 'dloop-testing.md');

module.exports = { absolutePath, configDir, configPath, projectKey, stateDir, testingPointer };
