#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const paths = require('../scripts/lib/paths');
const { logHookError } = require('./session-state');

const writes = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const shells = new Set(['Bash', 'PowerShell']);
const workers = new Set(['dloop:routine', 'dloop:complex', 'dloop:critical']);
const processFile = new RegExp('(?:^|[\\\\/])(?:RESUME-PROMPT|PLAN)\\.md$', process.platform === 'win32' ? 'i' : '');
const reason = 'dloop: this turn built or edited project files and no closing review by dloop:reviewer ' +
  'followed. Get the closing review now, or tell the user plainly that no closing review was obtained and why.';

function isBuild({ name, input }, agent) {
  if (writes.has(name)) {
    const file = name === 'NotebookEdit' ? input?.notebook_path : input?.file_path;
    return typeof file === 'string' && file.length > 0 && !processFile.test(file);
  }
  if (agent) return workers.has(input?.subagent_type);
  const command = input?.command;
  return shells.has(name) && typeof command === 'string' && command.includes('dloop-engine.js') &&
    /(?:^|\s)--role\s+build(?=$|[\s;&|"'<>])/.test(command);
}

async function needsClosingReview(transcript) {
  let pending = false;
  const reviews = new Set();
  const lines = readline.createInterface({ input: fs.createReadStream(transcript), crlfDelay: Infinity });
  for await (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || (entry.isSidechain !== undefined && entry.isSidechain !== false)) continue;
    const content = entry.message?.content;
    if (entry.type === 'user') {
      if (typeof content === 'string' || (Array.isArray(content) && content.some(item => item?.type === 'text'))) {
        pending = false;
        reviews.clear();
      } else if (pending && Array.isArray(content)) {
        for (const item of content) {
          if (item?.type === 'tool_result' && reviews.delete(item.tool_use_id) && item.is_error !== true) {
            pending = false;
            reviews.clear();
            break;
          }
        }
      }
    } else if (entry.type === 'assistant' && Array.isArray(content)) {
      for (const tool of content) {
        if (tool?.type !== 'tool_use') continue;
        const agent = tool.name === 'Agent' || tool.name === 'Task';
        if (isBuild(tool, agent)) {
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
  return pending;
}

async function stop() {
  let config;
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.stop_hook_active === true) return;
    config = paths.configDir({ transcriptPath: input.transcript_path });
    if (await needsClosingReview(input.transcript_path)) {
      process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    }
  } catch (error) {
    logHookError(config || paths.configDir(), 'Stop', error);
  }
}

stop();
