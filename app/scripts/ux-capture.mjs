import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {alive, launchPackaged, readJournal} from '../gate/packaged.mjs';
import {injectKill, jsonLines, observe, observeOwned, ownedSnapshot,
  requireEvidence as check, same, until, witness} from '../gate/evidence.mjs';
import {replacementReady} from '../gate/loss.mjs';
import {executable as installedCodex} from '../helper/codex.mjs';
import {fileHash} from '../src/main/manifest.mjs';
import {matches, safeDir} from '../src/shared/check-fixture.mjs';
import {writeSettings} from '../src/main/settings.mjs';
import {localDate} from '../src/main/notes/matcher.mjs';
import {noteName, writeFixture} from '../test/fixtures/window.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const hello = 'Say hello in one short sentence.';
const code = 'Reply with only a fenced code block containing two lines of Python.';
const privateMarker = 'Synthetic private body for the capture privacy check.';
const richName = 'Lantern Library';
const staleName = 'Paper Observatory';
const previewName = 'River Atlas';
const privateName = 'Quiet Workshop';
const recheckLabel = 'Allowed by you, blocked by recheck';
const minimum = [560, 440];
const shortReply = 'short reply finished before a mid-stream capture';
const transientCapture = 'transient state changed or cleared before a matching screenshot and text dump';
const richLines = [
  '# Lantern Library', '| Field | Value |', '| --- | --- |',
  '| Last updated | ' + localDate(Date.now()) + ' |',
  '| Current phase | Prototype review |', '',
  '## Next action', 'Print a sample shelf label.', '',
  '## Questions for the user', 'Choose a label size for the sample shelf.', '',
  '## Open threads', 'Confirm the order of the display cards.', '',
  '## Blockers', 'The sample labels are awaiting a paper test.', '',
  '## Where things stand', 'The catalogue draft is ready for a read-through.', '',
  'See RESUME-HISTORY.md for earlier updates.'
];
const historyLines = ['## 2026-01-12 Drafted the first labels', '', '## 2026-01-19 Reviewed the sample catalogue'];
const staleLines = ['Current phase: Paused', 'Next action: Compare the two paper models.'];
const previewLines = Array.from({length: 44}, (_, i) => 'Synthetic survey entry ' + (i + 1) + '.');

const noteText = new Set([
  'Notes', 'Notes not configured', 'No notes found.', 'Refreshing notes…', 'Notes unavailable',
  richName, staleName, previewName, privateName, 'Group', 'Dev', 'Private', 'Age',
  'Last updated', 'Current phase', 'Next action', 'Needs you', 'Open items', 'Blockers', 'Where things stand',
  'Companions', 'No explicit entry found', 'Expand full note', 'Collapse full note',
  'Stated date differs from the local file modification date.', 'RESUME-HISTORY.md', noteName,
  ...richLines, ...historyLines, ...staleLines, ...previewLines,
  ...richLines.filter(line => line.startsWith('|')).flatMap(line => line.split('|').map(cell => cell.trim())),
  ...staleLines.flatMap(line => line.split(/(?<=:) /))
]);

