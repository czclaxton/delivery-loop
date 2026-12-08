#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../scripts/lib/paths');

const lanes = /^(?:dloop:)?(?:routine|complex|critical|reviewer)$/;
const gitWrites = new Set(['commit', 'push', 'merge', 'rebase', 'reset', 'tag', 'cherry-pick', 'revert', 'am']);
const ghWrites = new Set(['create', 'merge', 'close']);
const gitGlobalValues = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const shellPrefixes = new Set(['command', 'exec', 'env', 'sudo', 'then', 'do', 'else', 'if', '!', 'time']);

function writingGit(words) {
  let i = 0;
  while (shellPrefixes.has(words[i]) || /^[a-z_][a-z0-9_]*=/i.test(words[i] || '')) i++;
  const tool = words[i++]?.split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase();
  if (tool === 'gh') {
    if (words[i] === '-R' || words[i] === '--repo') i += 2;
    return words[i] === 'pr' && ghWrites.has(words[i + 1]);
  }
  if (tool !== 'git') return false;
  while (words[i]?.startsWith('-')) i += gitGlobalValues.has(words[i]) ? 2 : 1;
  const subcommand = words[i++];
  const flags = words.slice(i);
  return gitWrites.has(subcommand) ||
    (subcommand === 'checkout' && flags.some(flag => /^-[bB]$/.test(flag))) ||
    (subcommand === 'switch' && flags.some(flag => /^-[cC]$|^--(?:force-)?create(?:=|$)/.test(flag))) ||
    (subcommand === 'branch' && flags.some(flag => /^-[dD]$|^--delete$/.test(flag)));
}

function isWritingCommand(command) {
  // Inspect simple commands on either side of shell operators, leaving quoted
  // text intact so a diagnostic such as echo "git push" does not match.
  const tokens = command.match(/\$\(|[;&|()\n]|(?:"[^"]*"|'[^']*'|[^\s;&|()"'])+/g) || [];
  let words = [];
  for (const token of tokens) {
    if (/^(?:\$\(|[;&|()\n])$/.test(token)) {
      if (writingGit(words)) return true;
      words = [];
    } else {
      words.push(token.replace(/^(['"])([\s\S]*)\1$/, '$2'));
    }
  }
  return writingGit(words);
}

function logSample(input) {
  if (process.env.DLOOP_DEBUG !== '1') return;
  try {
    const folder = paths.stateDir(paths.configDir({ transcriptPath: input.transcript_path }));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'hook-diag.log'), `${JSON.stringify(input)}\n`, { flag: 'wx', mode: 0o600 });
  } catch {
    // Keep the first sample and do not affect tool execution if logging fails.
  }
}

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  logSample(input);
  const type = input.agent_type || input.agent_id?.agent_type || input.agent_id?.type;
  if ((!input.tool_name || input.tool_name === 'Bash') && typeof type === 'string' && lanes.test(type)
      && typeof input.tool_input?.command === 'string' && isWritingCommand(input.tool_input.command)) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'dloop workers do not change git history; report the needed commit to the orchestrator.',
      },
    }));
  }
} catch {
  // Invalid hook input carries no trustworthy worker identity or command.
}
