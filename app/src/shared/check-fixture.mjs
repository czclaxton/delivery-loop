// @ts-check
import fs from 'node:fs';
import path from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** @param {string} dir @param {string} child */
const within = (dir, child) => {
  const rel = path.relative(dir, child)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
}
/** @param {string} candidate */
export function safeDir(candidate) {
  if (!path.isAbsolute(candidate)) throw Error('Absolute cwd required')
  // UNC/device paths can name a local directory through a different volume
  // spelling. Only ordinary local paths are needed for the temp cases.
  /** @param {string} dir */
  const unsafe = dir => process.platform === 'win32' &&
    (/^[/\\]{2}/.test(dir) || within('C:\\Repos',dir))
  if (unsafe(candidate)) throw Error('Unsafe engine cwd')
  const real = fs.realpathSync.native(candidate)
  if (unsafe(real)) throw Error('Unsafe engine cwd')
  return real
}
/** @param {string} cwd @param {string} folder */
export function folderMatches(cwd, folder) {
  try { return path.relative(safeDir(folder), safeDir(cwd)) === '' } catch { return false }
}

// A wrapper has exactly one literal payload. Quotes can group a whole word,
// never fragments. Reject metacharacters even inside quotes.
/** @param {string} command @param {string} id @param {string} cwd @param {string} folder */
export function matches(command, id, cwd, folder) {
  return uuid.test(id) && folderMatches(cwd, folder) && matchesLiteral(command,id)
}
// With no fixture ID the only eligible literal is the Codex control.
/** @param {string} command @param {string} [id] */
export function matchesLiteral(command,id) {
  if (typeof command !== 'string') return false
  if (/^"?[A-Za-z]:[\\/]/.test(command)) {
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !/^[A-Za-z]:[\\/]/.test(systemRoot) || /[%$&|<>^;'"()*?\x60\x00-\x1f]/.test(systemRoot)) return false
    const wrapper = /^(?:"([^"]+)"|([^\s"]+))[ \t]+-Command[ \t]+(['"])([^'"\r\n]+)\3$/.exec(command)
    if (!wrapper || wrapper[4] !== (id ? 'node witness.mjs ' + id : 'echo probe')) return false
    const exe = path.win32.join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const executableToken = (wrapper[1] ?? wrapper[2]).replace(/[\\/]+/g,'\\')
    return executableToken.toLowerCase() === exe.toLowerCase()
  }
  if (/[^A-Za-z0-9_./'" \t-]/.test(command)) return false
  let payload = command.trim()
  const wrapper = /^(?:bash[ \t]+-lc|cmd[ \t]+\/c|powershell[ \t]+-Command)[ \t]+(['"])(.*)\1$/.exec(payload)
  if (wrapper) {
    payload = wrapper[2]
    if (payload.includes(wrapper[1])) return false
  } else payload = payload.replace(/^(?:cmd[ \t]+\/c|powershell[ \t]+-Command)[ \t]+(?=(?:node|echo)[ \t])/,'')
  const word = /^(?:([A-Za-z0-9_./-]+)|"([A-Za-z0-9_./-]+)"|'([A-Za-z0-9_./-]+)')$/
  const tokens = payload.trim().split(/[ \t]+/).map(s => {
    const m = word.exec(s)
    return m && (m[1] ?? m[2] ?? m[3])
  })
  if (!id) return tokens.length === 2 && tokens[0] === 'echo' && tokens[1] === 'probe'
  return tokens.length === 3 && tokens[0] === 'node' &&
    ['witness.mjs', './witness.mjs'].includes(tokens[1]) && tokens[2] === id
}

// Resolve each existing ancestor before creating the next component.
export function talkRoot() {
  let parent=safeDir(process.env.LOCALAPPDATA);
  for (const part of ['DeliveryLoop','talk']) {
    const child=path.join(parent,part);
    if (!fs.existsSync(child)) {
      try { fs.mkdirSync(child); } catch (error) { if (error.code!=='EEXIST') throw error; }
    }
    if (path.relative(child,safeDir(child))) throw Error('talk-folder');
    parent=child;
  }
  return parent;
}
export function talkFolder(candidate) {
  const folder=safeDir(candidate);
  if (path.relative(talkRoot(),path.dirname(folder))) throw Error('talk-folder');
  return folder;
}
export function newTalkFolder() {
  return talkFolder(fs.mkdtempSync(path.join(talkRoot(),'session-')));
}
