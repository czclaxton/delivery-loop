#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const readline = require('node:readline');
const paths = require('../scripts/lib/paths');
const { readOptional, writeJson } = require('../scripts/lib/state');
const { hash, cleanHash, sessionFile, isProcessFile, snapshot, saveBaseline, logHookError } = require('./session-state');

const writes = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const shells = new Set(['Bash', 'PowerShell']);
const workers = new Set(['dloop:routine', 'dloop:complex', 'dloop:critical']);
const reason = 'dloop: project files changed this session and no closing review by dloop:reviewer ' +
  'followed the last change. Get the closing review now, or tell the user plainly that no closing ' +
  'review was obtained and why.';

async function reviewEvidence(transcript, project, reviewedId, insideGit) {
  let ordinal = 0;
  let lastChange = -1;
  let lastReview = -1;
  let previousReview = -1;
  let reviewToolUseId;
  let hasChangeTool = false;
  const calls = insideGit ? null : createHash('sha256');
  const lines = readline.createInterface({ input: fs.createReadStream(transcript), crlfDelay: Infinity });
  for await (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'assistant' || entry.isSidechain !== false || !Array.isArray(entry.message?.content)) continue;
    for (const tool of entry.message.content) {
      if (tool?.type !== 'tool_use') continue;
      ordinal++;
      const input = tool.input || {};
      const agent = tool.name === 'Agent' || tool.name === 'Task';
      if (agent && input.subagent_type === 'dloop:reviewer' && typeof tool.id === 'string' &&
          [input.description, input.prompt].some(value => typeof value === 'string' && /closing review/i.test(value))) {
        if (tool.id === reviewedId) previousReview = ordinal;
        lastReview = ordinal;
        reviewToolUseId = tool.id;
      }
      const file = input.file_path || input.notebook_path;
      const write = writes.has(tool.name);
      const changes = shells.has(tool.name) || (agent && workers.has(input.subagent_type));
      hasChangeTool ||= write || changes;
      if (changes || (write && !isProcessFile(file, project))) {
        lastChange = ordinal;
        calls?.update(JSON.stringify([tool.id || ordinal, tool.name, file || null]));
      }
    }
  }
  const newer = !reviewedId || (previousReview !== -1 && lastReview > previousReview);
  return {
    hasChangeTool,
    reviewToolUseId: newer && lastReview > lastChange ? reviewToolUseId : undefined,
    fingerprint: lastChange === -1 ? null : calls?.digest('hex'),
  };
}

async function main(input, config) {
  const project = input.cwd || process.cwd();
  const file = sessionFile(config, input.session_id);
  const ackFile = file.replace(/\.json$/, '.acked');
  const ackText = readOptional(ackFile);
  // Older ack files list fingerprints that may never have been blocked.
  const ack = ackText?.startsWith('{') ? JSON.parse(ackText) : {};
  const current = snapshot(project);
  let saved = readOptional(file);
  if (saved === null) {
    saveBaseline(file, { head: current.head, status_hash: cleanHash, content_hash: cleanHash });
    saved = readOptional(file);
  }
  const baseline = JSON.parse(saved);
  const evidence = await reviewEvidence(input.transcript_path, project, baseline.review?.reviewToolUseId, current.inside);
  const sameStatus = baseline.head === current.head && baseline.status_hash === current.status_hash;
  const fingerprint = current.inside
    ? hash(JSON.stringify([current.head, current.status_hash, current.content_hash]))
    : evidence.fingerprint;
  const changed = current.inside
    ? !sameStatus || (baseline.content_hash !== undefined && baseline.content_hash !== current.content_hash)
    : fingerprint !== null;
  const reviewed = evidence.reviewToolUseId || baseline.review?.fingerprint === fingerprint;

  if (evidence.reviewToolUseId) {
    baseline.review = { reviewToolUseId: evidence.reviewToolUseId, fingerprint };
  }
  // Existing baselines contain only the porcelain status. Add content evidence
  // the first time the original HEAD and status are observed.
  const upgrade = sameStatus && baseline.content_hash === undefined;
  if (upgrade) baseline.content_hash = current.content_hash;
  if (upgrade || evidence.reviewToolUseId) writeJson(file, baseline);

  if (!evidence.hasChangeTool || !changed || reviewed) {
    if (ack.blocked || ack.acknowledged) writeJson(ackFile, {});
    return;
  }
  if (ack.acknowledged === fingerprint) return;
  if (input.stop_hook_active === true && ack.blocked === fingerprint) {
    writeJson(ackFile, { acknowledged: fingerprint });
    return;
  }
  writeJson(ackFile, { blocked: fingerprint });
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

async function stop() {
  let config;
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    config = paths.configDir({ transcriptPath: input.transcript_path });
    await main(input, config);
  } catch (error) {
    logHookError(config || paths.configDir(), 'Stop', error);
  }
}

stop();
