#!/usr/bin/env node
// Bundles the Electron main process and preload into build/electron/. Run `npm run build` first for the room server.
import { build } from 'esbuild';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
rmSync(`${root}build/electron`, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: { main: 'electron/main.ts', preload: 'electron/preload.ts' },
  outdir: 'build/electron',
  outExtension: { '.js': '.cjs' },
  bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'],
  conditions: ['node'], mainFields: ['main', 'module'], sourcemap: 'linked', legalComments: 'linked', logLevel: 'warning'
});
// So that `electron build/electron` starts with the real name and version during development.
const { version } = JSON.parse(readFileSync(`${root}package.json`, 'utf8'));
writeFileSync(`${root}build/electron/package.json`, JSON.stringify({ name: 'waveroom', productName: 'WaveRoom', version, main: 'main.cjs' }));
console.log('[build] build/electron/main.cjs + preload.cjs');
