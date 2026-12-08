#!/usr/bin/env bash
# Sync the installed plugin to whatever is on the marketplace source.
#
# Safe to run any time. Reports what actually changed rather than what the
# update command claims — this repo has a logged failure where every stage of
# plugin delivery exits zero while the running copy stays stale.
set -uo pipefail

PLUGIN="dloop"
QUALIFIED="${PLUGIN}@${PLUGIN}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)" || exit 2
read_installed() {
  node - "$SCRIPT_DIR" "$QUALIFIED" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const paths = require(path.resolve(process.argv[2], 'lib/paths'));
try {
  const file = paths.configPath(paths.configDir(), 'plugins', 'installed_plugins.json');
  const entry = JSON.parse(fs.readFileSync(file, 'utf8')).plugins[process.argv[3]][0];
  console.log(entry.version || '?', (entry.gitCommitSha || '?').slice(0, 7));
} catch {
  console.log('none none');
}
NODE
}

before=$(read_installed)
echo "installed before : $before"

claude plugin marketplace update "$PLUGIN" >/dev/null 2>&1 \
  && echo "marketplace      : refreshed" \
  || echo "marketplace      : refresh FAILED"

out=$(claude plugin update "$QUALIFIED" 2>&1)
echo "$out" | tail -1 | sed 's/^/update           : /'

after=$(read_installed)
echo "installed after  : $after"

# Verify the effect, not the exit code.
if [ "$before" = "$after" ]; then
  echo
  echo "RESULT: no change. Either you were already current, or the update did not land."
  echo "        If you expected a change, check that the merge is actually on the"
  echo "        marketplace source branch."
  exit 0
fi

ver=$(echo "$after" | cut -d' ' -f1)
echo
node - "$SCRIPT_DIR" "$PLUGIN" "$ver" "$after" <<'NODE' || exit 1
const fs = require('node:fs');
const path = require('node:path');
const [directory, plugin, version, installed] = process.argv.slice(2);
const paths = require(path.resolve(directory, 'lib/paths'));
const cache = paths.configPath(paths.configDir(), 'plugins', 'cache', plugin, plugin, version);
if (fs.statSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
  const agents = path.join(cache, 'agents');
  console.log('RESULT: updated to ' + installed);
  console.log('        cache dir present: ' + cache);
  console.log('        agents present   : ' + (fs.existsSync(agents) ? fs.readdirSync(agents).length : 0) + ' file(s)');
} else {
  console.log('RESULT: version record says ' + version + ' but its cache directory is MISSING.');
  console.log('        Do not trust this install. Expected: ' + cache);
  process.exitCode = 1;
}
NODE

echo
echo "Restart your sessions to pick it up — a running session keeps the copy it started with."
