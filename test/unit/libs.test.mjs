import test from 'node:test';
import assert from 'node:assert/strict';
import { driftCorrection, expectedPosition, ServerClock, YOUTUBE_TUNING } from '../../public/lib/sync.js';
import { ClipBuffer } from '../../public/lib/clip-buffer.js';
import { classifyEncoder, parsePeerStats } from '../../public/lib/encoder-stats.js';
import { keycaps, shortcutLabel, matchesShortcut, shortcutFromEvent, platformFrom } from '../../public/lib/keycaps.js';
import { meshShare, orderCodecs, displayConstraints } from '../../public/lib/profiles.js';
import { ARM_REST, DECK, FULL_SPEED, armAngle, armAngleFor, dragFraction, rampAt, ringFraction, seekTarget, speedRamp } from '../../public/lib/turntable.js';
import { withStartBitrate } from '../../public/transport.js';
import { parseInvite, deepLink } from '../../public/lib/invite.js';

// ---------- clock sync ----------
const drift = (ms, extra = {}) => driftCorrection({ actualSec: 100 + ms / 1000, expectedSec: 100, ...extra });

test('drift under 150 ms is left alone', () => {
  assert.equal(drift(0).action, 'none');
  assert.equal(drift(149).action, 'none');
  assert.equal(drift(-149).action, 'none');
});
test('drift between 150 and 400 ms nudges the rate towards the host', () => {
  const ahead = drift(200);
  assert.equal(ahead.action, 'nudge');
  assert.ok(ahead.rate < 1 && ahead.rate >= 0.92);
  const behind = drift(-390);
  assert.equal(behind.action, 'nudge');
  assert.ok(behind.rate > 1 && behind.rate <= 1.08);
});
test('drift over 400 ms snaps, but not again while the seek is still buffering', () => {
  assert.deepEqual([drift(401).action, drift(401).seekTo], ['snap', 100]);
  assert.equal(drift(-5000).action, 'snap');
  assert.equal(drift(-5000, { sinceSnapMs: 300 }).action, 'none');
  assert.equal(drift(-5000, { sinceSnapMs: 1300 }).action, 'snap');
});
test('a nudge continues until the drift has really settled', () => {
  assert.equal(drift(90, { nudging: true }).action, 'nudge');
  assert.equal(drift(30, { nudging: true }).action, 'none');
});
test('a paused player is moved, never sped up', () => {
  assert.equal(drift(300, { paused: true }).action, 'none');
  assert.equal(drift(900, { paused: true }).action, 'snap');
});
test('a simulated player converges without seeking', () => {
  let actual = 10.35; let expected = 10; let nudging = false; let snaps = 0;
  for (let i = 0; i < 40; i++) {
    const c = driftCorrection({ actualSec: actual, expectedSec: expected, nudging });
    nudging = c.action === 'nudge';
    if (c.action === 'snap') snaps++;
    actual += 0.5 * c.rate; expected += 0.5;
  }
  assert.equal(snaps, 0);
  assert.ok(Math.abs(actual - expected) < 0.05, `left ${actual - expected}`);
});
test('YouTube uses a wider snap window and no rate nudges', () => {
  assert.equal(driftCorrection({ actualSec: 0.6, expectedSec: 0 }, YOUTUBE_TUNING).action, 'none');
  assert.equal(driftCorrection({ actualSec: 1.2, expectedSec: 0 }, YOUTUBE_TUNING).action, 'snap');
});
test('expected position follows the server clock and stops at the end', () => {
  assert.equal(expectedPosition({ paused: false, positionSec: 5, updatedAt: 1000 }, 3000), 7);
  assert.equal(expectedPosition({ paused: true, positionSec: 5, updatedAt: 1000 }, 3000), 5);
  assert.equal(expectedPosition({ paused: false, positionSec: 5, updatedAt: 0 }, 60000, 20), 20);
});
test('server clock ignores slow samples', () => {
  const c = new ServerClock();
  for (let i = 0; i < 5; i++) c.add(1000 + i, 6010 + i, 1020 + i); // rtt 20, offset 5000
  c.add(2000, 7900, 3000); // one badly delayed reply
  assert.equal(Math.round(c.offset), 5000);
});

