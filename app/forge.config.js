const {FusesPlugin} = require('@electron-forge/plugin-fuses');
const {FuseVersion,FuseV1Options:F} = require('@electron/fuses');
const fs = require('node:fs');
const path = require('node:path');

// Package offline from the archive used by the approved installation.
const cache=process.env.electron_config_cache || path.join(process.env.LOCALAPPDATA,'electron','Cache');
const zip='electron-v'+require('electron/package.json').version+'-win32-x64.zip';
const zipDir=[cache,...fs.readdirSync(cache).map(name=>path.join(cache,name))]
  .find(dir=>fs.existsSync(path.join(dir,zip)));
if (!zipDir) throw Error('Installed Electron archive unavailable');

module.exports = {
  packagerConfig: {
    name:'DeliveryLoop',
    electronZipDir:zipDir,
    prune:false,
    extraResource:['build/helper','assets/tray.ico'],
    asar:{unpack:'**/node_modules/{koffi,@koromix/koffi-win32-x64}/**/*'},
    ignore:[/^\/(?:helper|build|src|test|gate|scripts|out|assets)(?:\/|$)/,
      /^\/node_modules\/(?!koffi(?:\/|$)|@koromix(?:\/|$))/,
      /^\/node_modules\/@koromix\/(?!koffi-win32-x64(?:\/|$))/,
      /^\/node_modules\/@anthropic-ai\/claude-agent-sdk(?:-win32-x64)?(?:\/|$)/]
  },
  plugins:[new FusesPlugin({version:FuseVersion.V1,strictlyRequireAllFuses:false,
    [F.RunAsNode]:false,[F.EnableCookieEncryption]:false,[F.EnableNodeOptionsEnvironmentVariable]:false,
    [F.EnableNodeCliInspectArguments]:true,[F.EnableEmbeddedAsarIntegrityValidation]:false,
    [F.OnlyLoadAppFromAsar]:false,[F.LoadBrowserProcessSpecificV8Snapshot]:false,
    [F.GrantFileProtocolExtraPrivileges]:true})]
};
