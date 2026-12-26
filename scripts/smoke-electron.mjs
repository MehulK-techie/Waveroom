#!/usr/bin/env node
// Starts a packaged build once and checks that its window, bridge and room server answer. No test framework needed.
//   node scripts/smoke-electron.mjs dist-desktop/linux-unpacked/waveroom
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exe = path.resolve(process.argv[2] || '');
const profile = mkdtempSync(path.join(tmpdir(), 'waveroom-smoke-'));
const port = 9400 + Math.floor(Math.random() * 400);
const app = spawn(exe, ['--no-sandbox', `--remote-debugging-port=${port}`], { env: { ...process.env, WAVEROOM_USER_DATA: profile }, stdio: 'inherit' });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function check() {
  let page;
  for (let i = 0; i < 120 && !page; i++) {
    if (app.exitCode !== null) throw new Error(`The app exited with code ${app.exitCode}`);
    page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json(), () => []).then((list) => list.find((p) => p.type === 'page' && p.url.startsWith('http://127.0.0.1')));
    if (!page) await wait(250);
  }
  if (!page) throw new Error('No window appeared within 30 seconds');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const answer = new Promise((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(e.data)); });
  const expression = `(async () => {
    while (document.readyState !== 'complete') await new Promise((r) => setTimeout(r, 50));
    const info = await window.waveDesktop.invoke('app:info');
    return JSON.stringify({ version: info.version, packaged: info.packaged, node: typeof require, lounge: Boolean(document.querySelector('#movieNightBtn')), rooms: (await fetch('/api/rooms')).status });
  })()`;
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const { result } = await answer;
  ws.close();
  const got = JSON.parse(result.result.value);
  console.log('[smoke]', got);
  if (!got.packaged || !got.lounge || got.rooms !== 200 || got.node !== 'undefined') throw new Error('The packaged app is not healthy');
}

let failed = false;
try { await check(); } catch (err) {
  failed = true;
  console.error('[smoke]', err.message);
  try { console.error(readFileSync(path.join(profile, 'logs', 'main.log'), 'utf8')); } catch { /* no log yet */ }
}
app.kill();
await Promise.race([new Promise((r) => { app.once('exit', r); }), wait(8000)]);
app.kill('SIGKILL');
rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
