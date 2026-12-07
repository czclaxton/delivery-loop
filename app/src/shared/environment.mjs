// @ts-check
const allowed = new Set(('PATH PATHEXT SystemRoot SystemDrive WINDIR COMSPEC TEMP TMP LOCALAPPDATA APPDATA ' +
  'USERPROFILE HOMEDRIVE HOMEPATH USERNAME USERDOMAIN ProgramFiles ProgramFiles(x86) ProgramW6432 ' +
  'ProgramData PUBLIC ALLUSERSPROFILE CLAUDE_CONFIG_DIR CODEX_HOME').toUpperCase().split(' '));

/** @param {NodeJS.ProcessEnv} [source] */
export function launchEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key,value]) =>
    typeof value === 'string' && allowed.has(key.toUpperCase())));
}
/** Preserve SDK settings added after the environment boundary. @param {NodeJS.ProcessEnv} source */
export function sdkEnv(source) {
  return Object.fromEntries(Object.entries(source).filter(([key,value]) =>
    typeof value === 'string' && !/^(?:ELECTRON_|CHROME_|NODE_OPTIONS$)/i.test(key)));
}
