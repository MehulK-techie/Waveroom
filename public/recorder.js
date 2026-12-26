// Recording and instant clips. One compositor draws what the room is showing and one audio graph mixes what you hear.
// Full recordings go through MediaRecorder to disk every two seconds. Instant clips keep the last seconds as encoded
// packets in a bounded ring buffer, so saving a clip never has to re-encode anything.
import {
  $, state, prefs, savePrefs, desktop, on, emit, wsSend, showToast, drawRecordingFrame, personVolume, mediaGain, isMod, exitTasks, fileStamp, liveAnalyser, server
} from '/app.js';
import { ClipBuffer } from '/lib/clip-buffer.js';
import { openWriter } from '/library.js';

const FPS = 30;
const SLICE_MS = 2000;
const KEYFRAME_US = 2e6;
const CLIP_SIZE = { width: 1280, height: 720 };
const REC_SIZES = { '1080p': { width: 1920, height: 1080, bps: 8e6 }, '720p': { width: 1280, height: 720, bps: 4e6 } };

// -------------------- What is on stage --------------------
const selfView = { stream: null, video: null, pending: false };

/** A YouTube player, or a video from another website, can't be drawn into a canvas. The desktop app films its own window instead. */
function needsSelfView() {
  if (state.streamMode === 'youtube') return true;
  const cm = $('cloudMediaPlayer');
  if (state.streamMode !== 'cloud-media' || cm.classList.contains('hidden') || !cm.src || cm.src.startsWith('blob:')) return false;
  const origin = new URL(cm.src, location.href).origin;
  return origin !== location.origin && !(server.base && cm.src.startsWith(server.base));
}
async function openSelfView() {
  if (!desktop || selfView.stream || selfView.pending) return;
  selfView.pending = true;
  try {
    await desktop.invoke('capture:armSelf');
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: FPS }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    if (!compositor.targets.size) { stream.getTracks().forEach((t) => t.stop()); return; }
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    Object.assign(selfView, { stream, video });
  } catch {
    showToast('This player can’t be captured right now');
  } finally { selfView.pending = false; }
}
function closeSelfView() {
  selfView.stream?.getTracks().forEach((t) => t.stop());
  Object.assign(selfView, { stream: null, video: null });
}

function drawText(ctx, text, x, y, font, color, maxWidth) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y, maxWidth);
}
const levels = new Uint8Array(64);
function drawDeck(ctx, w, h) {
  ctx.fillStyle = '#0B0D12';
  ctx.fillRect(0, 0, w, h);
  const analyser = liveAnalyser();
  if (analyser) {
    analyser.getByteFrequencyData(levels);
    ctx.fillStyle = 'rgba(242, 169, 59, 0.4)';
    const step = w / 48;
    for (let i = 0; i < 48; i++) {
      const bar = Math.max(4, (levels[Math.floor(Math.abs(i - 24) * 1.6)] / 255) * h * 0.4);
      ctx.fillRect(i * step + step * 0.25, h - bar, step * 0.5, bar);
    }
  }
  drawText(ctx, $('nowPlayingTitle').textContent, w / 2, h * 0.42, `600 ${Math.round(h / 16)}px Geist, system-ui, sans-serif`, '#F1F2F5', w * 0.86);
  drawText(ctx, $('nowPlayingArtist').textContent, w / 2, h * 0.52, `400 ${Math.round(h / 30)}px Geist, system-ui, sans-serif`, '#A7ACB8', w * 0.86);
}
function paint(ctx, w, h) {
  if (needsSelfView()) {
    const v = selfView.video;
    ctx.fillStyle = '#0B0D12';
    ctx.fillRect(0, 0, w, h);
    if (v && v.videoWidth) {
      // Cut the stage out of the picture of the whole window.
      const r = $('cinemaBox').getBoundingClientRect();
      const k = v.videoWidth / window.innerWidth;
      const scale = Math.min(w / r.width, h / r.height);
      ctx.drawImage(v, r.left * k, r.top * k, r.width * k, r.height * k, (w - r.width * scale) / 2, (h - r.height * scale) / 2, r.width * scale, r.height * scale);
    } else {
      drawText(ctx, desktop ? 'Starting…' : 'This player can only be recorded in the desktop app', w / 2, h / 2, `500 ${Math.round(h / 26)}px system-ui, sans-serif`, '#A7ACB8', w * 0.9);
    }
    return;
  }
  if (!$('audioOnlyStage').classList.contains('hidden')) drawDeck(ctx, w, h);
  else drawRecordingFrame(ctx, w, h);
}

