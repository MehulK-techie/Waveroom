#!/usr/bin/env node
// Bundles the TypeScript tests for the Electron main process and runs them with Node's test runner.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
await build({ absWorkingDir: root, entryPoints: ['test/electron/main-process.test.ts'], outfile: 'build/test/main-process.test.cjs', bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], conditions: ['node'], mainFields: ['main', 'module'], logLevel: 'warning' });
process.exit(spawnSync(process.execPath, ['--test', `${root}build/test/main-process.test.cjs`], { stdio: 'inherit' }).status ?? 1);
