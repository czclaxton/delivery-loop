#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../scripts/lib/paths');
const { readOptional } = require('../scripts/lib/state');
const { hash, sessionFile, isProcessFile, snapshot, logHookError } = require('./session-state');

const writes = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const workers = new Set(['dloop:routine', 'dloop:complex', 'dloop:critical']);
const reason = 'dloop: project files changed this session and no closing review by dloop:reviewer ' +
  'followed the last change. Get the closing review now, or tell the user plainly that no closing ' +
  'review was obtained and why.';

function reviewEvidence(transcript, project) {
  let ordinal = 0;
  let lastChange = -1;
  let lastReview = -1;
  const fileWrites = [];
  for (const line of transcript.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (entry.type !== 'assistant' || entry.isSidechain !== false || !Array.isArray(entry.message?.content)) continue;
    for (const tool of entry.message.content) {
      if (tool.type !== 'tool_use') continue;
      ordinal++;
      const input = tool.input || {};
      if (tool.name === 'Agent' || tool.name === 'Task') {
        if (input.subagent_type === 'dloop:reviewer') lastReview = ordinal;
        if (workers.has(input.subagent_type)) lastChange = ordinal;
      }
      if (tool.name === 'Bash' && typeof input.command === 'string' &&
          input.command.includes('dloop-engine.js') && /(?:^|\s)--role\s+["']?build(?:["']|\s|$)/.test(input.command)) {
        lastChange = ordinal;
      }
      const file = input.file_path || input.notebook_path;
      if (writes.has(tool.name) && typeof file === 'string' && file && !isProcessFile(file, project)) {
        lastChange = ordinal;
        fileWrites.push([tool.id || ordinal, file]);
      }
    }
  }
  return { reviewed: lastReview !== -1 && lastReview > lastChange, fileWrites };
}

function main(input, config) {
  const project = input.cwd || process.cwd();
  const file = sessionFile(config, input.session_id);
  const current = snapshot(project);
  let fingerprint;
  if (current.inside) {
    const saved = readOptional(file);
    if (saved === null) return;
    const baseline = JSON.parse(saved);
    if (baseline.head === current.head && baseline.status_hash === current.status_hash) return;
    fingerprint = current.head + current.status_hash;
  }
  const evidence = reviewEvidence(fs.readFileSync(input.transcript_path, 'utf8'), project);
  if (evidence.reviewed) return;
  if (!current.inside) {
    if (evidence.fileWrites.length === 0) return;
    fingerprint = hash(JSON.stringify(evidence.fileWrites));
  }
  const ackFile = file.replace(/\.json$/, '.acked');
  const acknowledged = readOptional(ackFile) || '';
  if (acknowledged.split(/\r?\n/).includes(fingerprint)) return;
  if (input.stop_hook_active === true) {
    fs.mkdirSync(path.dirname(ackFile), { recursive: true });
    fs.appendFileSync(ackFile, `${fingerprint}\n`);
    return;
  }
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

let config;
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  config = paths.configDir({ transcriptPath: input.transcript_path });
  main(input, config);
} catch (error) {
  logHookError(config || paths.configDir(), 'Stop', error);
}