// -------------------- Compositor clock --------------------
const compositor = {
  targets: new Map(), // name -> { canvas, ctx, frame }
  worker: null,
  add(name, { width, height }, frame) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const t = { canvas, ctx: canvas.getContext('2d', { alpha: false }), frame };
    this.targets.set(name, t);
    if (!this.worker) {
      this.worker = new Worker('/lib/timer-worker.js');
      this.worker.onmessage = () => {
        for (const x of this.targets.values()) { paint(x.ctx, x.canvas.width, x.canvas.height); x.frame?.(); }
      };
      this.worker.postMessage(1000 / FPS);
    }
    return t;
  },
  remove(name) {
    this.targets.delete(name);
    if (this.targets.size || !this.worker) return;
    this.worker.terminate();
    this.worker = null;
    closeSelfView();
  }
};
function thumbnail(canvas) {
  const small = document.createElement('canvas');
  small.width = 320;
  small.height = 180;
  small.getContext('2d').drawImage(canvas, 0, 0, 320, 180);
  try { return small.toDataURL('image/jpeg', 0.7); } catch { return ''; }
}

// -------------------- Audio mix --------------------
// Same loudness you hear: muted people are silent, each person keeps their own slider, and the movie keeps its own.
const mix = { ctx: null, dest: null, users: 0, timer: 0, nodes: new Map(), pcmTap: null, elementStream: null, elementSrc: '' };

