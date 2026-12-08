#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const paths = require('../scripts/lib/paths');
const { readOptional, writeJson } = require('../scripts/lib/state');
const { logHookError } = require('./session-state');

const writes = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const shells = new Set(['Bash', 'PowerShell']);
const workers = new Set(['dloop:routine', 'dloop:complex', 'dloop:critical']);
const processFiles = new Set(['RESUME-PROMPT.md', 'PLAN.md']);
const maxLineBytes = 2 * 1024 * 1024;
const reason = 'dloop: this turn built or edited project files and no closing review by dloop:reviewer ' +
  'followed. Get the closing review now, or tell the user plainly that no closing review was obtained and why.';

function isBuild({ name, input }, agent, project) {
  if (writes.has(name)) {
    const file = name === 'NotebookEdit' ? input?.notebook_path : input?.file_path;
    if (!project || typeof file !== 'string' || !path.isAbsolute(file)) return false;
    const relative = path.relative(project, path.resolve(file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return false;
    }
    return !processFiles.has(relative);
  }
  if (agent) return workers.has(input?.subagent_type);
  const command = input?.command;
  return shells.has(name) && typeof command === 'string' && command.includes('dloop-engine.js') &&
    /(?:^|\s)--role(?:=|\s+)build(?=$|[\s;&|"'<>])/.test(command);
}

async function scanTurn(transcript, project) {
  let turn = 0;
  let lineNumber = 0;
  let builds = 0;
  let pending = false;
  const reviews = new Set();
  const lines = readline.createInterface({ input: fs.createReadStream(transcript), crlfDelay: Infinity });
  for await (const line of lines) {
    lineNumber++;
    if (Buffer.byteLength(line) > maxLineBytes) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || (entry.isSidechain !== undefined && entry.isSidechain !== false)) continue;
    const content = entry.message?.content;
    if (entry.type === 'user') {
      let hasResult = false;
      let hasText = typeof content === 'string';
      for (const item of Array.isArray(content) ? content : []) {
        if (item?.type === 'text') hasText = true;
        if (item?.type !== 'tool_result') continue;
        hasResult = true;
        if (item.is_error !== true && reviews.has(item.tool_use_id)) {
          pending = false;
          reviews.clear();
        }
      }
      if (hasText && !hasResult && entry.isMeta !== true && entry.isCompactSummary !== true) {
        turn = typeof entry.promptId === 'string' && entry.promptId ? entry.promptId : lineNumber;
        builds = 0;
        pending = false;
        reviews.clear();
      }
    } else if (entry.type === 'assistant' && Array.isArray(content)) {
      for (const tool of content) {
        if (tool?.type !== 'tool_use') continue;
        const agent = tool.name === 'Agent' || tool.name === 'Task';
        if (isBuild(tool, agent, project)) {
          builds++;
          pending = true;
          reviews.clear();
        } else if (pending && agent && tool.input?.subagent_type === 'dloop:reviewer' &&
          typeof tool.id === 'string' && typeof tool.input.description === 'string' &&
          /^\s*closing review\b/i.test(tool.input.description)) {
          reviews.add(tool.id);
        }
      }
    }
  }
  return { turn, builds, pending };
}

async function stop() {
  let config;
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    config = paths.configDir({ transcriptPath: input.transcript_path });
    const root = input.cwd || process.env.CLAUDE_PROJECT_DIR;
    const { turn, builds, pending } = await scanTurn(input.transcript_path, root && path.resolve(root));
    const session = input.session_id;
    const file = typeof session === 'string' && /^[a-z0-9_-]+$/i.test(session)
      ? path.join(paths.stateDir(config), 'sessions', `${session}.stop.json`) : null;
    const saved = file && JSON.parse(readOptional(file));
    let blockedBuilds = 0;
    if (saved?.turn === turn) {
      blockedBuilds = saved.blockedBuilds;
    } else if (saved) {
      fs.rmSync(file, { force: true });
    }
    if (!pending || (input.stop_hook_active === true && (!file || builds <= blockedBuilds))) return;
    if (file) writeJson(file, { turn, blockedBuilds: builds });
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  } catch (error) {
    logHookError(config || paths.configDir(), 'Stop', error);
  }
}

stop();
