import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PickerQueue, resolveCapture, type CaptureDeps } from '../../electron/capture';
import { Library } from '../../electron/library';
import { captureStrategy, deepLinkFrom, launchPlan, loopbackAvailable, macosMajor, updateSupport, windowChrome } from '../../electron/platform';
import { DisplayWake } from '../../electron/power';
import { parseRange } from '../../electron/range';
import { remux } from '../../electron/remux';
import { defaults, sanitize, SettingsStore } from '../../electron/settings';

const base = defaults('/home/x/Videos');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wave-test-'));
const sw = (p: ReturnType<typeof launchPlan>, name: string) => p.switches.find(([n]) => n === name)?.[1] ?? '';

// ---------- platform branches ----------
test('each OS gets exactly one share dialog', () => {
  assert.equal(captureStrategy('darwin', { wayland: false, osRelease: '24.1.0' }), 'system-picker');
  assert.equal(captureStrategy('darwin', { wayland: false, osRelease: '23.5.0' }), 'custom-picker');
  assert.equal(captureStrategy('win32', { wayland: false, osRelease: '10.0.26100' }), 'custom-picker');
  assert.equal(captureStrategy('linux', { wayland: true, osRelease: '6.17.0' }), 'portal');
  assert.equal(captureStrategy('linux', { wayland: false, osRelease: '6.17.0' }), 'custom-picker');
});
test('macOS versions and system audio support', () => {
  assert.deepEqual(['22.6.0', '23.1.0', '24.0.0', '25.2.0'].map(macosMajor), [13, 14, 15, 26]);
  assert.equal(loopbackAvailable('darwin', '23.1.0'), false);
  assert.equal(loopbackAvailable('darwin', '23.2.0'), true);
  assert.equal(loopbackAvailable('win32', '10.0.19045'), true);
  assert.equal(loopbackAvailable('linux', '6.17.0'), true);
});
test('Wayland is detected and XWayland can be forced', () => {
  const wl = launchPlan('linux', { XDG_SESSION_TYPE: 'wayland' }, base);
  assert.ok(wl.wayland && sw(wl, 'enable-features').includes('WebRTCPipeWireCapturer') && sw(wl, 'enable-features').includes('GlobalShortcutsPortal'));
  assert.equal(launchPlan('linux', { WAYLAND_DISPLAY: 'wayland-0' }, base).wayland, true);
  const x = launchPlan('linux', { XDG_SESSION_TYPE: 'wayland' }, { ...base, linuxBackend: 'xwayland' });
  assert.deepEqual([x.wayland, x.relaunchArg], [false, '--ozone-platform=x11']);
  assert.equal(launchPlan('linux', { XDG_SESSION_TYPE: 'x11' }, base).wayland, false);
});
test('GPU settings turn into the right switches', () => {
  assert.equal(launchPlan('linux', {}, { ...base, linuxBackend: 'software' }).disableHardwareAcceleration, true);
  assert.ok(sw(launchPlan('linux', {}, { ...base, linuxBackend: 'wayland-vaapi' }), 'enable-features').includes('AcceleratedVideoEncoder'));
  assert.equal(launchPlan('win32', {}, base).switches.length, 0);
  assert.equal(sw(launchPlan('win32', {}, { ...base, shareCompatibility: true }), 'disable-features'), 'D3D12VideoEncodeAccelerator,D3D12SharedImageEncode');
  assert.equal(launchPlan('darwin', {}, { ...base, shareCompatibility: true }).switches.length, 0);
});
test('window chrome is native per OS', () => {
  assert.equal(windowChrome('darwin').titleBarStyle, 'hiddenInset');
  assert.equal(windowChrome('win32').titleBarOverlay?.color, '#0B0D12');
  assert.deepEqual(windowChrome('linux'), {});
});
test('only installs that can replace themselves offer updates', () => {
  assert.equal(updateSupport('linux', { packaged: true, env: {}, packageType: '' }).ok, false);
  assert.equal(updateSupport('linux', { packaged: true, env: { APPIMAGE: '/x.AppImage' }, packageType: '' }).ok, true);
  assert.equal(updateSupport('linux', { packaged: true, env: {}, packageType: 'rpm' }).ok, true);
  assert.equal(updateSupport('win32', { packaged: true, env: {}, packageType: '' }).ok, true);
  assert.equal(updateSupport('win32', { packaged: false, env: {}, packageType: '' }).ok, false);
});
test('deep links are found in process arguments', () => {
  assert.equal(deepLinkFrom(['/app', '--flag', 'waveroom://join/ABCD']), 'waveroom://join/ABCD');
  assert.equal(deepLinkFrom(['/app']), '');
});