function wantedAudio() {
  const want = new Map(); // key -> { track, gain }
  const add = (key, stream, gain) => {
    const track = stream?.getAudioTracks().find((t) => t.readyState === 'live');
    if (track) want.set(key, { track, gain });
  };
  add('me', state.localCallStream, state.micOn ? 1 : 0);
  if (needsSelfView() && selfView.stream) { add('self', selfView.stream, 1); return want; } // already contains everyone else
  for (const [id, stream] of state.remoteCallStreams) add(`peer:${id}`, stream, personVolume(id));
  const presenting = state.localBroadcastStream && state.presenterId === state.peerId;
  if (presenting) add('stage', state.localBroadcastStream, 1);
  else if (state.pcmActive) add('stage', pcmStream(), 1); // the player node already applied the volume
  else add('stage', $('remoteVideo').srcObject, mediaGain());
  const cm = $('cloudMediaPlayer');
  if (state.streamMode === 'cloud-media' && cm.captureStream && !needsSelfView()) {
    if (mix.elementSrc !== cm.src && cm.readyState >= 2) {
      try { mix.elementStream = cm.captureStream(); mix.elementSrc = cm.src; } catch { mix.elementStream = null; }
    }
    add('file', mix.elementStream, mediaGain());
  }
  return want;
}
function pcmStream() {
  if (!state.playerCtx || !(state.playerNode instanceof AudioNode)) return null;
  if (mix.pcmTap?.context !== state.playerCtx) {
    mix.pcmTap = state.playerCtx.createMediaStreamDestination();
    state.playerNode.connect(mix.pcmTap);
  }
  return mix.pcmTap.stream;
}
function syncMix() {
  const want = wantedAudio();
  for (const [key, n] of mix.nodes) {
    if (want.get(key)?.track.id === n.id) continue;
    n.source.disconnect();
    n.gain.disconnect();
    mix.nodes.delete(key);
  }
  for (const [key, { track, gain }] of want) {
    let n = mix.nodes.get(key);
    if (!n) {
      const source = mix.ctx.createMediaStreamSource(new MediaStream([track]));
      n = { id: track.id, source, gain: mix.ctx.createGain() };
      n.gain.gain.value = gain;
      source.connect(n.gain).connect(mix.limiter);
      mix.nodes.set(key, n);
    }
    n.gain.gain.setTargetAtTime(gain, mix.ctx.currentTime, 0.03);
  }
  if (needsSelfView()) openSelfView(); else if (selfView.stream) closeSelfView();
}
function openMix() {
  mix.users += 1;
  if (mix.ctx) return mix.dest.stream;
  mix.ctx = new AudioContext({ sampleRate: 48000 });
  mix.dest = mix.ctx.createMediaStreamDestination();
  mix.limiter = mix.ctx.createDynamicsCompressor(); // boosted voices over a loud film must not clip
  mix.limiter.threshold.value = -3;
  mix.limiter.ratio.value = 12;
  mix.limiter.connect(mix.dest);
  // A constant silent source keeps the track running, so the file has audio from its first second.
  const silence = mix.ctx.createConstantSource();
  silence.offset.value = 0;
  silence.connect(mix.dest);
  silence.start();
  mix.ctx.resume().catch(() => {});
  mix.timer = setInterval(syncMix, 400);
  syncMix();
  return mix.dest.stream;
}
function closeMix() {
  mix.users -= 1;
  if (mix.users > 0 || !mix.ctx) return;
  clearInterval(mix.timer);
  for (const n of mix.nodes.values()) { n.source.disconnect(); n.gain.disconnect(); }
  mix.nodes.clear();
  if (mix.pcmTap) { try { state.playerNode?.disconnect(mix.pcmTap); } catch {} mix.pcmTap = null; }
  mix.elementStream = null;
  mix.elementSrc = '';
  mix.ctx.close().catch(() => {});
  mix.ctx = null;
}

// -------------------- Full recording --------------------
let rec = null;
let finishing = Promise.resolve(); // settles once the last recording is complete on disk
export const recording = () => rec && { elapsedMs: elapsed(), bytes: rec.bytes, paused: rec.mr.state === 'paused' };
const elapsed = () => rec.doneMs + (rec.runSince ? Date.now() - rec.runSince : 0);

function recorderMime() {
  // H.264 first: laptops encode it in hardware, and the desktop app can turn it into an MP4 without re-encoding.
  const order = desktop
    ? ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus']
    : ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  return typeof MediaRecorder === 'undefined' ? null : order.find((t) => MediaRecorder.isTypeSupported(t)) || null;
}

