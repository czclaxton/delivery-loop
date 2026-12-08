'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../scripts/lib/paths');

function logHookError(config, hook, error) {
  try {
    const folder = paths.stateDir(config);
    fs.mkdirSync(folder, { recursive: true });
    const message = String(error?.message || error).replace(/[\r\n]/g, ' ');
    fs.appendFileSync(path.join(folder, 'hook-errors.log'), `${new Date().toISOString()} ${hook}: ${message}\n`);
  } catch {
    // A hook still allows the session to proceed if diagnostics cannot be written.
  }
}

module.exports = { logHookError };