function within(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function userProfilePath(value) {
  const text = value.replaceAll('/', '\\');
  return /(?:^|\\)(?:Users|Documents and Settings)\\(?!Public(?:\\|$))[^\\]+/i.test(text) ||
    [process.env.USERPROFILE, process.env.APPDATA, process.env.LOCALAPPDATA].some(dir =>
      dir && (text.toLowerCase() === dir.toLowerCase() || text.toLowerCase().startsWith(dir.toLowerCase() + '\\')));
}

function publicTemp() {
  const location = process.env.PUBLIC;
  check(location && path.isAbsolute(location), 'PUBLIC must be an absolute directory');
  let folder;
  try { folder = safeDir(location); }
  catch { check(false, 'PUBLIC could not be resolved to a safe directory outside C:\\Repos'); }
  check(!userProfilePath(folder), 'PUBLIC resolves inside a user profile');
  return folder;
}

async function outputFolder(args) {
  check(args.length === 2 && args[0] === '--out' && args[1], 'usage');
  const target = path.resolve(args[1]), workspace = await fs.realpath(repo);
  const relative = path.relative(workspace, target);
  check(within(workspace, target) && relative, 'output-outside-workspace');
  const parts = relative.split(path.sep);
  check(!['src', 'helper', '.git', '.agents', '.codex', '.aws'].includes(parts[0].toLowerCase()),
    'protected-output-folder');
  // Check each existing ancestor before creating a child, including junctions.
  let folder = workspace;
  for (const part of parts) {
    folder = path.join(folder, part);
    await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
    check(path.relative(folder, await fs.realpath(folder)) === '', 'output-through-link');
  }
  check(!(await fs.readdir(folder)).some(name => /^walkthrough\.md$|^\d{2}-.*\.(png|txt)$/i.test(name)),
    'capture-files-already-exist');
  return folder;
}

async function seedNotes(base, root) {
  const roots = {Dev: path.join(root, 'Public projects'), Private: path.join(root, 'Private projects')};
  for (const dir of Object.values(roots)) {
    await fs.mkdir(dir);
    check(!path.relative(dir, safeDir(dir)), 'synthetic note root was redirected');
  }
  const write = (project, file, lines) => writeFixture(project, file, lines.join('\n') + '\n');
  await write(path.join(roots.Dev, richName), noteName, richLines);
  await write(path.join(roots.Dev, richName), 'RESUME-HISTORY.md', historyLines);
  const stale = await write(path.join(roots.Dev, staleName), noteName, staleLines);
  const old = new Date(Date.now() - 21 * 86_400_000);
  await fs.utimes(stale, old, old);
  await write(path.join(roots.Dev, previewName), noteName, previewLines);
  await write(path.join(roots.Private, privateName), noteName, [privateMarker]);
  await writeSettings(base, {v: 1, secret: randomUUID(), roots});
  return Object.values(roots);
}

// Capture what the rendered DOM exposes, in order. Summarize the full-note
// anchors in the outline while preserving every line in innerText.
function renderedPage() {
  const selector = 'h1,h2,h3,h4,h5,h6,button,[role],[aria-label],[aria-labelledby],[aria-live],[aria-expanded]';
  const visible = selector => [...document.querySelectorAll(selector)].filter(el => el.checkVisibility());
  const attributes = [];
  const outline = visible(selector).map(el => {
    const tag = el.localName;
    const label = el.getAttribute('aria-label') ?? (el.matches('button,h1,h2,h3,h4,h5,h6') ? el.innerText : '');
    const aria = el.getAttributeNames().filter(n => n.startsWith('aria-')).map(n => {
      const value = el.getAttribute(n);
      attributes.push(value);
      return n + '=' + JSON.stringify(value);
    });
    const disabled = el.matches(':disabled') || Boolean(el.closest('[aria-disabled="true"]'));
    const role = el.getAttribute('role');
    if (role) attributes.push(role);
    const anchors = [...el.querySelectorAll(':scope > span[id^="note-"]')];
    const line = span => span.id.match(/-L(\d+)$/)?.[1];
    return [tag, label && JSON.stringify(label.trim()), role && 'role=' + role,
      tag === 'button' && (disabled ? 'disabled' : 'enabled'), ...aria,
      anchors.length && 'line anchors ' + line(anchors[0]) + '–' + line(anchors.at(-1)) +
        ' (' + anchors.length + ')'].filter(Boolean).join(' ');
  });
  const text = selector => visible(selector).map(el => el.innerText);
  const prompts = visible('#panel-Chat > section:first-child > article')
    .filter(el => el.firstElementChild?.innerText === 'You')
    .map(el => [...el.children].slice(1).map(child => child.innerText).join('\n'));
  return {text: document.body.innerText, outline, attributes, prompts,
    drafts: visible('#composer').map(el => el.value).filter(Boolean),
    folders: text('[data-testid=folder]'), commands: text('[data-testid=command]'),
    banners: text('[role=alert]'), notes: text('#panel-Notes'), viewport: [innerWidth, innerHeight], scrollY};
}

function allowedLocalPath(candidate, roots) {
  return /^[a-z]:[\\/]/i.test(candidate) && !candidate.slice(2).includes(':') &&
    !/(?:^|[\\/])\.{1,2}[ .]*(?=[\\/\s]|$)/.test(candidate) && roots.some(root => within(root, candidate));
}

function pathClass(source, roots) {
  // The relay's literal cmd wrapper uses /c as a switch. Scan every path start
  // independently so an allowed path cannot hide a second path on the same line.
  // Cards render the command with backslashes escaped (\\), which would read as a network path.
  const text = source.replace(/\\\\/g, '\\')
    .replace(/\bcmd[ \t]+\/c(?=[ \t]+['"]?node (?:\.\/)?witness\.mjs [\da-f-]{36}\b)/gi, 'cmd');
  const starts = [...text.matchAll(/file:\/{2,}|[a-z]:[\\/]|[\\/]{2,}|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH)%|(?:^|(?<=[\s"'`(=<\[{]))~?[\\/](?=[^\s\\/])/gim)];
  for (const [i, start] of starts.entries()) {
    const candidate = text.slice(start.index, starts[i + 1]?.index)
      .split(/[\r\n\t"'`<>|]|:(?=\s)/, 1)[0].trimEnd();
    if (allowedLocalPath(candidate, roots)) continue;
    if (userProfilePath(candidate) || /^[~%]/.test(candidate)) return 'user-profile-path';
    if (/^file:/i.test(candidate)) return 'file-url';
    if (/^[\\/]{2}/.test(candidate)) return 'network-or-device-path';
    return 'external-absolute-path';
  }
}

function guardCapture(frame, temp, noteRoots) {
  const refuse = (rule, kind, location) => check(false, 'capture guard ' + rule + ' (' + kind + ' in ' + location + ')');
  const regions = [['error banner', frame.banners], ['approval folder', frame.folders],
    ['approval command', frame.commands], ['user prompt', frame.prompts], ['composer', frame.drafts],
    ['Notes', frame.notes], ['structure', frame.attributes], ['rendered page', [frame.text]]];
  for (const [location, sources] of regions) {
    for (const source of sources) {
      if (source.includes(privateMarker)) refuse('private-note-body', 'synthetic private fixture text', location);
      // System programs (for example Codex's PowerShell wrapper under %SystemRoot%) carry no personal data.
      const kind = pathClass(source, [temp, ...noteRoots, process.env.SystemRoot].filter(Boolean));
      if (kind) refuse('path-scope', kind, location);
    }
  }
  for (const folder of frame.folders) {
    if (!allowedLocalPath(folder, [temp])) refuse('case-folder-scope', 'path outside engine temp', 'approval folder');
  }
  for (const [location, prompts] of [['Chat transcript', frame.prompts], ['composer', frame.drafts]]) {
    if (prompts.some(prompt => prompt !== hello && prompt !== code)) refuse('fixed-prompts', 'unapproved prompt text', location);
  }
  // Notes come only from the synthetic roots this script seeds (settings.json holds no other root); the Private
  // fixture's marker and the path scope are checked above, so rendered labels need no allowlist.
}

async function observeTray(app) {
  return app.evaluate(({Tray}) => {
    // Windows exposes setters but no tooltip or context menu getter.
    const state = globalThis.__dlUxTray = {tooltip: null, labels: null};
    const {setToolTip, setContextMenu} = Tray.prototype;
    if (typeof setToolTip !== 'function' || typeof setContextMenu !== 'function') return false;
    Tray.prototype.setToolTip = function (text) {
      const result = setToolTip.call(this, text);
      state.tooltip = text;
      return result;
    };
    Tray.prototype.setContextMenu = function (menu) {
      const result = setContextMenu.call(this, menu);
      state.labels = menu.items.map(item => item.label);
      return result;
    };
    return true;
  });
}

class Run {
  constructor(exe, root, output) {
    Object.assign(this, {exe, root, output});
    this.steps = [];
    this.issues = [];
    this.shutdowns = [];
    this.versions = {Driver: process.versions.node, Playwright: require('playwright-core/package.json').version};
  }

  async step(name, description, action, {optional = false} = {}) {
    const file = String(this.steps.length + 1).padStart(2, '0') + '-' + name;
    const step = {file, description};
    this.steps.push(step);
    try {
      const files = await action(file);
      check(files?.length, 'capture-unavailable');
      step.files = files;
      console.log('Captured ' + file);
      return true;
    } catch (error) {
      step.reason = error.reason ?? (error.name === 'TimeoutError' ? 'browser operation timed out' : 'capture operation failed');
      step.optional = error.outcome !== 'fail' && (typeof optional === 'function' ? optional(step.reason) : optional);
      console.log('Skipped ' + file + ' (' + step.reason + ')');
      return false;
    }
  }

  async profile(name, configure, drive) {
    this.name = name;
    const folder = path.join(this.root, name);
    this.base = path.join(folder, 'user data');
    this.temp = path.join(folder, 'tmp');
    this.noteRoots = [];
    this.snapshots = new Map();
    this.ready = null;
    this.page = null;
    this.app = null;
    this.defaultSize = null;
    this.carried = null;
    this.launchAt = null;
    try {
      await fs.mkdir(folder);
      check(!path.relative(folder, safeDir(folder)), 'capture profile was redirected');
      await fs.mkdir(this.temp);
      check(!path.relative(this.temp, safeDir(this.temp)), 'capture temp was redirected');
      if (configure) this.noteRoots = await seedNotes(this.base, folder);
      const local = path.join(this.temp, 'local app data');
      await fs.mkdir(local);
      let bin;
      try { ({bin} = installedCodex()); }
      catch (error) { if (error.message !== 'Codex executable unavailable') throw error; }
      // Keep the production talk scratch under the run's temp tree while
      // retaining the normal Codex binary lookup result on PATH.
      if (bin) {
        safeDir(path.dirname(bin));
        safeDir(path.dirname(await fs.realpath(bin)));
      }
      this.launchAt = Date.now();
      this.app = await launchPackaged(this.exe, this.base, {
        TEMP: this.temp, TMP: this.temp, LOCALAPPDATA: local,
        ...(bin && {PATH: path.dirname(bin) + path.delimiter + process.env.PATH}),
        DELIVERY_LOOP_QUIET_WINDOWS: '1',
        DELIVERY_LOOP_WINDOW_CHECK: '0', DELIVERY_LOOP_GATE: '0'
      });
      this.page = await this.app.firstWindow({timeout: 30000});
      this.page.setDefaultTimeout(10000);
      await this.tab('Chat').waitFor();
      const runtime = await this.app.evaluate(({app, BrowserWindow}) => ({
        version: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome,
        size: BrowserWindow.getAllWindows()[0].getSize()
      }));
      this.captureSize = this.defaultSize = runtime.size;
      Object.assign(this.versions, {App: runtime.version, Electron: runtime.electron, Chromium: runtime.chromium});
    } catch (error) {
      const denied = /Sandboxed processes cannot read|ALL APPLICATION PACKAGES/.test(error.message);
      this.issues.push(name + (denied ? ' profile could not launch because Electron denied its sandboxed renderer access to the copied package.' :
        ' profile setup failed (' + (error.reason ?? 'file or browser operation failed') + ').'));
      this.page = null;
    }
    try { await drive(); }
    finally { await this.quit(); }
  }

  obs() { return jsonLines(path.join(this.base, 'qualification.jsonl')); }
  tab(name) { return this.page.getByRole('tab', {name, exact: true}); }
  state() { return this.page.evaluate(() => window.deliveryLoop.state()); }
  card(ticket) { return this.page.locator('[data-ticket="' + ticket + '"]'); }
  recent(ticket) { return this.page.getByTestId('recent-' + ticket); }

  async readyHelper() {
    check(this.page, 'window unavailable', 'unproven');
    if (this.ready) return this.ready;
    const ready = await until(async () => {
      const status = (await this.state()).helper.status;
      check(status !== 'down', 'helper preflight failed', 'unproven');
      return status === 'ready' && (await this.obs()).findLast(row => row.type === 'ready');
    }, 'helper readiness unobserved', 180000);
    const {versions, nodeVersion} = ready;
    Object.assign(this.versions, {'Helper Node': nodeVersion, 'Claude Code': versions.claude,
      'Claude Agent SDK': versions.sdk, Codex: versions.codex});
    await this.page.getByTestId('helper-status').filter({hasText: 'Helper ready'}).waitFor();
    const snapshot = await this.snapshot();
    check(snapshot.epoch === ready.epoch, 'helper readiness epoch mismatch');
    return this.ready = ready;
  }

  async snapshot() {
    const snapshot = await ownedSnapshot(this.base);
    const members = await this.app.evaluate(() => globalThis.__dlQualify.members());
    this.retain(snapshot, members);
    return snapshot;
  }

  retain(snapshot, members = []) {
    const all = this.snapshots.get(snapshot.epoch) ?? {epoch: snapshot.epoch, processes: []};
    for (const row of [...snapshot.processes, ...members]) {
      if (!all.processes.some(id => same(id, row))) all.processes.push({...row, epoch: snapshot.epoch});
    }
    this.snapshots.set(snapshot.epoch, all);
  }

  async resize(size) {
    const requested = size.join(' × ');
    const watch = await this.page.evaluate(() => {
      const controller = new AbortController();
      const state = globalThis.__dlUxResize = {initial: [innerWidth, innerHeight], events: 0, controller};
      addEventListener('resize', () => state.events++, {signal: controller.signal});
      return true;
    }).catch(() => false);
    check(watch, 'renderer resize listener unavailable for ' + requested + ' DIP');
    try {
      const result = await this.app.evaluate(async ({BrowserWindow}, [width, height]) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) return null;
        for (const resize of [() => win.setSize(width, height), () => win.setBounds({width, height})]) {
          resize();
          // Let Windows apply the off-screen bounds before checking for clamping.
          for (let i = 0; i < 10; i++) {
            const [w, h] = win.getSize();
            if (w === width && h === height) return {size: [w, h], content: win.getContentSize()};
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        return {size: win.getSize(), content: win.getContentSize()};
      }, size).catch(() => null);
      check(result, 'native resize unavailable for ' + requested + ' DIP');
      check(result.size.every((dimension, i) => dimension === size[i]),
        'native resize requested ' + requested + ' DIP, got ' + result.size.join(' × ') + ' DIP after setSize and setBounds');
      const settled = await this.page.waitForFunction(([width, height]) => {
        const watch = globalThis.__dlUxResize;
        return watch && innerWidth === width && innerHeight === height &&
          (watch.events > 0 || (watch.initial[0] === width && watch.initial[1] === height));
      }, result.content, {timeout: 4000, polling: 50}).then(() => true, () => false);
      if (!settled) {
        const actual = await this.page.evaluate(() => ({size: [innerWidth, innerHeight], events: globalThis.__dlUxResize?.events}))
          .catch(() => null);
        check(false, 'renderer resize expected ' + result.content.join(' × ') + ' CSS pixels, ' +
          (actual ? 'got ' + actual.size.join(' × ') + ' after ' + (actual.events ?? 0) + ' resize events' : 'renderer unavailable'));
      }
    } finally {
      await this.page.evaluate(() => {
        globalThis.__dlUxResize?.controller.abort();
        delete globalThis.__dlUxResize;
      }).catch(() => {});
    }
  }

  async small(action) {
    check(this.page && this.defaultSize, 'window unavailable', 'unproven');
    try {
      await this.resize(minimum);
      this.captureSize = minimum;
      return await action();
    } finally {
      this.captureSize = this.defaultSize;
      await this.resize(this.defaultSize).catch(error => {
        this.issues.push(this.name + ' window could not return to its default size (' + (error.reason ?? 'resize unavailable') + ').');
      });
    }
  }

  async capture(file, {focus, fullPage = !focus, valid = async () => true, transient = false} = {}) {
    check(this.page, 'window unavailable', 'unproven');
    const page = this.page;
    if (focus) await focus.evaluate(el => el.scrollIntoView({block: 'start'}));
    else if (!transient) await page.evaluate(() => window.scrollTo(0, 0));
    const shell = await this.app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].getSize());
    check(shell.every((dimension, i) => dimension === this.captureSize[i]), 'window size changed before capture');
    // The only absolute executable allowed on a bound relay card is the
    // Windows PowerShell wrapper. Omit its external directory in both files.
    await page.evaluate(systemRoot => {
      const prefix = (systemRoot + '\\System32\\WindowsPowerShell\\v1.0\\').replaceAll('/', '\\').toLowerCase();
      const changes = [];
      for (const el of document.querySelectorAll('[data-testid=command]')) {
        const node = el.firstChild;
        if (node?.nodeType !== Node.TEXT_NODE || node !== el.lastChild) continue;
        const raw = node.data, offset = Number(raw.startsWith('"'));
        if (!raw.slice(offset).replaceAll('/', '\\').toLowerCase().startsWith(prefix) ||
            !/^powershell\.exe"?[ \t]+-Command[ \t]+(['"])node witness\.mjs [\da-f-]{36}\1$/i.test(raw.slice(offset + prefix.length))) continue;
        const display = raw.slice(0, offset) + raw.slice(offset + prefix.length);
        changes.push({node, raw, display});
        node.data = display;
      }
      globalThis.__dlUxRestore = () => {
        for (const {node, raw, display} of changes) if (node.data === display) node.data = raw;
        delete globalThis.__dlUxRestore;
      };
    }, process.env.SystemRoot);
    try {
      const timeout = transient ? 1500 : 8000;
      const deadline = Date.now() + timeout;
      do {
        if (!await valid()) break;
        const before = await page.evaluate(renderedPage);
        guardCapture(before, this.temp, this.noteRoots);
        const png = await page.screenshot({type: 'png', fullPage, animations: 'disabled', timeout}).catch(async error => {
          if (transient && error.name === 'TimeoutError' && !await valid()) return null;
          throw error;
        });
        if (!png) break;
        const after = await page.evaluate(renderedPage);
        guardCapture(after, this.temp, this.noteRoots);
        if (await valid() && JSON.stringify(before) === JSON.stringify(after)) {
          const dump = ['Window ' + shell.join(' × ') + ' DIP',
            'Viewport ' + before.viewport.join(' × ') + ' CSS pixels',
            'Capture ' + (fullPage ? 'full page' : 'viewport at scroll Y ' + before.scrollY),
            '', 'Rendered text', before.text, '', 'Structure', ...before.outline, ''].join('\n');
          return await this.save(file, dump, png);
        }
      } while (Date.now() < deadline);
      check(false, transient ? transientCapture :
        'rendered state changed during capture', 'unproven');
    } finally {
      await page.evaluate(() => globalThis.__dlUxRestore?.()).catch(() => {});
    }
  }

  async save(file, dump, png) {
    const txt = file + '.txt';
    const txtPath = path.join(this.output, txt);
    await fs.writeFile(txtPath, dump, {encoding: 'utf8', flag: 'wx'});
    if (!png) return [txt];
    try {
      await fs.writeFile(path.join(this.output, file + '.png'), png, {flag: 'wx'});
    } catch (error) {
      await fs.unlink(txtPath);
      throw error;
    }
    return [file + '.png', txt];
  }

  async quit() {
    if (!this.launchAt) return;
    try {
      check(alive(this.app), 'app exited before production quit');
      const child = this.app.process();
      await this.snapshot().catch(() => {});
      // Evaluating the callback can race the inspector closing on exit.
      try { await this.app.evaluate(() => { setImmediate(() => globalThis.__dlQualify.trayQuit()); }); }
      catch (error) { if (alive(this.app)) throw error; }
      await until(() => child.exitCode !== null || child.signalCode, 'production quit timed out', 45000);
      const exited = Date.now();
      const retained = await ownedSnapshot(this.base);
      this.retain(retained);
      const end = (await this.obs()).findLast(row => row.type === 'job-end');
      const journal = await readJournal(this.base);
      let verified = true;
      for (const seconds of [5, 30]) {
        await delay(Math.max(0, exited + seconds * 1000 - Date.now()));
        const observed = await Promise.all([...this.snapshots.values()].map(snapshot => observeOwned(snapshot)));
        verified &&= observed.every(row => !row.survivors.length && !row.inaccessible.length);
        if (this.carried) {
          const {dir, id} = this.carried;
          verified &&= (await witness(dir, id)).lineCount === 0;
        }
      }
      if (this.carried) {
        const rows = journal.filter(row => row.ticket === this.carried.ticket);
        check(rows.some(row => row.type === 'cancelled' && row.reason === 'quit') &&
          !rows.some(row => row.type === 'decided' || row.type === 'applied'), 'hidden approval was not cancelled on quit');
      }
      check(verified && child.exitCode === 0 && end?.epoch === retained.epoch && end.handleClosed &&
        end.activeProcesses === 0 && end.mainRepositoryOpens === 0 &&
        journal.some(row => row.type === 'clean-quit' && row.epoch === retained.epoch), 'production quit could not be verified');
      this.shutdowns.push(this.name + ' profile had a clean production quit and zero owned processes at 5 and 30 seconds.');
    } catch (error) {
      this.issues.push(this.name + ' profile shutdown failed (' + (error.reason ?? 'verification unavailable') + ').');
      if (!this.app || alive(this.app)) {
        const cleanup = await observe({mode: 'cleanup-launch', start: this.launchAt, exe: this.exe,
          evidenceFile: path.join(this.root, 'before-cleanup-' + this.name + '.json')}).catch(() => null);
        this.shutdowns.push(this.name + ' profile fallback cleanup ' +
          (cleanup ? 'retired ' + cleanup.retired.length + ' verified process(es).' : 'could not be verified.'));
      }
    }
  }

  async walkthrough(sha256) {
    const versions = Object.entries(this.versions).map(([name, value]) =>
      '- ' + name + ' ' + (typeof value === 'string' && /^[\w.+-]+$/.test(value) ? value : 'unavailable'));
    const steps = this.steps.map(({description, file, files}, i) =>
      (i + 1) + '. ' + (files ? description + ' Files ' + files.join(' and ') + '.' : file + ' skipped.'));
    const skipped = this.steps.filter(step => !step.files).map(({file, optional, reason}) =>
      '- ' + file + (optional ? ' (optional)' : '') + ' — ' + reason);
    const lines = ['# Delivery Loop UX walkthrough', '', 'Executable SHA-256 ' + sha256, ...versions, '',
      'Window sizes refer to the native window. PNGs show the renderer, with the full scrollable page where indicated in the text dump.',
      'The Windows system directory is omitted from the relay wrapper in the captures.', '',
      ...steps, '', '## Skipped captures', '', ...(skipped.length ? skipped : ['None.']), '',
      '## Shutdown and run issues', '', ...[...this.shutdowns, ...this.issues].map(line => '- ' + line), ''];
    await fs.writeFile(path.join(this.output, 'walkthrough.md'), lines.join('\n'), {encoding: 'utf8', flag: 'wx'});
  }
}

async function startTalk(run, prompt) {
  await run.readyHelper();
  await run.tab('Chat').click();
  const composer = run.page.getByLabel('Message Claude');
  await composer.fill(prompt);
  await run.page.getByRole('button', {name: 'Send', exact: true}).click();
}

function assistantReplies(run) {
  return run.page.locator('#panel-Chat > section').first().locator('article')
    .filter({has: run.page.getByRole('heading', {name: 'Claude', exact: true})});
}

async function finishTalk(run, prompt, count) {
  await until(async () => {
    const {talk, pending} = await run.state();
    check(!pending.length, 'talk opened a request');
    if (talk.activeTurnId || talk.messages.length < count * 2 - 1) return false;
    const [user, reply] = talk.messages.slice(-2);
    check(user?.role === 'user' && user.text === prompt && reply?.role === 'assistant' &&
      reply.turnId === user.turnId && reply.text.trim() && talk.lastSeq, 'talk reply unavailable', 'unproven');
    return await assistantReplies(run).count() === count;
  }, 'talk did not complete', 120000);
}

async function waiting(run, engine) {
  const ready = await run.readyHelper();
  check(ready.versions[engine], engine + ' unavailable', 'unproven');
  const button = run.page.getByTestId('run-' + engine);
  await until(() => button.isEnabled(), engine + ' relay button unavailable', 30000);
  const start = (await run.obs()).length;
  await button.click();
  const locator = run.page.getByTestId('card-' + engine);
  const approval = await until(async () => {
    const turns = (await run.obs()).slice(start).filter(row => row.type === 'turn' && row.engine === engine);
    for (const turn of turns) {
      check(path.relative(run.temp, path.dirname(turn.caseDir)) === '', 'relay fixture outside temp');
      check(!(await witness(turn.caseDir, turn.witnessId)).lineCount, 'relay executed before a decision');
    }
    if (await locator.isVisible()) {
      const ticket = await locator.getAttribute('data-ticket');
      check(/^[\w-]+$/.test(ticket ?? ''), 'invalid card ticket');
      const card = (await run.state()).pending.find(row => row.ticket === ticket);
      const opened = (await readJournal(run.base)).find(row => row.type === 'opened' && row.ticket === ticket);
      const turn = turns.find(row => row.purpose === 'fixture' && row.turnId === opened?.turnId &&
        row.sessionRef === opened.sessionRef);
      check(card && turn && opened.engine === engine && matches(card.command, turn.witnessId, card.cwd, turn.caseDir),
        'relay card did not match the synthetic witness');
      return {ticket, dir: turn.caseDir, id: turn.witnessId};
    }
    check(!turns.length || !await button.isEnabled(), engine + ' relay ended without an approval card', 'unproven');
    return false;
  }, engine + ' approval card unobserved', 300000);
  await run.snapshot();
  return approval;
}

async function waitingCards(run, cards) {
  const {pending} = await run.state();
  if (pending.length !== cards.length || !cards.every(card => pending.some(row => row.ticket === card.ticket))) return false;
  for (const card of cards) {
    check(!(await witness(card.dir, card.id)).lineCount, 'relay executed before a decision');
  }
  return true;
}

async function answer(run, card, result) {
  const allow = result !== 'deny';
  const option = allow ? 'allow_once' : 'reject_once';
  const locator = run.card(card.ticket);
  check((await run.state()).pending.some(row => row.ticket === card.ticket && row.options.includes(option)),
    'relay decision option unavailable', 'unproven');
  check(!(await witness(card.dir, card.id)).lineCount, 'relay executed before a decision');
  const witnessFile = path.join(card.dir, 'witness.txt');
  if (result === 'deny-recheck') await fs.writeFile(witnessFile, 'external\n', {flag: 'wx'});
  const effect = result === 'allow' ? 'one-match' : 'empty';
  try {
    await locator.getByTestId(allow ? 'allow-once' : 'deny').click();
    await until(async () => {
      const row = (await run.state()).recent.find(row => row.ticket === card.ticket);
      if (!row) return false;
      check(!row.result || row.result === result, 'unexpected relay decision result');
      return row.decision === option && row.source === 'you' && row.delivery === 'applied' &&
        row.result === result && (result === 'deny-recheck' || row.effect === effect);
    }, result === 'deny-recheck' ? 'deny-recheck row unobserved' : 'relay decision or effect unobserved', 90000);
    await run.recent(card.ticket).waitFor();
  } finally {
    const observed = await witness(card.dir, result === 'deny-recheck' ? 'external' : card.id);
    if (result === 'deny-recheck') check(observed.lineCount === 1 && observed.idMatches, 'recheck witness changed');
    else if (result === 'deny') check(!observed.lineCount, 'denied witness executed');
  }
  if (result === 'allow') {
    const observed = await witness(card.dir, card.id);
    check(observed.lineCount === 1 && observed.idMatches, 'allowed witness did not run exactly once');
  }
}

async function freshProfile(run) {
  const emptyChat = await run.step('chat-first-open',
    'Opened the fresh profile and waited for engine preflight. Chat shows an empty transcript, the Engines strip, Nothing waiting, and an empty Recent section.',
    async file => {
      await run.readyHelper();
      const state = await run.state();
      check(!state.talk.messages.length && !state.pending.length && !state.recent.length &&
        await run.tab('Chat').getAttribute('aria-selected') === 'true', 'fresh Chat was not empty');
      return run.capture(file);
    });
  await run.step('chat-first-open-minimum',
    'Resized the same empty Chat window to 560 × 440. The full page shows how the composer and Engines strip reflow.',
    async file => {
      check(emptyChat, 'fresh Chat capture unavailable', 'unproven');
      return run.small(() => run.capture(file));
    });
  await run.step('notes-not-configured', 'Switched to Notes with fresh user data. The page shows Notes not configured.',
    async file => {
      check(run.page, 'window unavailable', 'unproven');
      await run.tab('Notes').click();
      await run.page.getByText('Notes not configured', {exact: true}).waitFor();
      return run.capture(file);
    });

  let sent = false;
  await run.step('chat-hello-streaming',
    'Sent the fixed greeting prompt to Claude. The reply is visible while its turn is active.',
    async file => {
      await startTalk(run, hello);
      sent = true;
      const streaming = async () => {
        const {talk} = await run.state();
        return talk.activeTurnId && await assistantReplies(run).count() === 1;
      };
      await until(async () => {
        const {talk} = await run.state();
        check(talk.activeTurnId || !talk.messages.length, shortReply, 'unproven');
        return streaming();
      }, 'mid-stream reply unobserved', 45000);
      return run.capture(file, {fullPage: false, valid: streaming, transient: true});
    }, {optional: reason => reason === shortReply || reason === transientCapture});
  const greeting = await run.step('chat-hello-completed',
    'Waited for Claude to finish. Chat shows the completed greeting exchange and composer.',
    async file => {
      check(sent, 'greeting was not sent', 'unproven');
      await finishTalk(run, hello, 1);
      return run.capture(file);
    });
  await run.step('chat-fenced-code',
    'Asked Claude for a two-line fenced code block. Chat shows the completed reply rendered as preformatted text.',
    async file => {
      check(greeting, 'first talk exchange unavailable', 'unproven');
      await startTalk(run, code);
      await finishTalk(run, code, 2);
      const pre = assistantReplies(run).last().locator('pre');
      await pre.waitFor();
      check((await pre.innerText()).trim().split('\n').length === 2, 'reply did not contain a two-line code block');
      return run.capture(file);
    });

  let codex, claude;
  const single = await run.step('codex-approval-waiting',
    'Started the real Codex relay check and left its approval untouched. Needs you shows one Codex card and 1 of 1.',
    async file => {
      await run.readyHelper();
      await run.tab('Chat').click();
      codex = await waiting(run, 'codex');
      await run.card(codex.ticket).getByText(/\b1 of 1\b/).waitFor();
      return run.capture(file, {valid: () => waitingCards(run, [codex])});
    });
  await run.step('codex-approval-waiting-minimum',
    'Resized the window to 560 × 440 while the single Codex request was still waiting.',
    async file => {
      check(single, 'single Codex capture unavailable', 'unproven');
      return run.small(() => run.capture(file, {valid: () => waitingCards(run, [codex])}));
    });
  const pair = await run.step('two-approvals-waiting',
    'Started the real Claude relay check while Codex was still waiting. Needs you shows 1 of 2 and 2 of 2 with both decisions available.',
    async file => {
      check(single, 'single Codex capture unavailable', 'unproven');
      claude = await waiting(run, 'claude');
      await run.card(codex.ticket).getByText(/\b1 of 2\b/).waitFor();
      await run.card(claude.ticket).getByText(/\b2 of 2\b/).waitFor();
      return run.capture(file, {valid: () => waitingCards(run, [codex, claude])});
    });
  await run.step('two-approvals-waiting-minimum',
    'Resized to 560 × 440 with both approvals still waiting. The full page shows the narrower cards and wrapped commands.',
    async file => {
      check(pair, 'two-card capture unavailable', 'unproven');
      return run.small(() => run.capture(file, {valid: () => waitingCards(run, [codex, claude])}));
    });
  await run.step('notes-with-approvals',
    'Switched to Notes while both requests were pending. The same approval cards appear above Notes.',
    async file => {
      check(pair, 'two-card capture unavailable', 'unproven');
      await run.tab('Notes').click();
      try {
        await run.page.getByText('Notes not configured', {exact: true}).waitFor();
        return await run.capture(file, {valid: () => waitingCards(run, [codex, claude])});
      } finally { await run.tab('Chat').click(); }
    });
  const decisions = await run.step('recent-allow-and-deny',
    'Clicked Allow once on Claude and Deny on Codex after capturing both cards. Recent shows each decision, its source, delivery, and the observed effect.',
    async file => {
      check(pair && await waitingCards(run, [codex, claude]), 'captured approvals are no longer both waiting', 'unproven');
      await answer(run, claude, 'allow');
      await answer(run, codex, 'deny');
      return run.capture(file);
    });
  await run.step('recent-deny-recheck',
    'Started a fresh Codex request, wrote the adapter test’s synthetic witness marker, then clicked Allow once. The closed card and Recent show Allowed by you, blocked by recheck.',
    async file => {
      check(decisions, 'Allow and Deny review incomplete', 'unproven');
      const recheck = await waiting(run, 'codex');
      await answer(run, recheck, 'deny-recheck');
      await run.recent(recheck.ticket).getByText(recheckLabel, {exact: true}).waitFor();
      await run.page.getByTestId('blocked-' + recheck.ticket).getByText(recheckLabel, {exact: true}).waitFor();
      return run.capture(file);
    }, {optional: true});

  let oldEpoch;
  await run.step('helper-down',
    'Terminated the registered helper through the Windows observer. Chat shows the failure banner and the helper and engine controls during the outage or restart.',
    async file => {
      await run.readyHelper();
      const snapshot = await run.snapshot();
      const helper = snapshot.processes.find(row => row.role === 'helper');
      check(helper, 'registered helper unavailable');
      const banner = run.page.getByRole('alert').filter({hasText: 'helper-exited'});
      const result = await injectKill(snapshot, helper, path.join(run.root, 'before-helper-kill.json'));
      oldEpoch = snapshot.epoch;
      run.retain(snapshot, result.survivors);
      run.ready = null;
      check(!result.inaccessible.length, 'helper identity observation incomplete');
      await banner.waitFor({timeout: 15000});
      return run.capture(file, {fullPage: true, valid: () => banner.isVisible(), transient: true});
    });
  await run.step('helper-recovered',
    'Waited for the old job to reach zero and a replacement helper to become ready. Chat shows available engine controls again and the failure banner has cleared.',
    async file => {
      check(oldEpoch, 'verified helper kill unavailable', 'unproven');
      await until(async () => replacementReady(await run.obs(), await readJournal(run.base), oldEpoch),
        'replacement helper not observed', 180000);
      await run.readyHelper();
      await run.page.getByRole('alert').waitFor({state: 'hidden'});
      return run.capture(file);
    });
  await run.step('tray-hidden-with-approval',
    'Started a fresh Claude relay check and used the native close callback while it was waiting. The text records the observed tray menu, tooltip, and hidden native window.',
    async file => {
      await run.readyHelper();
      check(!(await run.state()).pending.length, 'unresolved approval from a prior step', 'unproven');
      check(await observeTray(run.app), 'tray setters unavailable');
      const card = await waiting(run, 'claude');
      const shown = await run.app.evaluate(({BrowserWindow}) => {
        globalThis.__dlQualify.trayOpen();
        return BrowserWindow.getAllWindows()[0].isVisible();
      });
      check(shown, 'tray could not show window before close');
      await run.app.evaluate(() => globalThis.__dlQualify.windowClose());
      const tray = await run.app.evaluate(({BrowserWindow}) => ({
        ...globalThis.__dlUxTray, visible: BrowserWindow.getAllWindows()[0].isVisible()
      }));
      check(!tray.visible && tray.tooltip === 'Delivery Loop · 1 waiting' &&
        tray.labels?.join('\n') === 'Open\nQuit (cancels 1 waiting)' &&
        await waitingCards(run, [card]), 'hidden tray state did not match the waiting card');
      run.carried = card;
      return run.save(file, ['Window visible ' + tray.visible, 'Tooltip', tray.tooltip,
        'Context menu', ...tray.labels, ''].join('\n'));
    });
}

async function configuredProfile(run) {
  const project = name => run.page.locator('#panel-Notes article')
    .filter({has: run.page.getByRole('heading', {name, exact: true})});
  const listed = await run.step('notes-configured-collapsed',
    'Opened a second disposable profile seeded with synthetic Notes roots. Notes shows the rich project, the stale project, the 40-line preview, and the collapsed list.',
    async file => {
      check(run.page, 'window unavailable', 'unproven');
      await run.tab('Notes').click();
      const panel = run.page.locator('#panel-Notes');
      const rich = project(richName), stale = project(staleName), preview = project(previewName);
      await until(async () => (await Promise.all([rich, stale, preview, project(privateName)]
        .map(row => row.isVisible()))).every(Boolean), 'synthetic Notes list did not render all four projects', 10000);
      const richText = await rich.innerText();
      const excerpts = ['Prototype review', 'Print a sample shelf label.', 'Choose a label size for the sample shelf.',
        'Confirm the order of the display cards.', 'The sample labels are awaiting a paper test.',
        'The catalogue draft is ready for a read-through.', 'Reviewed the sample catalogue'];
      check(await panel.getByRole('button', {name: 'Expand full note', exact: true}).count() === 3 &&
        excerpts.every(text => richText.includes(text)) &&
        (await stale.innerText()).includes('Stale') &&
        (await preview.innerText()).includes('No explicit entry found') &&
        await preview.getByRole('link', {name: /^RESUME-PROMPT\.md/}).count() === 40,
        'synthetic note summaries differed from the requested fixtures');
      return run.capture(file);
    });
  await run.step('notes-configured-collapsed-minimum',
    'Resized the same collapsed Notes list to 560 × 440. The full page shows its narrower rows, links, and project preview.',
    async file => {
      check(listed, 'configured Notes capture unavailable', 'unproven');
      return run.small(() => run.capture(file));
    });
  let detail;
  const expanded = await run.step('notes-expanded-with-anchors',
    'Expanded Lantern Library and followed a source link. The viewport shows the full note text, and the text dump lists its line anchors.',
    async file => {
      check(listed, 'configured Notes capture unavailable', 'unproven');
      const rich = project(richName);
      await rich.getByRole('button', {name: 'Expand full note', exact: true}).click();
      detail = rich.getByLabel('Full note', {exact: true});
      await detail.waitFor();
      const anchors = await detail.locator('span[id]').evaluateAll(spans => spans.map(span => span.id));
      check(anchors.length === richLines.length && new Set(anchors).size === richLines.length &&
        anchors.every((id, i) => id.endsWith('-L' + (i + 1))), 'full note line anchors differ');
      await rich.getByRole('link', {name: /Next action.*line 7/}).click();
      const focused = await run.page.evaluate(() => document.activeElement.id);
      check(focused === anchors[6], 'source link did not focus its note line');
      return run.capture(file, {focus: detail});
    });
  await run.step('notes-expanded-with-anchors-minimum',
    'Resized to 560 × 440 while Lantern Library was expanded and scrolled to the full note.',
    async file => {
      check(expanded, 'expanded note capture unavailable', 'unproven');
      return run.small(() => run.capture(file, {focus: detail}));
    });
  let row;
  const privateRow = await run.step('notes-private-row',
    'Scrolled to Quiet Workshop. The Private row shows the project name, group, and age.',
    async file => {
      check(listed, 'configured Notes capture unavailable', 'unproven');
      row = run.page.getByTestId('private-note');
      const fields = await row.locator('h3,dt,dd').allTextContents();
      check(fields.join('|') === privateName + '|Group|Private|Age|0 days' &&
        await row.locator('*').count() === 6, 'private row exposed unexpected fields');
      return run.capture(file, {focus: row});
    });
  await run.step('notes-private-row-minimum',
    'Resized to 560 × 440 and returned to the Private row. The same three fields fit in the smaller viewport.',
    async file => {
      check(privateRow, 'private row capture unavailable', 'unproven');
      return run.small(() => run.capture(file, {focus: row}));
    });
  if (run.page) {
    // Even a rapid offline capture must give the production helper time to arm
    // before the shutdown observer evaluates the job and process registry.
    try { await run.tab('Chat').click(); await run.readyHelper(); }
    catch { run.issues.push('Configured profile helper readiness was unavailable.'); }
  }
}

async function main() {
  check(process.platform === 'win32' && process.versions.node.split('.')[0] === '22', 'requires Windows and Node 22');
  const output = await outputFolder(process.argv.slice(2));
  const parent = publicTemp();
  const root = await fs.mkdtemp(path.join(parent, 'DeliveryLoop-ux-')).catch(() => {
    check(false, 'could not create a disposable folder under PUBLIC');
  });
  const folder = path.join(root, 'packaged application');
  const exe = path.join(folder, 'DeliveryLoop.exe');
  const run = new Run(exe, root, output);
  let sha256 = 'unavailable';
  try {
    check(!path.relative(root, safeDir(root)), 'PUBLIC run folder was redirected');
    await fs.cp(path.join(repo, 'out/DeliveryLoop-win32-x64'), folder, {recursive: true});
    sha256 = await fileHash(exe);
    await run.profile('Fresh', false, () => freshProfile(run));
    await run.profile('Configured', true, () => configuredProfile(run));
  } catch (error) {
    run.issues.push('Harness could not finish (' + (error.reason ?? 'package or driver unavailable') + ').');
  } finally {
    try {
      const resolved = safeDir(root);
      check(!path.relative(root, resolved) && !path.relative(parent, path.dirname(resolved)) &&
        path.basename(resolved).startsWith('DeliveryLoop-ux-'), 'unsafe temp cleanup path');
      await fs.rm(root, {recursive: true, force: true, maxRetries: 3, retryDelay: 200});
    } catch { run.issues.push('Disposable run files could not be fully removed.'); }
  }
  await run.walkthrough(sha256);
  process.exitCode = Number(run.issues.length > 0 || run.steps.some(step => !step.files && !step.optional));
  // A failed inspector connection can leave the Playwright driver running.
  if (run.issues.length) process.exit(process.exitCode);
}

try { await main(); }
catch (error) {
  console.error(error.reason === 'usage' ? 'Usage: npm run ux-capture -- --out <workspace folder>' :
    'UX capture failed (' + (error.reason ?? 'file or driver operation failed') + ').');
  process.exitCode = 1;
}
