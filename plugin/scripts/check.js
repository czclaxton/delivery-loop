'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.chdir(path.resolve(__dirname, '..'));
let failed = 0;
let skipped = 0;

const pass = message => console.log(`  PASS  ${message}`);
function fail(message, detail = '') {
  failed++;
  console.log(`  FAIL  ${message}`);
  for (const line of detail.trim().split(/\r?\n/).filter(Boolean)) console.log(`        ${line}`);
}
function skip(message) {
  skipped++;
  console.log(`  SKIP  ${message}`);
}
const heading = text => console.log(`\n== ${text}`);
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const run = (file, ...args) => spawnSync(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const output = result => [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`;
    return entry.isDirectory() ? files(file) : [file];
  }).sort();
}

function checkClaude() {
  if (process.env.DLOOP_SKIP_CLAUDE === '1') return skip('Claude CLI validation disabled by DLOOP_SKIP_CLAUDE');
  const probe = run('claude', 'plugin', 'validate', '--help');
  if (probe.error?.code === 'ENOENT') return skip('Claude CLI not on PATH - component validation not run');
  for (const target of ['./agents', './commands', './skills', '.', '..']) {
    const label = target === '.' ? 'plugin manifest' : target === '..' ? 'marketplace manifest' : target;
    const strict = target === '.' && /--strict\b/.test(output(probe));
    const result = run('claude', 'plugin', 'validate', ...(strict ? ['--strict'] : []), target);
    if (result.status === 0) pass(`${label} validates${strict ? ' (--strict)' : ''}`);
    else fail(`${label} failed validation`, output(result));
  }
}

function checkManifests() {
  const plugin = json('.claude-plugin/plugin.json');
  const marketplace = json('../.claude-plugin/marketplace.json');
  const errors = [];
  for (const field of ['name', 'version', 'description']) {
    if (!plugin[field]) errors.push(`plugin.json is missing ${field}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(plugin.version)) errors.push('plugin version must be MAJOR.MINOR.PATCH');
  if (marketplace.name !== plugin.name) errors.push('marketplace and plugin names disagree');
  if (!marketplace.plugins?.some(entry => entry.name === plugin.name && entry.source === './plugin')) {
    errors.push('marketplace must list the plugin and point it at ./plugin');
  }
  for (const [key, value] of Object.entries(plugin.userConfig || {})) {
    if (value.type !== 'string' || !value.title || !value.description || typeof value.default !== 'string' ||
        (value.options && !value.options.includes(value.default))) {
      errors.push(`invalid string userConfig entry: ${key}`);
    }
  }
  if (errors.length) fail('manifest problems', errors.join('\n'));
  else pass(`plugin.json + marketplace.json well-formed and consistent (v${plugin.version})`);
}

function checkVersion() {
  const base = process.env.BASE_REF || 'origin/main';
  const ref = run('git', 'rev-parse', '--verify', '--quiet', base);
  if (ref.status !== 0) return skip(`base ref '${base}' is unavailable - cannot compare`);
  const baseFile = run('git', 'show', `${base}:plugin/.claude-plugin/plugin.json`);
  if (baseFile.status !== 0) return skip(`could not read plugin.json version at ${base}`);
  const previous = JSON.parse(baseFile.stdout).version;
  const current = json('.claude-plugin/plugin.json').version;
  if (current === previous && run('git', 'rev-parse', 'HEAD').stdout === ref.stdout) {
    return skip(`HEAD is ${base} and the version is unchanged - nothing to compare`);
  }
  const before = previous.split('.').map(Number);
  const after = current.split('.').map(Number);
  const difference = after.map((part, i) => part - before[i]).find(Boolean);
  if (difference > 0) pass(`${current} > ${previous} (${base})`);
  else fail(`version ${current} is not ahead of ${previous} on ${base}`);
}

