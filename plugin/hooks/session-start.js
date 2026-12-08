#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../scripts/lib/paths');
const { stamp, pluginRoot, manifest, markerPath } = require('../scripts/lib/state');
const { engineLine } = require('../scripts/dloop-engine');
const { logHookError } = require('./session-state');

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
  const helperPath = quotedPath(path.join(pluginRoot, 'scripts', 'dloop-state.js'));
  const configArg = quotedPath(config);
  const helper = (script, profile) => `dloop helper: node ${script} --config-dir ${profile}`;
  const maxContext = 2000;
  // Reserve enough space for a SHA-256 Git object ID in the release line.
  const stampWidth = `dloop ${manifest.version} ()`.length + 64;
  const roomForHelper = maxContext - stampWidth - contract.length - 4;
  const helperLine = [
    helper(helperPath, configArg),
    helper('"$CLAUDE_PLUGIN_ROOT/scripts/dloop-state.js"', configArg),
    helper(helperPath, '"$CLAUDE_CONFIG_DIR"'),
    helper('"$CLAUDE_PLUGIN_ROOT/scripts/dloop-state.js"', '"$CLAUDE_CONFIG_DIR"'),
  ].find(line => line.length <= roomForHelper);
  const core = [contract, helperLine];
  let release;
  try {
    release = stamp(config);
  } catch (error) {
    logHookError(config, 'SessionStart', error);
    release = { dloop_version: manifest.version, plugin_commit: 'unknown', plugin_root: pluginRoot };
  }

  let warning = '';
  if (input.source === 'clear') {
    try {
      fs.unlinkSync(markerPath(config, project));
    } catch (error) {
      if (error.code === 'ENOENT') warning = clearWarning;
      else logHookError(config, 'SessionStart', error);
    }
  }

  let engine;
  try {
    engine = engineLine(config);
  } catch (error) {
    logHookError(config, 'SessionStart', error);
  }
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
  const commit = release.plugin_commit === 'unknown' ? 'commit unknown' : release.plugin_commit;
  const stampLine = `dloop ${release.dloop_version} (${commit})`;
  core.unshift(stampLine);
  const configLabel = ` · config ${config}`;
  let remaining = maxContext - core.join('\n\n').length;
  if (configLabel.length <= remaining) {
    core[0] += configLabel;
    remaining -= configLabel.length;
  }
  const settingsLine = release.settings && `settings=${JSON.stringify(release.settings)}`;
  const optional = [engine, settingsLine, notice, testing.join('\n\n'), warning];
  const included = [];
  for (const index of [4, 0, 1, 3, 2]) {
    const section = optional[index];
    if (!section || section.length + 2 > remaining) continue;
    remaining -= section.length + 2;
    included[index] = section;
  }
  return [...core, ...included].filter(Boolean).join('\n\n');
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