export async function startRecording(maxMs = 0) {
  if (rec) return;
  if (!state.room.allowRecording && !isMod()) { showToast('The host has turned off recording'); return; }
  const mime = recorderMime();
  if (!mime) { showToast('Recording is not supported in this browser'); return; }
  const size = REC_SIZES[prefs.recordSize] || REC_SIZES['1080p'];
  const r = { bytes: 0, doneMs: 0, runSince: 0, maxTimer: 0, thumb: '', tick: 0 };
  rec = r;
  const target = compositor.add('rec', size);
  paint(target.ctx, size.width, size.height);
  try {
    const audio = openMix();
    r.writer = await openWriter({
      kind: maxMs ? 'clip' : 'recording', title: `Room ${state.roomCode || ''}${maxMs ? ' clip' : ''}`.trim(),
      mime: desktop && /h264/.test(mime) ? 'video/mp4' : mime, room: state.roomCode || '', mode: state.roomMode
    });
    const stream = new MediaStream([...target.canvas.captureStream(FPS).getVideoTracks(), ...audio.getAudioTracks().map((t) => t.clone())]);
    r.stream = stream;
    r.mr = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: size.bps, audioBitsPerSecond: 160000 });
  } catch (err) {
    compositor.remove('rec');
    closeMix();
    r.writer?.discard();
    rec = null;
    showToast(`Recording could not start: ${err.message}`);
    return;
  }
  finishing = new Promise((resolve) => {
    r.mr.ondataavailable = (e) => {
      if (!e.data?.size) return;
      r.bytes += e.data.size;
      r.writer.append(e.data);
      if (r.writer.error && r.mr.state !== 'inactive') { showToast(`Recording stopped: ${r.writer.error.message}`); stopRecording(); }
    };
    r.mr.onstop = async () => {
      r.doneMs = elapsed();
      r.runSince = 0;
      const durationMs = r.doneMs;
      const thumb = r.thumb || thumbnail(target.canvas);
      clearInterval(r.tick);
      r.stream.getTracks().forEach((t) => t.stop());
      compositor.remove('rec');
      closeMix();
      rec = null;
      wsSend({ type: 'recording', active: false });
      emit('recording', null);
      try {
        const item = await r.writer.finish({ durationMs, thumbnail: thumb });
        if (item) emit('saved', item); else showToast('The recording was empty');
      } catch (err) { showToast(`The recording could not be saved: ${err.message}`); }
      resolve();
    };
  });
  r.mr.start(SLICE_MS);
  r.runSince = Date.now();
  r.maxTimer = maxMs ? setTimeout(stopRecording, maxMs) : 0;
  r.tick = setInterval(() => {
    if (!r.thumb && elapsed() > 3000) r.thumb = thumbnail(target.canvas);
    emit('recording', recording());
  }, 500);
  wsSend({ type: 'recording', active: true });
  emit('recording', recording());
  showToast(maxMs ? `Recording the next ${Math.round(maxMs / 1000)} seconds` : 'Recording. Everyone in the room can see that.');
}

/** Resolves once the file is complete on disk. */
export function stopRecording() {
  if (rec?.mr) {
    clearTimeout(rec.maxTimer);
    if (rec.mr.state !== 'inactive') rec.mr.stop();
  }
  return finishing;
}
export function toggleRecording(maxMs) { return rec ? stopRecording() : startRecording(maxMs); }
export function pauseRecording() {
  if (!rec?.mr) return;
  if (rec.mr.state === 'recording') { rec.mr.pause(); rec.doneMs = elapsed(); rec.runSince = 0; } else if (rec.mr.state === 'paused') { rec.mr.resume(); rec.runSince = Date.now(); }
  emit('recording', recording());
}

// -------------------- Instant clips --------------------
const ring = { on: false, buffer: new ClipBuffer({ windowSec: 30 }), video: null, audio: null, reader: null, videoConfig: null, audioConfig: null, codec: '', container: 'mp4', lastKey: 0, saving: false };
export const clipsSupported = () => typeof VideoEncoder !== 'undefined' && typeof MediaStreamTrackProcessor !== 'undefined';
export const clipState = () => ({ on: ring.on, seconds: Math.min(prefs.clipWindow, ring.buffer.seconds), bytes: ring.buffer.bytes });

async function pickVideoCodec() {
  const base = { ...CLIP_SIZE, bitrate: 4e6, framerate: FPS, latencyMode: 'realtime' };
  const options = [
    { codec: 'avc1.42E01F', avc: { format: 'avc' }, hardwareAcceleration: 'prefer-hardware', name: 'avc', container: 'mp4' },
    { codec: 'avc1.42E01F', avc: { format: 'avc' }, name: 'avc', container: 'mp4' },
    { codec: 'vp8', name: 'vp8', container: 'webm' },
    { codec: 'vp09.00.31.08', name: 'vp9', container: 'webm' }
  ];
  for (const { name, container, ...o } of options) {
    const config = { ...base, ...o };
    try { if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, name, container }; } catch {}
  }
  return null;
}
async function pickAudioCodec(container) {
  const base = { sampleRate: 48000, numberOfChannels: 2 };
  const aac = { ...base, codec: 'mp4a.40.2', bitrate: 160000 };
  // AAC plays everywhere, but only Windows and macOS bring an encoder for it.
  if (container === 'mp4') { try { if ((await AudioEncoder.isConfigSupported(aac)).supported) return { config: aac, name: 'aac' }; } catch {} }
  return { config: { ...base, codec: 'opus', bitrate: 128000 }, name: 'opus' };
}
const packet = (chunk, shiftUs = 0) => {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return { key: chunk.type === 'key', timestampUs: chunk.timestamp + shiftUs, durationUs: chunk.duration || 0, data };
};