// ---------- capture ----------
type Src = Awaited<ReturnType<CaptureDeps['getSources']>>[number];
const source = (id: string) => ({ id, name: id, display_id: '', appIcon: null, thumbnail: { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AA' } }) as unknown as Src;
function deps(over: Partial<CaptureDeps>) {
  const calls: unknown[] = []; const errors: string[] = []; const picks: unknown[] = [];
  const d: CaptureDeps = {
    platform: 'linux', osRelease: '6.17.0', wayland: true,
    getSources: async (o) => { calls.push(o); return [source('screen:0:0'), source('window:7:0')]; },
    pick: async (s, a) => { picks.push([s, a]); return { sourceId: 'window:7:0', audio: true }; },
    onError: (m) => errors.push(m), takeSelfRequest: () => false, ...over
  };
  return { d, calls, errors, picks };
}
const req = { frame: null, audioRequested: true, videoRequested: true };
test('Wayland: one portal call, no thumbnails, no second picker', async () => {
  const { d, calls, picks } = deps({});
  const r = await resolveCapture(req, d);
  assert.deepEqual(calls, [{ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }]);
  assert.equal(picks.length, 0);
  assert.equal(r?.audio, 'loopback');
});
test('Wayland: cancelling the portal is a clean cancel', async () => {
  assert.equal(await resolveCapture(req, deps({ getSources: async () => [] }).d), null);
  assert.equal(await resolveCapture(req, deps({ getSources: async () => { throw new Error('portal'); } }).d), null);
});
test('Windows: own picker with thumbnails and loopback audio', async () => {
  const { d, picks } = deps({ platform: 'win32', wayland: false, osRelease: '10.0.26100' });
  const r = await resolveCapture(req, d);
  assert.equal((r?.video as Src).id, 'window:7:0');
  assert.equal(r?.audio, 'loopback');
  assert.equal((picks[0] as [{ thumbnail: string }[], boolean])[0][0]!.thumbnail.startsWith('data:'), true);
  const muted = await resolveCapture(req, deps({ platform: 'win32', wayland: false, pick: async () => ({ sourceId: 'screen:0:0', audio: false }) }).d);
  assert.equal('audio' in muted!, false);
  assert.equal(await resolveCapture(req, deps({ platform: 'win32', wayland: false, pick: async () => ({ sourceId: null, audio: false }) }).d), null);
});
test('old macOS: no loopback offered, blocked capture explains itself', async () => {
  const { d, picks } = deps({ platform: 'darwin', wayland: false, osRelease: '23.1.0' });
  const r = await resolveCapture(req, d);
  assert.equal((picks[0] as [unknown, boolean])[1], false);
  assert.equal('audio' in r!, false);
  const blocked = deps({ platform: 'darwin', wayland: false, osRelease: '23.1.0', getSources: async () => [] });
  assert.equal(await resolveCapture(req, blocked.d), null);
  assert.match(blocked.errors[0]!, /Screen Recording/);
});
test('a newer share request cancels the one still waiting', async () => {
  const shown: number[] = [];
  const q = new PickerQueue((r) => { shown.push(r.id); return true; });
  const first = q.ask([], true); const second = q.ask([], true);
  assert.equal((await first).sourceId, null);
  q.answer(shown[1]!, { sourceId: 'screen:0', audio: true });
  assert.equal((await second).sourceId, 'screen:0');
  assert.equal((await new PickerQueue(() => false).ask([], true)).sourceId, null, 'no window to show it in');
});

// ---------- power ----------
test('the display blocker is acquired once and always released', () => {
  const live = new Set<number>(); let started = 0;
  const wake = new DisplayWake({ start: () => { live.add(++started); return started; }, stop: (id) => live.delete(id), isStarted: (id) => live.has(id) });
  const on = { inRoom: true, watching: true, recording: false };
  wake.update(on); wake.update(on); wake.update({ ...on, recording: true });
  assert.deepEqual([started, live.size], [1, 1]);
  wake.update({ inRoom: true, watching: false, recording: false });
  assert.equal(live.size, 0);
  wake.update({ inRoom: true, watching: false, recording: true });
  wake.update({ inRoom: false, watching: true, recording: true });
  assert.equal(live.size, 0, 'leaving the room releases it');
  wake.release(); wake.release();
  assert.equal(started, 2);
});

// ---------- settings ----------
test('bad settings are ignored and launch settings ask for a restart', () => {
  const s = sanitize({ hardwareAcceleration: 'no', linuxBackend: 'evil', libraryDir: 'relative', shortcuts: { mute: 'K', clip: 'CmdOrCtrl+Alt+C' }, extra: 1 }, base);
  assert.deepEqual([s.hardwareAcceleration, s.linuxBackend, s.libraryDir, s.shortcuts.mute, s.shortcuts.clip], [true, 'auto', base.libraryDir, base.shortcuts.mute, 'CmdOrCtrl+Alt+C']);
  assert.equal('extra' in s, false);
  const dir = temp(); const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{ half');
  const store = new SettingsStore(file, dir);
  store.set({ minimizeToTray: false });
  assert.equal(store.restartNeeded, false);
  store.set({ hardwareAcceleration: false });
  assert.equal(store.restartNeeded, true);
  const again = new SettingsStore(file, dir);
  assert.deepEqual([again.value.hardwareAcceleration, again.value.minimizeToTray, again.restartNeeded], [false, false, false]);
});

// ---------- range ----------
test('byte ranges', () => {
  assert.equal(parseRange(null, 100), null);
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=10-500', 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange('bytes=-5', 100), { start: 95, end: 99 });
  for (const bad of ['bytes=100-', 'bytes=9-2', 'bytes=-', 'items=0-1', 'bytes=0-1,4-5']) assert.equal(parseRange(bad, 100), 'invalid', bad);
});

// ---------- library ----------
const item = { kind: 'recording' as const, title: 'Movie / night: "2"', mime: 'video/webm', room: 'ABCD', mode: 'movie' };
const copy = async (a: string, b: string) => { fs.copyFileSync(a, b); return { durationMs: 1234 }; };
test('chunks are streamed to disk in order and sealed', async () => {
  const dir = temp(); const lib = new Library(path.join(dir, 'i.json'), () => dir, copy);
  const id = await lib.begin(item);
  const sizes = await Promise.all(['aa', 'bbb', 'c'].map((s) => lib.append(id, Buffer.from(s))));
  assert.equal(sizes.at(-1), 6);
  assert.equal(lib.list().length, 0, 'not listed while recording');
  const done = await lib.finish(id, { durationMs: 9, thumbnail: 'javascript:x' });
  assert.equal(fs.readFileSync(done!.file, 'utf8'), 'aabbbc');
  assert.deepEqual([done!.durationMs, done!.size, done!.thumbnail], [1234, 6, '']);
  assert.equal(path.dirname(done!.file), path.join(dir, 'Recordings'));
  assert.ok(!/[/:"]/.test(path.basename(done!.file)));
  assert.equal(await lib.finish(id, { durationMs: 1, thumbnail: '' }), null, 'finishing twice is harmless');
  await assert.rejects(lib.append(id, Buffer.from('x')));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'Recordings')).filter((f) => f.endsWith('.part')), []);
});
test('an abrupt quit keeps everything written so far', async () => {
  const dir = temp(); const index = path.join(dir, 'i.json');
  const a = new Library(index, () => dir, copy);
  await a.append(await a.begin(item), Buffer.from('half a movie'));
  await a.begin(item); // started, nothing written yet
  const b = new Library(index, () => dir, copy); // the next launch
  assert.equal(await b.recover(), 1);
  assert.equal(fs.readFileSync(b.list()[0]!.file, 'utf8'), 'half a movie');
  const c = new Library(path.join(dir, 'j.json'), () => dir, copy);
  await c.append(await c.begin(item), Buffer.from('open'));
  await c.finishAll();
  assert.equal(c.active, false);
  assert.equal(c.list().length, 1);
});
test('if finalizing fails, the raw capture is kept', async () => {
  const dir = temp(); const lib = new Library(path.join(dir, 'i.json'), () => dir, async (_a, b) => { fs.writeFileSync(b, 'junk'); throw new Error('no'); });
  const id = await lib.begin(item);
  await lib.append(id, Buffer.from('raw'));
  const done = await lib.finish(id, { durationMs: 700, thumbnail: '' });
  assert.equal(fs.readFileSync(done!.file, 'utf8'), 'raw');
  assert.equal(done!.durationMs, 700);
  assert.equal(fs.readdirSync(path.dirname(done!.file)).length, 1);
});
test('positioned writes, rename, collisions, discard and deleted files', async () => {
  const dir = temp(); const lib = new Library(path.join(dir, 'i.json'), () => dir, copy);
  const mk = async (text: string) => { const id = await lib.begin({ ...item, kind: 'clip' }); await lib.writeAt(id, Buffer.from('____'), 0); await lib.writeAt(id, Buffer.from(text), 1); return (await lib.finish(id, { durationMs: 0, thumbnail: '' }))!; };
  const one = await mk('x'); const two = await mk('y');
  assert.equal(fs.readFileSync(one.file, 'utf8'), '_x__');
  assert.notEqual(one.file, two.file);
  const r1 = await lib.rename(one.id, '../../Best laugh'); const r2 = await lib.rename(two.id, '../../Best laugh');
  assert.equal(path.dirname(r1!.file), path.join(dir, 'Clips'), 'a title cannot leave the folder');
  assert.notEqual(r1!.file, r2!.file);
  const gone = await lib.begin(item); await lib.append(gone, Buffer.from('z')); await lib.discard(gone);
  assert.equal(fs.readdirSync(path.join(dir, 'Recordings')).length, 0);
  fs.rmSync(r1!.file);
  assert.deepEqual(lib.list().map((x) => x.id), [two.id]);
});
test('remux gives a recording a real duration (needs ffmpeg)', async (t) => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { t.skip('ffmpeg not installed'); return; }
  const dir = temp(); const src = path.join(dir, 'a.webm'); const out = path.join(dir, 'b.webm');
  // `-live 1` writes what MediaRecorder writes: no duration and no cues.
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=15:d=3', '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libvpx', '-c:a', 'libopus', '-live', '1', src]);
  const probe = (f: string) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim();
  assert.equal(probe(src), 'N/A');
  const { durationMs } = await remux(src, out, 'video/webm');
  assert.ok(Math.abs(durationMs - 3000) < 120);
  assert.ok(Math.abs(Number(probe(out)) - 3) < 0.15);
});
