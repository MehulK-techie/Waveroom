#!/usr/bin/env node
// Downloads a pinned, checksum-verified Node.js runtime into src-tauri/binaries/ using Tauri's
// sidecar naming (node-<target-triple>[.exe]). The desktop app runs the bundled WaveRoom server
// with it, so users never need Node.js installed.
//
//   node scripts/fetch-node.mjs                                  # current Rust host triple
//   node scripts/fetch-node.mjs --target aarch64-apple-darwin
//   node scripts/fetch-node.mjs --optional   # warn instead of failing (dev / cargo check)
//   node scripts/fetch-node.mjs --force      # re-download even if present
//
// The binary is gitignored; installers built by `tauri build` embed it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const NODE_VERSION = 'v26.15.0'; // Node.js LTS ("Lithium")
const BASE = `https://nodejs.org/dist/${NODE_VERSION}`;

/** Rust target triple -> nodejs.org archive + the node binary inside it. */
const PLANS = {
  'x86_64-pc-windows-msvc': { plat: 'win-x64', ext: 'zip', member: 'node.exe', exe: '.exe' },
  'aarch64-pc-windows-msvc': { plat: 'win-arm64', ext: 'zip', member: 'node.exe', exe: '.exe' },
  'x86_64-pc-windows-gnu': { plat: 'win-x64', ext: 'zip', member: 'node.exe', exe: '.exe' },
  'x86_64-unknown-linux-gnu': { plat: 'linux-x64', ext: 'tar.xz', member: 'bin/node', exe: '' },
  'aarch64-unknown-linux-gnu': { plat: 'linux-arm64', ext: 'tar.xz', member: 'bin/node', exe: '' },
  'aarch64-apple-darwin': { plat: 'darwin-arm64', ext: 'tar.gz', member: 'bin/node', exe: '' },
  'x86_64-apple-darwin': { plat: 'darwin-x64', ext: 'tar.gz', member: 'bin/node', exe: '' },
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binDir = join(root, 'src-tauri', 'binaries');
const cacheDir = join(root, 'node_modules', '.cache', 'waveroom-node');
const args = process.argv.slice(2);
const optional = args.includes('--optional');
const force = args.includes('--force');
const targetArg = args.includes('--target') ? args[args.indexOf('--target') + 1] : process.env.TAURI_ENV_TARGET_TRIPLE;

const log = (msg) => console.log(`[node-sidecar] ${msg}`);

function hostTriple() {
  try {
    const m = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host:\s*(\S+)/m);
    if (m) return m[1];
  } catch {
    /* rustc not installed */
  }
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function main() {
  const target = targetArg || hostTriple();
  const plan = PLANS[target];
  if (!plan) throw new Error(`No Node.js build mapped for target ${target}`);
  const outFile = join(binDir, `node-${target}${plan.exe}`);
  const stamp = `${outFile}.version`;
  if (!force && existsSync(outFile) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === NODE_VERSION) {
    log(`${NODE_VERSION} already present for ${target}`);
    return;
  }

  mkdirSync(binDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  const folder = `node-${NODE_VERSION}-${plan.plat}`;
  const archive = `${folder}.${plan.ext}`;
  const archivePath = join(cacheDir, archive);

  // Verify against nodejs.org's published SHASUMS256.txt.
  const sums = await (await fetch(`${BASE}/SHASUMS256.txt`)).text();
  const line = sums.split('\n').find((l) => l.trim().endsWith(`  ${archive}`));
  if (!line) throw new Error(`${archive} is not listed in ${BASE}/SHASUMS256.txt`);
  const expected = line.split(/\s+/)[0];

  if (!existsSync(archivePath) || sha256(archivePath) !== expected) {
    log(`downloading ${BASE}/${archive}`);
    await download(`${BASE}/${archive}`, archivePath);
  }
  const actual = sha256(archivePath);
  if (actual !== expected) {
    rmSync(archivePath, { force: true });
    throw new Error(`checksum mismatch for ${archive}: expected ${expected}, got ${actual}`);
  }

  const extractDir = join(cacheDir, `${folder}-x`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  // bsdtar (Windows 10+, macOS) reads .zip; GNU tar on Linux reads .tar.xz.
  execFileSync('tar', ['-xf', archivePath, '-C', extractDir, `${folder}/${plan.member}`], { stdio: 'inherit' });
  copyFileSync(join(extractDir, folder, plan.member), outFile);
  if (!plan.exe) chmodSync(outFile, 0o755);
  writeFileSync(stamp, NODE_VERSION);
  rmSync(extractDir, { recursive: true, force: true });
  log(`${NODE_VERSION} -> ${outFile} (sha256 of archive verified)`);
}

main().catch((err) => {
  if (optional) {
    console.warn(`[node-sidecar] skipped: ${err.message}`);
    process.exit(0);
  }
  console.error(`[node-sidecar] ${err.message}`);
  process.exit(1);
});