export async function setClipBuffer(wanted) {
  if (wanted === ring.on) return;
  if (!wanted) { stopRing(); return; }
  if (!clipsSupported()) { showToast('Instant clips need the desktop app, Chrome or Edge'); return; }
  if (!state.roomCode) return;
  if (!state.room.allowClipping && !isMod()) { showToast('The host has turned off clipping'); return; }
  ring.on = true;
  const video = await pickVideoCodec();
  if (!video) { ring.on = false; showToast('This computer can’t encode video for clips'); return; }
  const audio = await pickAudioCodec(video.container);
  if (!ring.on) return;
  Object.assign(ring, { codec: video.name, audioCodec: audio.name, container: video.container, videoConfig: null, audioConfig: null, lastKey: -Infinity });
  ring.buffer = new ClipBuffer({ windowSec: prefs.clipWindow });
  const fail = (err) => { if (ring.on) { stopRing(); showToast(`Instant clips stopped: ${err.message}`); } };

  ring.video = new VideoEncoder({
    output: (chunk, meta) => { if (meta?.decoderConfig) ring.videoConfig = meta.decoderConfig; ring.buffer.pushVideo(packet(chunk)); },
    error: fail
  });
  ring.video.configure(video.config);
  const target = compositor.add('ring', CLIP_SIZE, () => {
    if (ring.video.state !== 'configured' || ring.video.encodeQueueSize > 4) return; // a slow computer drops frames instead of filling memory
    const timestamp = Math.round(performance.now() * 1000);
    const keyFrame = timestamp - ring.lastKey >= KEYFRAME_US;
    if (keyFrame) ring.lastKey = timestamp;
    try {
      const frame = new VideoFrame(target.canvas, { timestamp, duration: Math.round(1e6 / FPS) });
      ring.video.encode(frame, { keyFrame });
      frame.close();
    } catch (err) { fail(err); }
  });
  ring.target = target;

  let shiftUs = null; // audio capture clock to performance clock
  ring.audio = new AudioEncoder({
    output: (chunk, meta) => { if (meta?.decoderConfig) ring.audioConfig = meta.decoderConfig; ring.buffer.pushAudio(packet(chunk, shiftUs || 0)); },
    error: fail
  });
  ring.audio.configure(audio.config);
  ring.track = openMix().getAudioTracks()[0].clone();
  const reader = new MediaStreamTrackProcessor({ track: ring.track }).readable.getReader();
  ring.reader = reader;
  (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || !value) return;
      const now = performance.now() * 1000 - value.duration - value.timestamp;
      if (shiftUs === null || Math.abs(now - shiftUs) > 200000) shiftUs = now;
      if (ring.audio?.state === 'configured') ring.audio.encode(value);
      value.close();
    }
  })().catch(() => {});
  wsSend({ type: 'clip-ready', active: true });
  emit('clip-buffer', clipState());
}
function stopRing() {
  if (!ring.on) return;
  ring.on = false;
  if (ring.target) { compositor.remove('ring'); closeMix(); ring.target = null; }
  ring.reader?.cancel().catch(() => {});
  ring.track?.stop();
  for (const enc of [ring.video, ring.audio]) { try { enc?.close(); } catch {} }
  Object.assign(ring, { video: null, audio: null, reader: null, track: null });
  ring.buffer.clear();
  wsSend({ type: 'clip-ready', active: false });
  emit('clip-buffer', clipState());
}
export function setClipWindow(sec) {
  savePrefs({ clipWindow: sec });
  ring.buffer.setWindow(sec);
  emit('clip-buffer', clipState());
}

