import {build} from 'esbuild';

await build({
  entryPoints: {main:'src/main/index.ts', preload:'src/preload/index.ts'},
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
  external: ['electron','koffi','@koromix/koffi-win32-x64'], outdir: '.vite/build'
});