// ---------- clip buffer ----------
const GOP_US = 2e6; const FRAME_US = 1e6 / 30;
function feed(buf, seconds, { from = 0, bytes = 4000 } = {}) {
  let maxBytes = 0; let maxPackets = 0;
  for (let us = from * 1e6; us < (from + seconds) * 1e6; us += FRAME_US) {
    const key = Math.round(us / FRAME_US) % 60 === 0;
    buf.pushVideo({ key, timestampUs: Math.round(us), durationUs: Math.round(FRAME_US), data: { byteLength: key ? bytes * 6 : bytes } });
    buf.pushAudio({ key: true, timestampUs: Math.round(us), durationUs: 20000, data: { byteLength: 320 } });
    maxBytes = Math.max(maxBytes, buf.bytes); maxPackets = Math.max(maxPackets, buf.packetCount);
  }
  return { maxBytes, maxPackets };
}
test('memory stays bounded over a simulated one hour stream', () => {
  const buf = new ClipBuffer({ windowSec: 30 });
  const { maxBytes, maxPackets } = feed(buf, 3600);
  const perSecond = 30 * 4000 + 0.5 * 5 * 4000 + 30 * 320;
  assert.ok(maxBytes <= perSecond * 35, `peak ${maxBytes}`);
  assert.ok(maxPackets <= 34 * 60, `peak ${maxPackets} packets`);
  assert.ok(buf.seconds >= 30 && buf.seconds <= 32.1, `${buf.seconds}s kept`);
  assert.ok(buf.audio.length < 3000, 'evicted audio slots are compacted');
  const real = buf.gops.reduce((n, g) => n + g.packets.reduce((m, p) => m + p.data.byteLength, 0), 0) + buf.audio.filter(Boolean).reduce((n, p) => n + p.data.byteLength, 0);
  assert.equal(buf.bytes, real, 'byte accounting matches what is held');
});
test('the byte budget wins over the window', () => {
  const buf = new ClipBuffer({ windowSec: 90, maxBytes: 5e6 });
  const { maxBytes } = feed(buf, 300, { bytes: 20000 });
  assert.ok(maxBytes < 5e6 + 20000 * 66);
  assert.ok(buf.seconds < 90);
});
test('a snapshot starts on a keyframe, covers the request and is rebased to zero', () => {
  const buf = new ClipBuffer({ windowSec: 60 });
  feed(buf, 121);
  const clip = buf.snapshot(30);
  assert.equal(clip.video[0].key, true);
  assert.equal(clip.video[0].timestampUs, 0);
  assert.ok(clip.durationSec >= 30 && clip.durationSec < 30 + GOP_US / 1e6 + 0.1);
  assert.ok(clip.audio[0].timestampUs >= 0 && clip.audio[0].timestampUs < 50000);
});
test('delta frames before the first keyframe are refused', () => {
  const buf = new ClipBuffer();
  assert.equal(buf.pushVideo({ key: false, timestampUs: 0, durationUs: 1, data: { byteLength: 9 } }), false);
  assert.equal(buf.bytes, 0);
  assert.equal(buf.snapshot(), null);
});
test('audio alone cannot grow past the window', () => {
  const buf = new ClipBuffer({ windowSec: 15 });
  for (let i = 0; i < 20000; i++) buf.pushAudio({ timestampUs: i * 20000, durationUs: 20000, data: { byteLength: 100 } });
  assert.ok(buf.bytes <= 752 * 100);
});

