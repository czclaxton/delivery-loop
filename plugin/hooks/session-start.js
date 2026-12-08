#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../scripts/lib/paths');
const { stamp, markerPath } = require('../scripts/lib/state');
const { engineLine } = require('../scripts/dloop-engine');
const { recordBaseline, logHookError } = require('./session-state');

const contract = 'This session is the dloop orchestrator. Before any request that will change project files, ' +
  'load the `dloop:orchestration` skill and follow it: you plan and judge; implementation goes to ' +
  '`dloop:routine`, `dloop:complex` or `dloop:critical` with a five-part handoff; once the deliverable ' +
  'is built and checked, `dloop:reviewer` gives the closing review before you report done. Questions, ' +
  'explanations and conversation need none of this.';
const clearWarning = 'Heads up: the previous session was cleared without a recorded /dloop:wrap-up for this project. ' +
  'Any findings or resume notes from that session may be lost.';
const testingMessage = 'dloop testing mode is active. Capture findings about the plugin with anonymized ' +
  'receipts, describe them project-agnostically, and sweep them with /dloop:wrap-up before /clear.';

// Git Bash and PowerShell both accept drive-letter paths with forward slashes.
function quotedPath(file) {
  return `"${process.platform === 'win32' ? file.replace(/\\/g, '/') : file}"`;
}

function start(input) {
  const config = paths.configDir({ transcriptPath: input.transcript_path });
  const project = input.cwd || process.cwd();
  const release = stamp(config);
  if (input.session_id !== undefined) {
    try {
      recordBaseline(config, input.session_id, project);
    } catch (error) {
      logHookError(config, 'SessionStart', error);
    }
  }

  let warning = '';
  if (input.source === 'clear') {
    try {
      fs.unlinkSync(markerPath(config, project));
    } catch (error) {
      warning = clearWarning;
      if (error.code !== 'ENOENT') logHookError(config, 'SessionStart', error);
    }
  }

  const core = [
    `dloop ${release.dloop_version} (${release.plugin_commit}) · config ${config}`,
    contract,
    `dloop helper: node ${quotedPath(path.join(release.plugin_root, 'scripts', 'dloop-state.js'))} ` +
      `--config-dir ${quotedPath(config)}`,
    engineLine(config),
    `settings=${JSON.stringify(release.settings)}`,
  ];
  const testing = fs.existsSync(paths.testingPointer(config))
    ? [testingMessage, 'Lesson-filing script path: ' +
        quotedPath(path.join(release.plugin_root, 'scripts', 'file-lesson-records.js'))]
    : [];
  let notice;
  try {
    notice = require('./version-check').versionNotice(config, release.plugin_root);
  } catch {
    // Version drift must not prevent the rest of the context from loading.
  }
  const context = [...core, notice, ...testing, warning].filter(Boolean).join('\n\n');
  if (context.length <= 2000) return context;
  const essential = [...core, ...testing, warning].filter(Boolean).join('\n\n');
  if (essential.length <= 2000) return essential;
  const suffix = warning ? `\n\n${warning}` : '';
  return essential.slice(0, 1999 - suffix.length) + '…' + suffix;
}

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8')) || {};
} catch {
  input = {};
}
process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: start(input) },
}));
