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
  'followed. If the work is finished, get the closing review now. If not, reply with one short line ' +
  'saying that it has no closing review yet and why. Do not repeat your last reply or ask an open question again.';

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

function trackResult(jobs, result, toolId, timestamp) {
  if (!result || typeof result !== 'object') return;
  if (typeof result.message === 'string' && result.message.startsWith('Successfully stopped task')) {
    jobs.delete(result.task_id);
  }
  const id = result.backgroundTaskId ?? result.resumedAgentId ??
    (result.status === 'async_launched' ? result.agentId : null);
  if (typeof id !== 'string' || !id) return;
  if (Number.isFinite(timestamp)) jobs.set(id, { toolId, timestamp, agent: !result.backgroundTaskId });
  else jobs.delete(id);
}

function finishNotification(jobs, content) {
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : content;
  if (typeof text !== 'string' || !text.startsWith('<task-notification>')) return;
  // The job can quote other notifications in its output.
  const header = text.split(/<summary>|<result>/, 1)[0];
  const task = /^[ \t]*<task-id>([^<\r\n]+)<\/task-id>[ \t]*$/m.exec(header);
  const tool = /^[ \t]*<tool-use-id>([^<\r\n]+)<\/tool-use-id>[ \t]*$/m.exec(header);
  if (task) jobs.delete(task[1]);
  if (tool) {
    for (const [id, job] of jobs) {
      if (job.toolId === tool[1]) jobs.delete(id);
    }
  }
}

async function scanTurn(transcript, project) {
  let turn = 0;
  let lineNumber = 0;
  let builds = 0;
  let pending = false;
  const reviews = new Set();
  const jobs = new Map();
  let newest = -Infinity;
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
    const timestamp = typeof entry?.timestamp === 'string' ? Date.parse(entry.timestamp) : entry?.timestamp;
    if (Number.isFinite(timestamp)) newest = Math.max(newest, timestamp);
    if (!entry || (entry.isSidechain !== undefined && entry.isSidechain !== false)) continue;
    const content = entry.message?.content;
    const attachment = entry.type === 'attachment' ? entry.attachment : null;
    const origin = attachment ? attachment.origin : entry.origin;
    const peer = origin?.kind === 'peer';
    const notification = origin?.kind === 'task-notification';
    if (peer) {
      for (const id of [origin.senderTaskId, origin.from]) {
        if (jobs.get(id)?.agent) jobs.delete(id);
      }
    } else if (notification && (attachment || entry.type === 'user')) {
      finishNotification(jobs, attachment ? attachment.prompt : content);
    }
    if (entry.type === 'user') {
      let hasResult = false;
      let hasText = typeof content === 'string';
      for (const item of Array.isArray(content) ? content : []) {
        if (item?.type === 'text') hasText = true;
        if (item?.type !== 'tool_result') continue;
        if (!hasResult) trackResult(jobs, entry.toolUseResult, item.tool_use_id, timestamp);
        hasResult = true;
        if (item.is_error !== true && reviews.has(item.tool_use_id)) {
          pending = false;
          reviews.clear();
        }
      }
      if (hasText && !hasResult && !peer && !notification && entry.isMeta !== true && entry.isCompactSummary !== true) {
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
  const running = Array.from(jobs.values()).some(job => newest - job.timestamp < 60 * 60 * 1000);
  return { turn, builds, pending, running };
}

async function stop() {
  let config;
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    config = paths.configDir({ transcriptPath: input.transcript_path });
    const root = input.cwd || process.env.CLAUDE_PROJECT_DIR;
    const { turn, builds, pending, running } = await scanTurn(input.transcript_path, root && path.resolve(root));
    if (running) return;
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
    if (!pending || (file ? builds <= blockedBuilds : input.stop_hook_active === true)) return;
    if (file) writeJson(file, { turn, blockedBuilds: builds });
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  } catch (error) {
    logHookError(config || paths.configDir(), 'Stop', error);
  }
}

stop();