/** Saves the last seconds. With the buffer off there is nothing to save yet, so this turns it on. */
export async function saveClip(seconds = prefs.clipWindow) {
  if (!state.roomCode) return;
  if (!ring.on) {
    await setClipBuffer(true);
    if (ring.on) { savePrefs({ clipBuffer: true }); showToast(`Instant clips are on. Press Clip again to save the last ${prefs.clipWindow} seconds.`); }
    return;
  }
  if (ring.saving) return;
  const snap = ring.buffer.snapshot(seconds);
  if (!snap || snap.durationSec < 1 || !ring.videoConfig) { showToast('Give it a second, the buffer has just started'); return; }
  ring.saving = true;
  try {
    const M = await import('/vendor/media.js');
    const output = new M.Output({ format: ring.container === 'mp4' ? new M.Mp4OutputFormat({ fastStart: 'in-memory' }) : new M.WebMOutputFormat(), target: new M.BufferTarget() });
    const video = new M.EncodedVideoPacketSource(ring.codec);
    output.addVideoTrack(video, { frameRate: FPS });
    const audio = snap.audio.length && ring.audioConfig ? new M.EncodedAudioPacketSource(ring.audioCodec) : null;
    if (audio) output.addAudioTrack(audio);
    await output.start();
    const toPacket = (p) => new M.EncodedPacket(p.data, p.key ? 'key' : 'delta', p.timestampUs / 1e6, p.durationUs / 1e6);
    let a = 0;
    for (const [i, p] of snap.video.entries()) {
      // Both tracks advance together, which is what the muxer expects.
      for (; audio && a < snap.audio.length && snap.audio[a].timestampUs <= p.timestampUs; a++) await audio.add(toPacket(snap.audio[a]), a ? undefined : { decoderConfig: ring.audioConfig });
      await video.add(toPacket(p), i ? undefined : { decoderConfig: ring.videoConfig });
    }
    for (; audio && a < snap.audio.length; a++) await audio.add(toPacket(snap.audio[a]), a ? undefined : { decoderConfig: ring.audioConfig });
    await output.finalize();
    const mime = ring.container === 'mp4' ? 'video/mp4' : 'video/webm';
    const writer = await openWriter({ kind: 'clip', title: `Clip ${state.roomCode} ${fileStamp().slice(-6)}`, mime, room: state.roomCode, mode: state.roomMode });
    await writer.append(new Blob([output.target.buffer], { type: mime }));
    if (writer.error) throw writer.error;
    const item = await writer.finish({ durationMs: Math.round(snap.durationSec * 1000), thumbnail: ring.target ? thumbnail(ring.target.canvas) : '' });
    emit('saved', item);
  } catch (err) {
    showToast(`The clip could not be saved: ${err.message}`);
  } finally { ring.saving = false; }
}

// -------------------- Room events --------------------
on('force-stop-capture', ({ what, reason }) => {
  if (what === 'recording' && rec) stopRecording();
  if (what === 'clipReady') stopRing();
  showToast(reason);
});
on('reconnected', () => {
  // The server knows us under a new id, so say again what is running.
  if (rec) wsSend({ type: 'recording', active: true });
  if (ring.on) wsSend({ type: 'clip-ready', active: true });
});
on('entered', () => { if (prefs.clipBuffer && clipsSupported()) setTimeout(() => { if (state.room.allowClipping || isMod()) setClipBuffer(true); }, 1500); });
on('release', () => { stopRecording(); stopRing(); });
exitTasks.push(() => stopRecording());
desktop?.on('app:flush', async () => { await stopRecording(); desktop.send('app:flushed', null); });
