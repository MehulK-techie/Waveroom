#!/usr/bin/env node
// Bundles the WaveRoom server into build/server/ for the desktop app:
//   build/server/server.cjs   server.js + media-bridge.js + express/ws/qrcode/selfsigned in one file
//   build/server/public/      the web client
//   build/server/scripts/     Windows media-key / now-playing PowerShell helpers
// The Tauri shell ships this folder as a resource and runs it with the bundled Node runtime.
//
//   npm run build
import { build } from 'esbuild';
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build', 'server');

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'scripts'), { recursive: true });

// Fails the build on a syntax error in the browser client (it is served as-is, not bundled).
await build({
  entryPoints: [join(root, 'public', 'app.js'), join(root, 'public', 'transport.js')],
  bundle: false,
  write: false,
  outdir: join(root, 'build', '.check'),
  format: 'esm',
  logLevel: 'warning',
});

await build({
  entryPoints: [join(root, 'server.js')],
  outfile: join(out, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // ws loads these optional native speedups in a try/catch; the pure-JS fallback is used without them.
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'linked',
  logLevel: 'warning',
  // express 4 resolves view engines with a dynamic require(); WaveRoom renders no views.
  logOverride: { 'indirect-require': 'silent' },
});

cpSync(join(root, 'public'), join(out, 'public'), { recursive: true });
for (const f of readdirSync(join(root, 'scripts'))) {
  if (f.endsWith('.ps1')) cpSync(join(root, 'scripts', f), join(out, 'scripts', f));
}

const kb = (p) => `${Math.round(statSync(p).size / 1024)} KB`;
console.log(`[build] build/server/server.cjs (${kb(join(out, 'server.cjs'))}) + public/ + scripts/`);
