import {defineConfig} from 'vite';

export default defineConfig({
  root: 'src/window',
  base: './',
  oxc: {jsx: {runtime: 'automatic'}},
  build: {outDir: '../../.vite/renderer', emptyOutDir: true, modulePreload: {polyfill: false}}
});
