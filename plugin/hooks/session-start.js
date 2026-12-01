#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let versionNotice = () => null;
try {
  ({ versionNotice } = require('./version-check.js'));
} catch {
  // A missing or broken version check must never stop the session hook.
}

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const TESTING_CONFIG = path.join(CLAUDE_DIR, 'dloop-testing.md');
const WRAPUP_SENTINEL = path.join(CLAUDE_DIR, 'dloop-wrapup-sentinel.json');
const DIAG_LOG = path.join(CLAUDE_DIR, 'dloop-hook-diag.log');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function maybeLogDiagnostic(argSubtype, raw) {
  if (process.env.DLOOP_DEBUG !== '1') return;
  try {
    const entry = `${new Date().toISOString()} arg=${argSubtype || '(none)'} stdin=${raw}\n`;
    fs.appendFileSync(DIAG_LOG, entry);
  } catch {
    // Diagnostics are best-effort only.
  }
}

function main() {
  const argSubtype = process.argv[2] || null; // "clear" when hooks.json's clear-matched entry invoked this
  const raw = readStdin();
  maybeLogDiagnostic(argSubtype, raw);

  const contextParts = [];

  try {
    const notice = versionNotice();
    if (notice) contextParts.push(notice);
  } catch {
    // Never let a version check failure cost the user their testing-mode or wrap-up context.
  }

  if (fs.existsSync(TESTING_CONFIG)) {
    contextParts.push(
      'delivery-loop (working name) testing mode is active (~/.claude/dloop-testing.md exists). ' +
      'Capture findings about the dloop plugin itself with receipts (the evidence itself, anonymized), ' +
      'described project-agnostically, and sweep them with /dloop:wrap-up before your next /clear.'
    );
    if (process.env.CLAUDE_PLUGIN_ROOT && path.isAbsolute(process.env.CLAUDE_PLUGIN_ROOT)) {
      contextParts.push('Lesson-filing script path: ' +
        JSON.stringify(path.join(process.env.CLAUDE_PLUGIN_ROOT, 'scripts', 'file-lesson-records.js')));
    }
  }

  if (argSubtype === 'clear') {
    if (fs.existsSync(WRAPUP_SENTINEL)) {
      try {
        fs.unlinkSync(WRAPUP_SENTINEL);
      } catch {
        // Non-fatal: worst case the sentinel is consumed on a later run instead.
      }
    } else {
      contextParts.push(
        'Heads up: the previous session was cleared without running /dloop:wrap-up first. Any findings or ' +
        'resume notes from that session were not swept and may be lost. Run /dloop:wrap-up before your next /clear.'
      );
    }
  }

  if (contextParts.length > 0) {
    const output = {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: contextParts.join('\n\n'),
      },
    };
    process.stdout.write(JSON.stringify(output));
  }
}

main();