// ---------- encoder stats ----------
test('hardware and software encoders are told apart', () => {
  for (const n of ['VideoToolbox', 'NVENC', 'MediaFoundationVideoEncodeAccelerator', 'VaapiVideoEncodeAccelerator', 'D3D12VideoEncodeAccelerator', 'ExternalEncoder (AMF)']) assert.equal(classifyEncoder(n).kind, 'hardware', n);
  for (const n of ['OpenH264', 'libvpx', 'libaom', 'FFmpeg', 'SimulcastEncoderAdapter (libvpx, libvpx)']) assert.equal(classifyEncoder(n).kind, 'software', n);
  assert.equal(classifyEncoder('MysteryChip', true).kind, 'hardware');
  assert.equal(classifyEncoder('MysteryChip', false).kind, 'software');
  assert.equal(classifyEncoder('').kind, 'unknown');
  assert.equal(classifyEncoder('unknown').kind, 'unknown');
});
test('getStats is reduced to path, bitrate, loss and encoder', () => {
  const sample = (t, bytes, lost) => [
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
    { id: 'P', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'L', remoteCandidateId: 'R', currentRoundTripTime: 0.042 },
    { id: 'L', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' },
    { id: 'R', type: 'remote-candidate', candidateType: 'host' },
    { id: 'C', type: 'codec', mimeType: 'video/H264' },
    { id: 'O', type: 'outbound-rtp', kind: 'video', timestamp: t, bytesSent: bytes, framesPerSecond: 59.6, frameHeight: 1080, frameWidth: 1920, codecId: 'C', encoderImplementation: 'OpenH264', qualityLimitationReason: 'cpu' },
    { id: 'I', type: 'inbound-rtp', kind: 'audio', timestamp: t, bytesReceived: bytes / 10, packetsReceived: 100 * (t / 1000), packetsLost: lost }
  ];
  const a = parsePeerStats(sample(1000, 0, 0));
  const b = parsePeerStats(sample(2000, 500000, 25), a.byId);
  assert.equal(b.path, 'relay');
  assert.equal(b.protocol, 'TLS');
  assert.equal(b.rttMs, 42);
  assert.equal(b.videoKbps, 4000);
  assert.equal(b.audioKbps, 400);
  assert.equal(b.lossPct, 20);
  assert.deepEqual([b.codec, b.fps, b.height, b.encoder.kind, b.limitedBy], ['H264', 60, 1080, 'software', 'cpu']);
});

// ---------- keycaps ----------
test('shortcuts show the right keycaps per platform', () => {
  assert.deepEqual(keycaps('CmdOrCtrl+Shift+K', 'darwin'), ['⇧', '⌘', 'K']);
  assert.equal(shortcutLabel('CmdOrCtrl+Alt+H', 'darwin'), '⌥⌘H');
  assert.equal(shortcutLabel('CmdOrCtrl+Shift+K', 'win32'), 'Ctrl+Shift+K');
  assert.equal(shortcutLabel('CmdOrCtrl+Alt+H', 'linux'), 'Ctrl+Alt+H');
  assert.equal(platformFrom('MacIntel'), 'darwin');
  assert.equal(platformFrom('Win32'), 'win32');
  assert.equal(platformFrom('Linux x86_64'), 'linux');
});
test('shortcut matching uses Cmd on macOS and Ctrl elsewhere', () => {
  const ev = (o) => ({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: 'K', code: 'KeyK', ...o });
  assert.ok(matchesShortcut(ev({ metaKey: true, shiftKey: true }), 'CmdOrCtrl+Shift+K', 'darwin'));
  assert.ok(!matchesShortcut(ev({ ctrlKey: true, shiftKey: true }), 'CmdOrCtrl+Shift+K', 'darwin'));
  assert.ok(matchesShortcut(ev({ ctrlKey: true, shiftKey: true }), 'CmdOrCtrl+Shift+K', 'win32'));
  assert.ok(!matchesShortcut(ev({ ctrlKey: true }), 'CmdOrCtrl+Shift+K', 'linux'));
  assert.equal(shortcutFromEvent(ev({ ctrlKey: true, altKey: true }), 'linux'), 'CmdOrCtrl+Alt+K');
  assert.equal(shortcutFromEvent(ev({ shiftKey: true }), 'linux'), null, 'Shift alone would hijack typing');
  assert.equal(shortcutFromEvent(ev({ key: 'Shift', shiftKey: true, ctrlKey: true }), 'linux'), null);
});

// ---------- profiles ----------
test('the mesh budget protects the host upload', () => {
  assert.equal(meshShare({ viewers: 1 }).mbps, 12);
  assert.equal(meshShare({ viewers: 1, remoteViewers: 1, remote: true }).mbps, 5);
  for (let n = 1; n <= 16; n++) assert.ok(meshShare({ viewers: n, remoteViewers: n, remote: true }).mbps * n <= 16.01, `${n} viewers`);
  assert.equal(meshShare({ viewers: 3, remoteViewers: 3, remote: true }).strained, false);
  assert.equal(meshShare({ viewers: 4, remoteViewers: 4, remote: true }).strained, true);
  const big = meshShare({ viewers: 8, remoteViewers: 8, remote: true });
  assert.deepEqual([big.fps, big.scaleDown], [30, 1.5]);
});
test('H.264 is offered first and nothing is dropped', () => {
  const codecs = ['VP8', 'rtx', 'VP9', 'H264', 'AV1', 'H264', 'red'].map((n, i) => ({ mimeType: `video/${n}`, i }));
  const out = orderCodecs(codecs);
  assert.deepEqual(out.slice(0, 3).map((c) => c.mimeType), ['video/H264', 'video/H264', 'video/VP8']);
  assert.equal(out.length, codecs.length);
  assert.equal(orderCodecs(codecs, 'vp9')[0].mimeType, 'video/VP9');
});
test('shared sound is never voice processed', () => {
  const { audio, video } = displayConstraints('720p30');
  assert.deepEqual([audio.echoCancellation, audio.noiseSuppression, audio.autoGainControl, audio.channelCount], [false, false, false, 2]);
  assert.deepEqual([video.height.max, video.frameRate.max], [720, 30]);
});

// ---------- invites ----------
test('codes, links and deep links are understood', () => {
  assert.deepEqual(parseInvite(' abcd '), { code: 'ABCD', server: '' });
  assert.deepEqual(parseInvite('https://x.trycloudflare.com/?room=ab2d'), { code: 'AB2D', server: 'https://x.trycloudflare.com' });
  assert.deepEqual(parseInvite('waveroom://join/AB2D'), { code: 'AB2D', server: '' });
  assert.deepEqual(parseInvite('waveroom://join/AB2D/'), { code: 'AB2D', server: '' });
  assert.deepEqual(parseInvite(deepLink('AB2D', 'https://r.example.com')), { code: 'AB2D', server: 'https://r.example.com' });
});
test('hostile or broken invites are refused', () => {
  assert.equal(parseInvite('waveroom://settings/x'), null);
  assert.deepEqual(parseInvite('waveroom://join/AB2D?server=javascript:alert(1)'), { code: 'AB2D', server: '' });
  assert.deepEqual(parseInvite('waveroom://join/AB2D?server=file:///etc/passwd'), { code: 'AB2D', server: '' });
  assert.equal(parseInvite('waveroom://join/%E0%A4%A'), null);
  assert.equal(parseInvite('hello there'), null);
  assert.equal(parseInvite(''), null);
});

// ---------- broadcast start bitrate ----------
test('start bitrate goes on every video codec and leaves audio and retransmission alone', () => {
  const sdp = ['a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:102 H264/90000', 'a=fmtp:102 packetization-mode=1', 'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96', ''].join('\r\n');
  const out = withStartBitrate(sdp, 3000).split('\r\n');
  assert.ok(out.includes('a=fmtp:111 minptime=10'));
  assert.ok(out.includes('a=fmtp:97 apt=96'));
  assert.ok(out.includes('a=fmtp:102 packetization-mode=1;x-google-start-bitrate=3000'));
  assert.equal(out[out.indexOf('a=rtpmap:96 VP8/90000') + 1], 'a=fmtp:96 x-google-start-bitrate=3000');
});

// ---------- turntable ----------
const close = (a, b, tolerance = 1e-3) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not close to ${b}`);
test('the record speeds up, holds 33⅓ rpm and slows down without a jump', () => {
  const up = speedRamp(10, 0, FULL_SPEED);
  close(rampAt(up, 0).angle, 10);
  close(rampAt(up, up.ms - 0.001).angle, rampAt(up, up.ms).angle);
  close(rampAt(up, up.ms + 60000).angle - rampAt(up, up.ms).angle, 33.3333 * 360, 0.1);
  const mid = rampAt(up, up.ms / 2); // paused while still speeding up
  const down = speedRamp(mid.angle, mid.speed, 0);
  close(rampAt(down, 0).angle, mid.angle);
  close(rampAt(down, 0).speed, mid.speed);
  assert.ok(down.ms < speedRamp(0, FULL_SPEED, 0).ms);
  assert.equal(rampAt(down, down.ms + 5000).speed, 0);
  close(rampAt(down, down.ms + 5000).angle, mid.angle + down.sweep);
  assert.equal(speedRamp(0, 0, FULL_SPEED).easing, 'cubic-bezier(0.33333, 0.00000, 0.66667, 0.33333)');
  assert.equal(speedRamp(0, FULL_SPEED, 0).easing, 'cubic-bezier(0.33333, 0.66667, 0.66667, 1.00000)');
});
test('the needle starts on the outer groove, moves inward and rests off the record', () => {
  const radius = (deg) => {
    const a = deg * Math.PI / 180;
    return Math.hypot(DECK.pivotX - DECK.arm * Math.sin(a) - DECK.cx, DECK.pivotY + DECK.arm * Math.cos(a) - DECK.cy);
  };
  close(radius(armAngleFor(30)), 30);
  close(radius(armAngle(0)), 46.5);
  close(radius(armAngle(1)), 21);
  assert.ok(armAngle(0.5) > armAngle(0.4));
  assert.ok(radius(ARM_REST) > DECK.disc + 3);
  assert.equal(armAngle(NaN), armAngle(0));
});
test('the ring runs clockwise from the top and does not wrap while dragging', () => {
  close(ringFraction(0, -5), 0);
  close(ringFraction(5, 0), 0.25);
  close(ringFraction(-5, 0), 0.75);
  assert.equal(dragFraction(0.97, 0.02), 1);
  assert.equal(dragFraction(0.03, 0.98), 0);
  assert.equal(dragFraction(0.4, 0.6), 0.6);
  assert.equal(seekTarget(1, 200), 199);
  assert.equal(seekTarget(0.5, 200), 100);
  assert.equal(seekTarget(1, 0.5), 0);
});