function frontmatterField(file, field) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(read(file))?.[1];
  return header?.match(new RegExp(`^${field}:[ \\t]*(.+)$`, 'm'))?.[1]
    .trim().replace(/^(["'])(.*)\1$/, '$2').toLowerCase();
}

const agents = files('agents').filter(file => file.endsWith('.md'));
const docs = ['../README.md', '../CONTRIBUTING.md', 'README.md', 'CONTRIBUTING.md',
  ...agents, ...files('commands'), ...files('skills')].filter(file => fs.existsSync(file));

function checkRouting() {
  const errors = [];
  const pins = {};
  for (const file of agents) {
    const agent = frontmatterField(file, 'name') || path.basename(file, '.md');
    const model = frontmatterField(file, 'model');
    if (model) pins[agent] = model;
    else errors.push(`${file} declares no model pin`);
  }
  for (const file of ['README.md', 'skills/orchestration/SKILL.md']) {
    const rows = read(file).split(/\r?\n/).filter(line => line.trimStart().startsWith('|'))
      .map(line => line.trim().split('|').slice(1).map(cell => cell.trim()));
    for (const [agent, model] of Object.entries(pins)) {
      const row = rows.find(cells => cells[2]?.includes(`\`${agent}\``));
      if (row?.[1].replace(/[*`]/g, '').toLowerCase() !== model) {
        errors.push(`${file} must give ${agent} its declared model ${model}`);
      }
    }
  }
  if (errors.length) fail('routing tables disagree with the agent files', errors.join('\n'));
  else pass('pins agree with both routing tables: ' + Object.entries(pins).map(pair => pair.join('=')).join(', '));
}

function checkReviewer() {
  const pin = frontmatterField('agents/reviewer.md', 'model');
  const issues = [];
  for (const file of [...docs, ...files('.claude-plugin'), ...files('../.claude-plugin')]) {
    read(file).split(/\r?\n/).forEach((line, index) => {
      for (const [, model] of line.matchAll(/\b(sonnet|opus|fable)[- ]+(?:powered\s+)?reviewer\b/gi)) {
        if (model.toLowerCase() !== pin) issues.push(`${file}:${index + 1} says ${model} reviewer`);
      }
    });
  }
  if (issues.length) fail('a shipped file advertises the wrong reviewer model', issues.join('\n'));
  else pass(`reviewer pinned to '${pin}'; no shipped file contradicts it`);
}

function checkPrFormat() {
  const canonical = 'skills/pr-format/SKILL.md';
  if (!fs.existsSync(canonical)) return fail(`${canonical} is missing`);
  const markers = ['**TL;DR**', '**Deciding:**', '**Unverified:**', '**Alternatives:**', '**Decision**'];
  const duplicates = docs.filter(file => file !== canonical && markers.some(marker => read(file).includes(marker)));
  if (duplicates.length) fail('a second copy of the PR template exists', duplicates.join('\n'));
  else pass(`template markers appear only in ${canonical}`);
}

function checkHooks() {
  const initialFailures = failed;
  for (const file of files('hooks').filter(file => file.endsWith('.js'))) {
    const result = run(process.execPath, '--check', file);
    if (result.status !== 0) fail(`${file} is not valid JavaScript`, output(result));
  }
  const data = json('hooks/hooks.json');
  for (const [, target] of JSON.stringify(data).matchAll(/CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
    if (!fs.existsSync(target)) fail(`hooks.json invokes missing file ${target}`);
  }
  if (initialFailures === failed) pass('hooks/*.js parse and every ${CLAUDE_PLUGIN_ROOT} target exists');
}

function checkLessonFiling() {
  const result = run(process.execPath, '--test', 'scripts/file-lesson-records.test.js');
  if (result.status !== 0) return fail('lesson filing tests failed', output(result));
  pass('lesson filing scanner and offline Git recovery tests passed');
  for (const line of result.stdout.trim().split(/\r?\n/).slice(-8)) console.log(`        ${line}`);
}

function checkConfigPaths() {
  const scope = ['hooks', 'scripts', 'commands', 'skills'].flatMap(files)
    .filter(file => file !== 'scripts/lib/paths.js' && !/\.test\.[^.]+$/.test(file));
  const pattern = /homedir\s*\(\s*\)[\s,)]{0,30}['"`]\.claude['"`]|expanduser\s*\(\s*['"`]~\/\.claude|~\/\.claude\//;
  const violations = scope.filter(file => pattern.test(read(file)));
  if (violations.length) fail('resolve the active Claude config folder through scripts/lib/paths.js', violations.join('\n'));
  else pass('active Claude config paths use the resolver');
}

const checks = [
  ['plugin components parse (claude plugin validate)', checkClaude],
  ['manifests are well-formed and agree with each other', checkManifests],
  ['plugin.json version is ahead of the base branch', checkVersion],
  ["routing tables agree with the agents' actual model pins", checkRouting],
  ['no shipped file contradicts the reviewer pin', checkReviewer],
  ['the PR body format is defined only in skills/pr-format/SKILL.md', checkPrFormat],
  ['hooks parse and every file they invoke exists', checkHooks],
  ['lesson filing scanner and offline Git recovery', checkLessonFiling],
  ['active Claude config paths use the resolver', checkConfigPaths],
];
for (const [index, [title, check]] of checks.entries()) {
  heading(`${index + 1}. ${title}`);
  try {
    check();
  } catch (error) {
    fail(title, error.message);
  }
}
console.log('\n----------------------------------------');
if (failed) {
  console.log(`FAILED - ${failed} check(s) failed (${skipped} skipped)`);
  process.exitCode = 1;
} else {
  console.log(`OK - all checks passed (${skipped} skipped)`);
  console.log('This says the files are structurally sound. It says nothing about');
  console.log('whether the doctrine is right or any lane behaves correctly.');
}
