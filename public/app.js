import {
  getRtcConfig,
  enhanceAudioSDP,
  withStartBitrate,
  tuneVideoSender,
  createSilentLoopAudioUrl
} from '/transport.js';
import { FILE_TUNING, YOUTUBE_TUNING, ServerClock, driftCorrection, expectedPosition } from '/lib/sync.js';
import { MODE_LABELS, MODE_PROFILES, SHARE_QUALITY, displayConstraints, meshShare, orderCodecs } from '/lib/profiles.js';
import { parsePeerStats } from '/lib/encoder-stats.js';
import { parseInvite } from '/lib/invite.js';
import { platformFrom, shortcutLabel } from '/lib/keycaps.js';

const $ = (id) => document.getElementById(id);

// The Electron app exposes this bridge (electron/bridge.ts). In a browser it is undefined and nothing here depends on it.
const desktop = window.waveDesktop || null;
const platform = desktop ? desktop.platform : platformFrom(navigator.platform);

// Small event hub, so studio.js and recorder.js can follow the room without app.js knowing about them.
const hub = new EventTarget();
const emit = (type, detail) => hub.dispatchEvent(new CustomEvent(type, { detail }));
const on = (type, fn) => hub.addEventListener(type, (e) => fn(e.detail));

// Preferences that every platform shares. Desktop-only ones live in the app's own settings file.
const PREFS_KEY = 'waveroom.prefs';
const prefs = {
  codec: 'auto', shareQuality: '1080p60', duck: true, reducedMotion: false, clipBuffer: false, clipWindow: 30, volumes: {}, media: 1,
  ...(() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch { return {}; } })()
};
function savePrefs(patch = {}) {
  Object.assign(prefs, patch);
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
  emit('prefs', prefs);
}

// Which WaveRoom server this page talks to: its own, or (desktop app) a friend's. The page itself always stays local.
const server = { base: '' };
const api = (path) => `${server.base}${path}`;
const mediaSrc = (url) => (/^(https?|blob):/i.test(url) ? url : api(url));
const serverOrigin = () => server.base || location.origin;

const state = {
  ws: null,
  pingTimer: null,
  reconnectTimer: null,
  watchdogTimer: null,
  sessionTimer: null,
  roomCreatedAt: Date.now(),
  intentionalLeave: false,
  connectMode: 'lan',
  mode: null,
  displayName: '',
  peerId: null,
  roomCode: null,
  isHost: false,
  isDj: false,
  hostId: null,
  presenterId: null,
  allowGuestShare: true,
  lanUrl: '',
  lanHttpUrl: '',
  streamMode: 'idle',
  localBroadcastStream: null,
  localCallStream: null,
  camOn: false,
  micOn: false,
  handRaised: false,
  pcmActive: false,
  pocketMode: false,
  lastRtt: 0,
  volume: 1.0,
  ducking: false,
  audioUnlocked: false,
  peersSnapshot: [],
  queueSnapshot: [],
  activeQueueItem: null,
  // Separate RTCPeerConnection maps + ICE candidate buffers so broadcast & camera/mic NEVER collide
  broadcastOutPeers: new Map(), // peerId -> RTCPeerConnection
  broadcastInPc: null,
  callPeers: new Map(),         // peerId -> RTCPeerConnection
  remoteCallStreams: new Map(), // peerId -> MediaStream
  pendingIce: new Map(),        // `${channel}:${peerId}` -> RTCIceCandidateInit[]
  captureCtx: null,
  captureNode: null,
  playerCtx: null,
  playerNode: null,
  analyser: null,
  pttCtx: null,
  pttNode: null,
  pttStream: null,
  pttActive: false,
  silentAnchor: null,
  movieObjectUrl: null,
  ytPlayer: null,
  ytReady: false,
  suppressSyncEvents: false,
  // Host / co-host controls and room flags (all enforced by the server; mirrored here for the UI)
  isCoHost: false,
  room: { locked: false, waitingRoom: false, allowUnmute: true, allowChat: true, allowGuestShare: true, allowGuestQueue: true, allowAllDj: false },
  spotlightId: null,
  waiting: [],
  // Pre-join lobby + devices
  devices: loadDevicePrefs(),
  lobbyStream: null,
  joinWithMic: true,
  joinWithCam: true,
  pendingJoin: null,
  negotiateOnJoin: false,
  pttUnmuted: false,
  // Layout + active speaker
  layout: localStorage.getItem('waveroom.layout') || 'auto',
  tiles: new Map(),
  pinnedId: null,
  chimeCtx: null,
  levels: new Map(),
  levelCtx: null,
  activeSpeakerId: null,
  // Chat, polls, notes, clips
  chat: [],
  replyTo: null,
  polls: [],
  decisions: [],
  notes: '',
  pendingRemoteNotes: null,
  clips: [],
  recorder: null,
  // Standalone additions
  roomMode: 'call',
  pendingMode: 'call',
  token: '',
  playback: null,
  localFiles: new Map(), // queue item id or clientRef -> File
  rejoining: false
};

function loadDevicePrefs() {
  try { return { audioIn: '', videoIn: '', audioOut: '', ...JSON.parse(localStorage.getItem('waveroom.devices') || '{}') }; } catch { return { audioIn: '', videoIn: '', audioOut: '' }; }
}
function saveDevicePrefs() {
  try { localStorage.setItem('waveroom.devices', JSON.stringify(state.devices)); } catch {}
}
const isMod = () => state.isHost || state.isCoHost;

// -------------------- Music visualizer --------------------
// Drawn only while music is on stage and the window is visible. A hidden or minimized window costs nothing.
const visual = { raf: 0, hidden: false, bass: 0 };
const motionOk = () => !prefs.reducedMotion && !matchMedia('(prefers-reduced-motion: reduce)').matches;
/** What the room is hearing right now: a synced file plays through its own graph, everything else through the stream's. */
const liveAnalyser = () => (state.streamMode === 'cloud-media' ? elementTap?.source && elementTap.analyser : state.analyser) || null;
function visualizerWanted() {
  return !visual.hidden && !document.hidden && motionOk() && Boolean(liveAnalyser()) && state.streamMode !== 'idle' &&
    !$('audioOnlyStage').classList.contains('hidden') && !$('roomView').classList.contains('hidden');
}
const freqData = new Uint8Array(64);
function drawVisualizer() {
  visual.raf = 0;
  const canvas = $('visualizerCanvas');
  const ctx = canvas.getContext('2d');
  if (!visualizerWanted()) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
  const w = Math.max(1, canvas.clientWidth);
  const h = Math.max(1, canvas.clientHeight);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.clearRect(0, 0, w, h);
  liveAnalyser().getByteFrequencyData(freqData);
  // Bass energy jumping over its own average is a beat: the glow behind the record pulses with it.
  const bass = (freqData[1] + freqData[2] + freqData[3]) / 765;
  const beat = Math.max(0, bass - visual.bass);
  visual.bass = visual.bass * 0.9 + bass * 0.1;
  $('vinylGlow').style.opacity = Math.min(0.5, beat * 2.5).toFixed(2);
  const bars = 48;
  const step = w / bars;
  ctx.fillStyle = 'rgba(242, 169, 59, 0.34)';
  for (let i = 0; i < bars; i++) {
    const v = freqData[Math.floor(Math.abs(i - bars / 2) * 1.6)] / 255; // mirrored, bass in the middle
    const barH = Math.max(2, v * h * 0.18);
    ctx.beginPath();
    ctx.roundRect(i * step + step * 0.25, h - barH, step * 0.5, barH, [Math.min(step * 0.25, barH), Math.min(step * 0.25, barH), 0, 0]);
    ctx.fill();
  }
  // Paused and faded out: nothing moves until the player starts again.
  if (state.streamMode === 'cloud-media' && $('cloudMediaPlayer').paused && !freqData.some(Boolean)) return;
  visual.raf = requestAnimationFrame(drawVisualizer);
}
function wakeVisualizer() { if (!visual.raf && visualizerWanted()) visual.raf = requestAnimationFrame(drawVisualizer); }
document.addEventListener('visibilitychange', wakeVisualizer);

// -------------------- UI Helpers --------------------
// Identical messages never stack: showing one that is already on screen just restarts its timer and nudges it.
const liveToasts = new Map(); // text -> { el, timer }
function showToast(text) {
  text = String(text);
  const stack = $('toastStack');
  const dismiss = (entry) => {
    entry.el.classList.add('leaving');
    setTimeout(() => { entry.el.remove(); if (liveToasts.get(text) === entry) liveToasts.delete(text); }, 220);
  };
  const existing = liveToasts.get(text);
  if (existing && existing.el.isConnected) {
    clearTimeout(existing.timer);
    existing.el.classList.remove('leaving', 'bump');
    void existing.el.offsetWidth;
    existing.el.classList.add('bump');
    existing.timer = setTimeout(() => dismiss(existing), 2800);
    return;
  }
  while (stack.children.length >= 4) stack.firstChild.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  stack.appendChild(el);
  const entry = { el, timer: 0 };
  entry.timer = setTimeout(() => dismiss(entry), 2800);
  liveToasts.set(text, entry);
}

function spawnReaction(emoji) {
  const box = $('reactionCorner');
  const el = document.createElement('span');
  el.className = 'floating-react';
  el.textContent = emoji;
  el.style.right = `${6 + Math.random() * 44}px`;
  box.appendChild(el);
  el.style.setProperty('--sway', `${Math.round(Math.random() * 28 - 14)}px`);
  while (box.children.length > 24) box.firstChild.remove();
  setTimeout(() => el.remove(), 3200);
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function bufferIce(channel, peerId, candidate) {
  const key = `${channel}:${peerId}`;
  if (!state.pendingIce.has(key)) state.pendingIce.set(key, []);
  state.pendingIce.get(key).push(candidate);
}

async function flushIce(channel, peerId, pc) {
  const key = `${channel}:${peerId}`;
  const list = state.pendingIce.get(key);
  if (!list || !list.length) return;
  state.pendingIce.delete(key);
  for (const c of list) {
    try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
  }
}

// -------------------- ICE servers, connection path, adaptive profile --------------------
const net = {
  ice: { iceServers: [], relay: false, provider: 'none', at: 0, ttl: 0 },
  tunnel: { url: '', status: 'off', source: '' },
  primaryIp: '',
  remoteHints: new Map(),            // peerId -> true/false from the server's peer-joined message
  path: { direct: 0, relay: 0, rttMs: null, lossPct: null, videoKbps: 0, audioKbps: 0, fps: null, height: 0, codec: '', encoder: null, limitedBy: '', protocol: '', connecting: 0 },
  live: null,
  ownOriginRemote: false
};

function isPrivateHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || /\.local$/i.test(host) ||
    /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}
net.ownOriginRemote = !isPrivateHost(location.hostname);
const clock = new ServerClock();

let iceLoading = null;
/** Relay credentials need the room token, so this runs again right after joining. Never rejects. */
function loadIceConfig() {
  const token = state.token;
  const run = (async () => {
    try {
      const res = await fetch(api('/api/ice-servers'), { cache: 'no-store', headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      net.ice = { iceServers: data.iceServers || [], relay: Boolean(data.relay), available: Boolean(data.relayAvailable || data.relay), provider: data.provider || 'none', ttl: data.ttl || 0, at: Date.now() };
      // Connections that are already open pick the new credentials up at their next ICE restart.
      for (const [id, pc] of [...state.callPeers, ...state.broadcastOutPeers]) { try { pc.setConfiguration(rtcConfigFor(id)); } catch {} }
    } catch {
      net.ice.at = Date.now();
    }
    renderHealth();
  })();
  iceLoading = run;
  return run;
}
/** Resolves when the credentials for this room are here, so the first offer already carries relay candidates. */
const iceReady = () => iceLoading || Promise.resolve();

function peerIsRemote(id) {
  const p = state.peersSnapshot.find((x) => x.id === id);
  if (p && typeof p.remote === 'boolean') return p.remote;
  return net.remoteHints.get(id) === true;
}
const goesRemote = (peerId) => state.connectMode === 'remote' || net.ownOriginRemote || peerIsRemote(peerId);
function rtcConfigFor(peerId) {
  // Refresh short-lived TURN credentials well before they expire.
  if (net.ice.ttl && Date.now() - net.ice.at > (net.ice.ttl * 1000) / 2) loadIceConfig();
  const remote = goesRemote(peerId);
  return getRtcConfig(!remote, net.ice.iceServers);
}

// Adaptive quality. LAN keeps 12 Mbps / 60 fps and lossless PCM; remote guests get 4-6 Mbps (scaled down as
// more remote peers join, so the host's upload is shared, not saturated) and 256 kbps stereo Opus.
const QMODE_KEY = 'waveroom.qualityMode';
state.qualityMode = (() => { try { return localStorage.getItem(QMODE_KEY) || 'auto'; } catch { return 'auto'; } })();
if (!['auto', 'lossless', 'saver'].includes(state.qualityMode)) state.qualityMode = 'auto';

function remotePeerIds() {
  return state.peersSnapshot.filter((p) => p.id !== state.peerId && p.remote).map((p) => p.id);
}
function anyRemote() { return state.connectMode === 'remote' || remotePeerIds().length > 0; }
function lanCeilingMbps() { return Number($('qualitySelect')?.value || 12); }
function profileFor(peerId) {
  const q = SHARE_QUALITY[prefs.shareQuality] || SHARE_QUALITY['1080p60'];
  const ceil = Math.min(lanCeilingMbps(), q.mbps);
  const mode = MODE_PROFILES[state.roomMode] || MODE_PROFILES.call;
  const viewers = Math.max(1, state.peersSnapshot.length - 1);
  const remoteViewers = remotePeerIds().length;
  const remote = peerId ? (state.connectMode === 'remote' || peerIsRemote(peerId)) : anyRemote();
  const share = meshShare({ viewers, remoteViewers: Math.max(remote ? 1 : 0, remoteViewers), remote, ceilingMbps: ceil, fps: q.fps, sourceHeight: q.height });
  const common = { remote, strained: share.strained, scaleDown: share.scaleDown };
  if (state.qualityMode === 'saver') return { ...common, mbps: Math.min(2.5, share.mbps), fps: 30, audioKbps: 128, pcm: false, label: 'Data Saver' };
  if (state.qualityMode === 'lossless') return { ...common, mbps: ceil, fps: q.fps, scaleDown: 1, audioKbps: 510, pcm: true, label: 'Lossless' };
  if (remote) return { ...common, mbps: share.mbps, fps: share.fps, audioKbps: mode.audioKbps, pcm: false, label: share.strained ? 'Capped for a full room' : 'Remote adaptive' };
  return { ...common, mbps: share.mbps, fps: share.fps, audioKbps: 510, pcm: true, label: share.strained ? 'Capped for a full room' : 'LAN' };
}
function wantPcm() {
  if (state.qualityMode === 'saver') return false;
  if (state.qualityMode === 'lossless') return true;
  return !anyRemote();
}
const fmtMbps = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

async function applyProfile() {
  if (!state.isHost && state.presenterId !== state.peerId) { renderHealth(); return; }
  const hint = $('contentHintSelect')?.value || 'motion';
  for (const [id, pc] of state.broadcastOutPeers) {
    const pr = profileFor(id);
    await tuneVideoSender(pc, { maxBitrateMbps: pr.mbps, maxFramerate: pr.fps, scaleDown: pr.scaleDown, contentHint: hint, audioBitrateKbps: pr.audioKbps });
  }
  warnIfStrained();
  // Screen / file shares switch between the lossless PCM stream and Opus on the fly; audio-only shares are PCM-only.
  const streaming = state.localBroadcastStream && state.presenterId === state.peerId && (state.streamMode === 'screen' || state.streamMode === 'file');
  if (streaming && $('pcmBoostToggle').checked) {
    const want = wantPcm();
    if (want && !state.pcmActive) {
      if (await startPcmCapture(state.localBroadcastStream)) announceStreamAudio();
    } else if (!want && state.pcmActive) {
      stopPcmCapture();
      announceStreamAudio();
    }
  }
  renderHealth();
}
let strainWarned = false;
function warnIfStrained() {
  const sharing = state.localBroadcastStream && state.presenterId === state.peerId && state.broadcastOutPeers.size > 0;
  const strained = sharing && profileFor(null).strained;
  if (strained && !strainWarned) showToast(`${state.broadcastOutPeers.size} people are watching through your upload, so quality is capped. A Sync Link uses none of it.`);
  strainWarned = Boolean(strained);
}
let applyProfileTimer = 0;
function scheduleProfile() {
  clearTimeout(applyProfileTimer);
  applyProfileTimer = setTimeout(() => { applyProfile().catch(() => {}); }, 350);
}
function announceStreamAudio() {
  const pr = profileFor(null);
  wsSend({
    type: 'stream-status',
    streamMode: state.streamMode,
    pcmActive: Boolean(state.captureNode),
    sampleRate: 48000,
    nowPlaying: {
      title: state.streamMode === 'file' ? 'Local video' : state.streamMode === 'audio' ? 'Audio stream' : `${state.displayName}'s screen`,
      artist: state.captureNode ? '48 kHz PCM' : `${pr.audioKbps} kbps Opus`,
      status: 'Playing'
    }
  });
}

// Live connection numbers for the health pill and the Network panel.
const prevReports = new WeakMap();
let sampling = false;
async function samplePaths() {
  if (sampling) return;
  sampling = true;
  try {
    const broadcast = new Set([...state.broadcastOutPeers.values(), ...(state.broadcastInPc ? [state.broadcastInPc] : [])]);
    const sum = { direct: 0, relay: 0, rttMs: null, lossPct: null, videoKbps: 0, audioKbps: 0, fps: null, height: 0, codec: '', encoder: null, limitedBy: '', protocol: '', connecting: 0 };
    let liveMbps = null;
    for (const pc of new Set([...broadcast, ...state.callPeers.values()])) {
      if (pc.connectionState === 'closed') continue;
      if (pc.connectionState !== 'connected') { sum.connecting += 1; continue; }
      let s;
      try { s = parsePeerStats((await pc.getStats()).values(), prevReports.get(pc)); } catch { continue; }
      prevReports.set(pc, s.byId);
      if (s.path === 'relay') sum.relay += 1; else if (s.path === 'direct') sum.direct += 1;
      if (s.rttMs != null) sum.rttMs = Math.max(sum.rttMs || 0, s.rttMs);
      if (s.lossPct != null) sum.lossPct = Math.max(sum.lossPct || 0, s.lossPct);
      sum.videoKbps += s.videoKbps;
      sum.audioKbps += s.audioKbps;
      if (s.path === 'relay') sum.protocol = s.protocol;
      if (broadcast.has(pc)) {
        liveMbps = Math.max(liveMbps || 0, s.videoKbps / 1000);
        if (s.fps) sum.fps = Math.max(sum.fps || 0, s.fps);
      }
      if (s.height > sum.height) { sum.height = s.height; sum.codec = s.codec; }
      if (s.encoder && (!sum.encoder || broadcast.has(pc))) sum.encoder = s.encoder;
      if (s.limitedBy) sum.limitedBy = s.limitedBy;
    }
    net.path = sum;
    net.live = liveMbps != null && state.streamMode !== 'idle' ? { mbps: liveMbps, fps: sum.fps } : null;
  } finally { sampling = false; }
  renderHealth();
}
setInterval(() => { if (!visual.hidden && !document.hidden && !$('roomView').classList.contains('hidden')) samplePaths(); }, 3000);

// Public tunnel: the server auto-detects the live https URL (Quick Tunnel, named tunnel or PUBLIC_URL).
function tunnelBase() {
  let own = '';
  try { own = (localStorage.getItem('waveroom.publicUrl') || '').trim(); } catch {}
  return ((server.base && net.ownOriginRemote ? server.base : own) || net.tunnel.url || (net.ownOriginRemote ? location.origin : '')).replace(/\/+$/, '');
}
function inviteUrl(code) {
  const room = code ? `/?room=${encodeURIComponent(code)}` : '/';
  if (state.connectMode === 'remote') {
    const base = tunnelBase();
    return base ? `${base}${room}` : '';
  }
  if (server.base) return `${server.base}${room}`;
  if (state.httpsOk === false && state.lanHttpUrl) { try { return `${new URL(state.lanHttpUrl).origin}${room}`; } catch {} }
  if (state.lanUrl) { try { return `${new URL(state.lanUrl).origin}${room}`; } catch {} }
  return `${location.origin}${room}`;
}
async function copyInvite(code) {
  const url = inviteUrl(code);
  if (!url) {
    showToast('No public tunnel yet. Run Go-Online.bat, or set PUBLIC_URL / WAVEROOM_TUNNEL=quick in .env.');
    return;
  }
  await copyText(url, 'Invite link');
}
function applyTunnelInfo(t) {
  if (!t) return;
  net.tunnel = { url: t.url || '', status: t.status || 'off', source: t.source || '' };
  renderHealth();
}
async function pollTunnel() {
  try { applyTunnelInfo(await (await fetch(api('/api/tunnel'), { cache: 'no-store' })).json()); } catch {}
}

function renderHealth() {
  const online = Boolean(tunnelBase());
  const remoteMode = state.connectMode === 'remote';
  const pill = $('healthPillBtn');
  if (!pill) return;
  $('sharePillText').textContent = state.reconnectTimer ? 'Reconnecting…' : net.path.relay ? 'Via TURN' : net.path.direct ? 'Direct' : net.path.connecting ? 'Connecting…' : online ? 'Online' : 'LAN only';
  // Active screen stats in the pill: Screen · 12 Mbps 60fps · Opus stereo
  const sharing = state.streamMode === 'screen' || state.streamMode === 'file';
  let live = sharing && net.live && net.live.mbps != null && net.live.mbps > 0.05 ? net.live : null;
  // Presenting with nobody watching yet: show the configured target until real numbers arrive.
  if (!live && sharing && state.presenterId === state.peerId) { const t = profileFor(null); live = { mbps: t.mbps, fps: t.fps }; }
  if (live) {
    const m = live.mbps >= 10 ? Math.round(live.mbps) : Math.round(live.mbps * 10) / 10;
    $('codecStatusText').textContent = `${state.streamMode === 'file' ? 'File' : 'Screen'} · ${m} Mbps${live.fps ? ` ${live.fps}fps` : ''} · ${state.pcmActive ? '48 kHz PCM' : 'Opus stereo'}`;
  }
  pill.classList.toggle('tunnel', online);
  pill.classList.toggle('bad', remoteMode && !online);

  const pr = profileFor(null);
  const rate = $('healthRateText');
  if (rate) {
    rate.textContent = `${fmtMbps(pr.mbps)} Mbps · ${pr.fps} fps`;
    rate.classList.toggle('hidden', !state.isHost || Boolean(live));
    pill.querySelector('.hp-host')?.classList.toggle('hidden', !state.isHost || Boolean(live));
  }
  $('healthModeTag').textContent = remoteMode ? 'Remote' : 'LAN';
  const hint = {
    auto: 'Same Wi-Fi: up to 12 Mbps with lossless sound. Friends elsewhere: up to 5 Mbps with stereo Opus, lowered as more people share your upload.',
    lossless: 'Always 48 kHz 16-bit PCM and your LAN bitrate, even for remote guests. Needs a fast upload.',
    saver: '2.5 Mbps / 30 fps with 128 kbps Opus. Best for weak mobile data.'
  }[state.qualityMode];
  if ($('qualityModeHint')) $('qualityModeHint').textContent = hint;
  document.querySelectorAll('#qualityModeSeg [data-qmode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.qmode === state.qualityMode)));

  const { direct, relay, connecting } = net.path;
  let pathTag = '<span class="diag-tag">No media yet</span>';
  if (state.reconnectTimer) pathTag = '<span class="diag-tag relay">Reconnecting…</span>';
  else if (direct + relay > 0) {
    const via = net.path.protocol ? ` · ${net.path.protocol}` : '';
    if (relay === 0) pathTag = '<span class="diag-tag good">Direct P2P</span>';
    else if (direct === 0) pathTag = `<span class="diag-tag relay">Relayed via TURN${via}</span>`;
    else pathTag = `<span class="diag-tag good">Direct ×${direct}</span><span class="diag-tag relay">TURN ×${relay}</span>`;
  } else if (connecting) pathTag = '<span class="diag-tag">Connecting…</span>';
  const turn = net.ice.relay ? `<span class="diag-tag good">Ready · ${net.ice.provider}</span>` : `<span class="diag-tag">${net.ice.available ? 'Ready after joining' : 'Not set up'}</span>`;
  const tun = online
    ? `<span class="diag-tag blue">Online</span>`
    : `<span class="diag-tag">${net.tunnel.status === 'starting' ? 'Starting…' : 'LAN only'}</span>`;
  const setupLink = (what) => `<a class="diag-help" href="${SETUP_GUIDE}" target="_blank" rel="noopener" title="How to set up the ${what}" aria-label="How to set up the ${what}">Set up</a>`;
  const audio = pr.pcm ? '48 kHz · 16-bit PCM' : `Opus stereo · ${pr.audioKbps} kbps`;
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const p = net.path;
  const kbps = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)} Mbps` : `${Math.round(n)} kbps`);
  const some = direct + relay > 0;
  const enc = p.encoder;
  const encTag = !enc || enc.kind === 'unknown'
    ? '<span class="diag-tag">Not sending video</span>'
    : `<span class="diag-tag ${enc.kind === 'hardware' ? 'good' : 'relay'}">${enc.kind === 'hardware' ? 'Hardware' : 'Software'}</span>${enc.name ? `<span>${esc(enc.name)}</span>` : ''}`;
  const rows = [
    ['Connection', pathTag],
    ['Latency (RTT)', esc(p.rttMs != null ? `${p.rttMs} ms` : some ? '…' : `${state.lastRtt || '--'} ms to server`)],
    ['Packet loss', esc(p.lossPct != null ? `${p.lossPct} %` : '--')],
    ['Video now', esc(some && p.videoKbps ? `${kbps(p.videoKbps)}${p.height ? ` · ${p.height}p` : ''}${p.fps ? ` ${p.fps} fps` : ''}` : '--')],
    ['Audio now', esc(state.pcmActive ? '48 kHz PCM (lossless)' : some && p.audioKbps ? kbps(p.audioKbps) : '--')],
    // "OpenH264" already names the codec, so "H264" is not repeated after it.
    ['Encoder', `${encTag}${p.codec && !enc?.name?.toLowerCase().includes(p.codec.toLowerCase()) ? `<span>${esc(p.codec)}</span>` : ''}`],
    ['Target', esc(`${fmtMbps(pr.mbps)} Mbps · ${pr.fps} fps · ${audio}`)],
    ['Profile', esc(pr.label)],
    ['TURN relay', net.ice.relay || net.ice.available ? turn : turn + setupLink('relay')],
    ['Public link', online ? tun : tun + setupLink('public link')]
  ];
  if (p.limitedBy) rows.splice(6, 0, ['Limited by', `<span class="diag-tag relay">${p.limitedBy === 'cpu' ? 'This computer (CPU)' : p.limitedBy === 'bandwidth' ? 'Upload speed' : esc(p.limitedBy)}</span>`]);
  if (net.primaryIp) rows.push(['LAN address', esc(net.primaryIp)]);
  if ($('diagList').querySelector('a:hover, a:focus')) return; // don't replace a link while it is being clicked
  $('diagList').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

const SETUP_GUIDE = 'https://github.com/MehulK-techie/Waveroom/blob/main/STANDALONE.md#watching-together-from-different-networks';

// -------------------- Connection Mode & LAN Room Discovery --------------------
function setConnectMode(mode) {
  state.connectMode = mode;
  $('modeLanBtn').classList.toggle('active', mode === 'lan');
  $('modeNetBtn').classList.toggle('active', mode === 'remote');
    renderHealth();
  scheduleProfile();

  if (mode === 'lan') {
    $('wifiHintBanner').querySelector('span').textContent =
      'Everyone is on the same Wi-Fi or hotspot. Best quality, lowest delay.';
  } else {
    $('wifiHintBanner').querySelector('span').textContent =
      net.ownOriginRemote
        ? 'You are on a public link. Connections use a TURN relay automatically when a direct path is blocked.'
        : 'Friends can join from any network. Invites use your public link.';
  }
}

$('modeLanBtn').onclick = () => setConnectMode('lan');
$('modeNetBtn').onclick = () => setConnectMode('remote');

async function loadLiveLanRooms() {
  let rooms;
  try { rooms = (await (await fetch(api('/api/rooms'))).json()).rooms || []; } catch { return; }
  $('roomsEmpty').classList.toggle('hidden', rooms.length > 0);
  $('liveRoomsList').replaceChildren(...rooms.map((r) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'room-card';
    const faces = document.createElement('span');
    faces.className = 'faces';
    for (const initial of r.avatars || []) { const f = document.createElement('i'); f.textContent = initial; faces.appendChild(f); }
    if (r.count > (r.avatars || []).length) { const f = document.createElement('i'); f.textContent = `+${r.count - r.avatars.length}`; faces.appendChild(f); }
    const text = document.createElement('span');
    text.className = 'room-card-text';
    const title = document.createElement('strong');
    title.textContent = r.title;
    const sub = document.createElement('small');
    sub.textContent = r.streamMode === 'idle' ? `Room ${r.code}` : `Room ${r.code}: ${r.nowPlaying}`;
    text.append(title, sub);
    const badge = document.createElement('span');
    badge.className = `mode-badge ${r.mode || 'call'}`;
    badge.textContent = MODE_LABELS[r.mode] || 'Call';
    card.append(faces, text, badge);
    if (r.locked) { const l = document.createElement('span'); l.className = 'lock'; l.textContent = '🔒'; l.title = 'The host lets people in'; card.appendChild(l); }
    card.onclick = () => openLobby('guest', r.code);
    return card;
  }));
}

$('refreshRoomsBtn').onclick = () => loadLiveLanRooms();
loadLiveLanRooms();
setInterval(() => { if (!document.hidden && !visual.hidden && !$('landingView').classList.contains('hidden')) loadLiveLanRooms(); }, 5000);

async function fetchServerInfo(roomCode, chosenIp = '') {
  try {
    const q = new URLSearchParams({ room: roomCode || '' });
    if (chosenIp) q.set('ip', chosenIp);
    const res = await fetch(api(`/api/server-info?${q.toString()}`));
    const info = await res.json();
    state.lanUrl = info.lanUrl;
    state.lanHttpUrl = info.lanHttpUrl || '';
    state.httpsOk = info.httpsAvailable !== false;
    $('qrImg').src = info.qrDataUrl;
    $('lanUrlText').textContent = info.lanUrl;
    $('httpFallbackText').textContent = info.lanHttpUrl ? `Phone alt: ${info.lanHttpUrl}` : '';
    applyShareInfo(info);

    const ipSel = $('ipSelect');
    if (info.allIps && info.allIps.length > 1) {
      ipSel.classList.remove('hidden');
      ipSel.innerHTML = '';
      for (const item of info.allIps) {
        const opt = document.createElement('option');
        opt.value = item.address;
        opt.textContent = `${item.address} (${item.iface})`;
        if (item.address === info.primaryIp) opt.selected = true;
        ipSel.appendChild(opt);
      }
    } else {
      ipSel.classList.add('hidden');
    }
  } catch {
    $('lanUrlText').textContent = window.location.href;
  }
}

// -------------------- Audio Player (AudioWorklet + HTTP ScriptProcessor Fallback) --------------------
async function ensureAudioPlayerReady() {
  if (!state.playerCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.playerCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });

    const analyser = state.playerCtx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.8;
    analyser.connect(state.playerCtx.destination);
    if (!state.isHost) state.analyser = analyser;

    if (state.playerCtx.audioWorklet) {
      await state.playerCtx.audioWorklet.addModule('/pcm-player-worklet.js');
      state.playerNode = new AudioWorkletNode(state.playerCtx, 'pcm-player-processor', {
        outputChannelCount: [2]
      });
      state.playerNode.connect(analyser);
    } else {
      // Fallback for phones opened over plain http:// (non-secure context where AudioWorklet is hidden)
      const ringL = new Float32Array(96000);
      const ringR = new Float32Array(96000);
      let rPos = 0, wPos = 0, avail = 0;
      const scriptNode = state.playerCtx.createScriptProcessor(1024, 0, 2);
      scriptNode.onaudioprocess = (e) => {
        const outL = e.outputBuffer.getChannelData(0);
        const outR = e.outputBuffer.getChannelData(1);
        for (let i = 0; i < outL.length; i++) {
          if (avail > 0) {
            outL[i] = ringL[rPos] * state.volume;
            outR[i] = ringR[rPos] * state.volume;
            rPos = (rPos + 1) % 96000;
            avail--;
          } else {
            outL[i] = 0;
            outR[i] = 0;
          }
        }
      };
      scriptNode.connect(analyser);
      state.playerNode = {
        port: {
          postMessage: (data) => {
            if (!(data instanceof ArrayBuffer)) return;
            const int16 = new Int16Array(data);
            if (int16[0] !== 1) return;
            const frames = (int16.length - 1) >> 1;
            for (let i = 0; i < frames; i++) {
              ringL[wPos] = int16[1 + i * 2] / 32768;
              ringR[wPos] = int16[2 + i * 2] / 32768;
              wPos = (wPos + 1) % 96000;
            }
            avail = Math.min(96000, avail + frames);
          }
        }
      };
    }
  }
  if (state.playerCtx.state === 'suspended') {
    await state.playerCtx.resume();
  }
}

async function activateGuestAudioAndEarbuds() {
  if (!state.silentAnchor) {
    const audio = document.createElement('audio');
    audio.src = createSilentLoopAudioUrl();
    audio.loop = true;
    audio.volume = 0.01;
    audio.setAttribute('playsinline', '');
    state.silentAnchor = audio;
  }
  try { await state.silentAnchor.play(); } catch {}

  await ensureAudioPlayerReady();
  state.audioUnlocked = true;

  const rv = $('remoteVideo');
  if (rv.srcObject) {
    rv.muted = state.pcmActive;
    rv.play().catch(() => {});
  }

  const cm = $('cloudMediaPlayer');
  if (!cm.classList.contains('hidden') && cm.src) {
    cm.muted = false;
    cm.play().catch(() => {});
  }

  if (state.ytPlayer && typeof state.ytPlayer.unMute === 'function') {
    try { state.ytPlayer.unMute(); state.ytPlayer.playVideo(); } catch {}
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
    const sendGesture = (action) => {
      wsSend({ type: 'media-control', action, source: 'earbuds' });
      setTimeout(() => {
        if (state.silentAnchor && state.silentAnchor.paused) state.silentAnchor.play().catch(() => {});
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
      }, 160);
    };
    try { navigator.mediaSession.setActionHandler('play', () => sendGesture('play-pause')); } catch {}
    try { navigator.mediaSession.setActionHandler('pause', () => sendGesture('play-pause')); } catch {}
    try { navigator.mediaSession.setActionHandler('nexttrack', () => sendGesture('next')); } catch {}
    try { navigator.mediaSession.setActionHandler('previoustrack', () => sendGesture('previous')); } catch {}
  }

  $('enableAudioBtn').classList.add('hidden');
  showToast('Audio and headset sync enabled');
}

function updateMediaSessionMetadata(nowPlaying) {
  if (!nowPlaying) return;
  const text = { title: nowPlaying.title || 'Audio stream active', artist: nowPlaying.artist || '48 kHz PCM' };
  emit('now-playing', text);
  $('nowPlayingTitle').textContent = text.title;
  $('nowPlayingArtist').textContent = text.artist;
  $('remoteTrackLabel').textContent = nowPlaying.title || 'No active track';
  $('remoteArtistLabel').textContent = nowPlaying.artist || 'Earbud play/pause/skip active when permitted';

  if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: nowPlaying.title || 'WaveRoom',
      artist: nowPlaying.artist || 'Host',
      album: `Room ${state.roomCode || ''}`
    });
  }
}

// Loudness of the shared movie or music. `duck` drops while someone talks (walkie-talkie always, voices in Music Jam).
const mediaGain = () => state.volume * (state.ducking || state.voiceDuck ? 0.35 : 1);
function updateEffectiveVolume() {
  const effective = mediaGain();
  $('remoteVideo').volume = Math.min(1, effective);
  $('cloudMediaPlayer').volume = Math.min(1, effective);
  if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
    try { state.ytPlayer.setVolume(Math.round(Math.min(1, effective) * 100)); } catch {}
  }
  if (state.playerNode) {
    state.playerNode.port.postMessage({ type: 'config', gain: effective });
  }
}
let duckHold = 0;
function updateVoiceDuck(someoneSpeaking) {
  const wanted = prefs.duck && MODE_PROFILES[state.roomMode].duck && state.streamMode !== 'idle';
  if (someoneSpeaking) duckHold = Date.now() + 900; // don't pump between words
  const next = Boolean(wanted && Date.now() < duckHold);
  if (next !== Boolean(state.voiceDuck)) { state.voiceDuck = next; updateEffectiveVolume(); }
}

// Per-person volume, 0 to 200 %. Up to 100 % the audio element does it. Above that, a gain node takes over.
const volumeKey = (name) => String(name || '').trim().toLowerCase();
const personVolume = (peerId) => prefs.volumes[volumeKey((state.peersSnapshot.find((p) => p.id === peerId) || {}).name)] ?? 1;
const boosts = new Map(); // peerId -> { source, gain, trackId }
let boostCtx = null;
function applyPersonVolume(peerId) {
  const el = $('callAudio').querySelector(`audio[data-peer-id="${peerId}"]`);
  const v = personVolume(peerId);
  const track = el && el.srcObject ? el.srcObject.getAudioTracks()[0] : null;
  const old = boosts.get(peerId);
  if (old && (!track || v <= 1 || old.trackId !== track.id)) { old.source.disconnect(); old.gain.disconnect(); boosts.delete(peerId); }
  if (!el || !track) return;
  if (v <= 1) { el.muted = false; el.volume = v; return; }
  if (!boosts.has(peerId)) {
    if (!boostCtx) {
      boostCtx = new AudioContext();
      if (state.devices.audioOut && boostCtx.setSinkId) boostCtx.setSinkId(state.devices.audioOut).catch(() => {});
    }
    boostCtx.resume().catch(() => {});
    const source = boostCtx.createMediaStreamSource(new MediaStream([track]));
    const gain = boostCtx.createGain();
    source.connect(gain).connect(boostCtx.destination);
    boosts.set(peerId, { source, gain, trackId: track.id });
  }
  boosts.get(peerId).gain.gain.value = v;
  el.muted = true; // the element has to keep playing, or Chromium stops decoding the track
}
function setPersonVolume(peerId, name, v) {
  savePrefs({ volumes: { ...prefs.volumes, [volumeKey(name)]: Math.max(0, Math.min(2, v)) } });
  applyPersonVolume(peerId);
}

// -------------------- Google Meet–Style Camera & Mic Mesh --------------------
function audioConstraints() {
  const c = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (state.devices.audioIn) c.deviceId = { exact: state.devices.audioIn };
  return c;
}
function videoConstraints() {
  const c = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } };
  if (state.devices.videoIn) c.deviceId = { exact: state.devices.videoIn };
  return c;
}
async function getTrack(kind) {
  const constraints = kind === 'audio' ? { audio: audioConstraints() } : { video: videoConstraints() };
  try {
    const s = await navigator.mediaDevices.getUserMedia(constraints);
    return kind === 'audio' ? s.getAudioTracks()[0] : s.getVideoTracks()[0];
  } catch (err) {
    // A saved device that was unplugged: fall back to the system default once.
    if ((err.name === 'OverconstrainedError' || err.name === 'NotFoundError') && (kind === 'audio' ? state.devices.audioIn : state.devices.videoIn)) {
      if (kind === 'audio') state.devices.audioIn = ''; else state.devices.videoIn = '';
      saveDevicePrefs();
      return getTrack(kind);
    }
    throw err;
  }
}

// Turns camera / microphone on or off. Turning the camera off releases it (the camera light goes off);
// the mic track is kept and only disabled so unmuting (and Space push-to-talk) is instant.
async function setMeetMedia({ cam = state.camOn, mic = state.micOn } = {}) {
  if ((cam || mic) && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
    showToast('Camera/Mic requires HTTPS (open the https:// link on port 3443)');
    return false;
  }
  if (mic && !state.micOn && state.roomCode && !isMod() && !state.room.allowUnmute) {
    showToast('The host has turned off unmuting for participants');
    mic = false;
  }

  let added = false;
  try {
    if (!cam && !mic) {
      if (state.localCallStream) state.localCallStream.getTracks().forEach((t) => t.stop());
      state.localCallStream = null;
    } else {
      if (!state.localCallStream) state.localCallStream = new MediaStream();
      const s = state.localCallStream;
      if (cam && !s.getVideoTracks().some((t) => t.readyState === 'live')) {
        s.getVideoTracks().forEach((t) => s.removeTrack(t));
        s.addTrack(await getTrack('video'));
        added = true;
      }
      if (mic && !s.getAudioTracks().some((t) => t.readyState === 'live')) {
        s.getAudioTracks().forEach((t) => s.removeTrack(t));
        s.addTrack(await getTrack('audio'));
        added = true;
      }
      if (!cam) s.getVideoTracks().forEach((t) => { t.stop(); s.removeTrack(t); });
      s.getAudioTracks().forEach((t) => { t.enabled = mic; });
    }
  } catch (err) {
    showToast(`Media access error: ${err.message}`);
    return false;
  }

  state.camOn = cam;
  state.micOn = mic;
  updateMediaButtons();
  wsSend({ type: 'media-presence', camOn: state.camOn, micOn: state.micOn });

  // New tracks need a fresh offer to every peer; enabling/disabling an existing track does not.
  if (added) {
    for (const p of state.peersSnapshot) {
      if (p.id !== state.peerId) await initiateCallPeer(p.id);
    }
  }
  watchLevel(state.peerId, state.localCallStream);
  renderMeetStrip();
  return true;
}

async function toggleMeetMedia(kind) {
  return setMeetMedia({
    cam: kind === 'cam' ? !state.camOn : state.camOn,
    mic: kind === 'mic' ? !state.micOn : state.micOn
  });
}

function updateMediaButtons() {
  $('toggleMicBtn').classList.toggle('btn-active', state.micOn);
  $('toggleCamBtn').classList.toggle('btn-active', state.camOn);
  $('toggleMicBtn').querySelector('span').textContent = state.micOn ? 'Mic on' : 'Muted';
  $('toggleCamBtn').querySelector('span').textContent = state.camOn ? 'Cam on' : 'Cam off';
  const locked = state.roomCode && !isMod() && !state.room.allowUnmute && !state.micOn;
  $('toggleMicBtn').dataset.tip = locked ? 'The host has turned off unmuting' : (state.micOn ? 'Mute (Ctrl/Cmd+D)' : 'Unmute (Ctrl/Cmd+D, or hold Space)');
  $('toggleCamBtn').dataset.tip = state.camOn ? 'Turn off camera (Ctrl/Cmd+E)' : 'Turn on camera (Ctrl/Cmd+E)';
}

function preferCodecs(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps) return;
    const order = orderCodecs(caps.codecs, prefs.codec);
    for (const t of pc.getTransceivers()) if ((t.sender.track || t.receiver.track)?.kind === 'video') t.setCodecPreferences(order);
  } catch {} // unsupported browser: its own default order applies
}

// Repairs a connection in place after a Wi-Fi switch or a short outage. The side that made the offer restarts ICE, with
// growing pauses; after five tries the connection is rebuilt from scratch.
const repairs = new WeakMap(); // pc -> { tries, timer }
function superviseConnection(pc, { isCurrent, restart, rebuild }) {
  const r = { tries: 0, timer: 0 };
  repairs.set(pc, r);
  const attempt = async () => {
    r.timer = 0;
    if (!isCurrent() || pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
    r.tries += 1;
    if (r.tries > 5) { rebuild(); return; }
    try { await restart(); } catch {}
    r.timer = setTimeout(attempt, Math.min(15000, 1500 * 2 ** r.tries));
  };
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') { clearTimeout(r.timer); r.timer = 0; r.tries = 0; }
    else if (pc.connectionState === 'failed') { clearTimeout(r.timer); attempt(); }
    else if (pc.connectionState === 'disconnected' && !r.timer) r.timer = setTimeout(attempt, 2500); // often heals by itself
    else if (pc.connectionState === 'closed') clearTimeout(r.timer);
    samplePaths();
  });
  r.now = () => { clearTimeout(r.timer); r.tries = 0; return attempt(); };
}
async function sendRestartOffer(pc, targetId, channel, mapSdp = (v) => v) {
  await loadIceConfig(); // the old relay credentials may have expired
  if (pc.signalingState !== 'stable') await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
  const offer = await pc.createOffer({ iceRestart: true });
  offer.sdp = mapSdp(offer.sdp);
  await pc.setLocalDescription(offer);
  wsSend({ type: 'signal', targetId, channel, signal: { sdp: pc.localDescription, restart: true } });
}
/** Network changed or the computer woke up: don't wait for a timeout, check every connection now. */
function repairAll() {
  for (const pc of [...state.callPeers.values(), ...state.broadcastOutPeers.values()]) {
    if (pc.connectionState !== 'connected' && pc.connectionState !== 'new') repairs.get(pc)?.now?.();
  }
}
navigator.connection?.addEventListener?.('change', () => setTimeout(repairAll, 800));

async function initiateCallPeer(targetId) {
  if (goesRemote(targetId)) await iceReady();
  if (state.callPeers.has(targetId)) {
    try { state.callPeers.get(targetId).close(); } catch {}
    state.callPeers.delete(targetId);
  }
  if (!state.localCallStream) return;

  const pc = new RTCPeerConnection(rtcConfigFor(targetId));
  state.callPeers.set(targetId, pc);

  for (const track of state.localCallStream.getTracks()) {
    pc.addTrack(track, state.localCallStream);
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: 'signal', targetId, channel: 'call', signal: { candidate: e.candidate } });
  };

  pc.ontrack = (e) => {
    state.remoteCallStreams.set(targetId, e.streams[0]);
    renderMeetStrip();
  };
  superviseConnection(pc, {
    isCurrent: () => state.callPeers.get(targetId) === pc,
    restart: () => sendRestartOffer(pc, targetId, 'call'),
    rebuild: () => { if (state.peersSnapshot.some((p) => p.id === targetId)) initiateCallPeer(targetId); }
  });

  preferCodecs(pc);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ type: 'signal', targetId, channel: 'call', signal: { sdp: pc.localDescription } });
}

async function handleCallSignal(fromId, signal) {
  if (goesRemote(fromId)) await iceReady();
  const restartable = signal.restart && state.callPeers.get(fromId)?.signalingState === 'stable';
  if (signal.sdp && signal.sdp.type === 'offer' && !restartable) {
    if (state.callPeers.has(fromId)) {
      try { state.callPeers.get(fromId).close(); } catch {}
      state.callPeers.delete(fromId);
    }
  }

  let pc = state.callPeers.get(fromId);
  if (!pc) {
    pc = new RTCPeerConnection(rtcConfigFor(fromId));
    state.callPeers.set(fromId, pc);

    if (state.localCallStream) {
      for (const track of state.localCallStream.getTracks()) {
        pc.addTrack(track, state.localCallStream);
      }
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) wsSend({ type: 'signal', targetId: fromId, channel: 'call', signal: { candidate: e.candidate } });
    };

    pc.ontrack = (e) => {
      state.remoteCallStreams.set(fromId, e.streams[0]);
      renderMeetStrip();
    };
  }

  if (signal.sdp) {
    // Both sides offered at once (glare): our pc was replaced while answering, so drop the stale answer.
    if (signal.sdp.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    } catch {
      return;
    }
    await flushIce('call', fromId, pc);
    if (signal.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ type: 'signal', targetId: fromId, channel: 'call', signal: { sdp: pc.localDescription } });
    }
  } else if (signal.candidate) {
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch {}
    } else {
      bufferIce('call', fromId, signal.candidate);
    }
  }
}

// -------------------- Synced Queue Player (YouTube + Uploaded Audio/Video) --------------------
function loadYouTubeApi() {
  return new Promise((resolve) => {
    if (window.YT && window.YT.Player) return resolve();
    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    }
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (prev) prev();
      resolve();
    };
  });
}

function hideQueueStages() {
  $('localCopyPrompt').classList.add('hidden');
  if (state.localFileUrl) { URL.revokeObjectURL(state.localFileUrl); state.localFileUrl = ''; }
  $('youtubeStageWrap').classList.add('hidden');
  const cm = $('cloudMediaPlayer');
  cm.pause();
  cm.removeAttribute('src');
  cm.classList.add('hidden');
}

// Local file mode: every person plays their own copy, so there is no upload and no quality loss.
const mb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
function askForLocalCopy(item) {
  $('localCopyName').textContent = item.title;
  $('localCopySize').textContent = item.size ? `${item.addedBy} is playing a ${mb(item.size)} file. Pick your own copy to watch in sync.` : 'Pick your own copy to watch in sync.';
  $('localCopyPrompt').classList.remove('hidden');
}
$('localCopyInput').onchange = (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  const item = state.activeQueueItem;
  if (!file || !item || item.kind !== 'local-file') return;
  if (item.size && Math.abs(file.size - item.size) > item.size * 0.02) showToast('That file has a different size. If scenes don’t line up, pick the same version.');
  state.localFiles.set(item.id, file);
  playQueueItemOnStage(item, livePlayback());
};
function queueLocalFile(file) {
  const clientRef = Math.random().toString(36).slice(2);
  state.localFiles.set(clientRef, file);
  wsSend({ type: 'queue-add-local', name: file.name, size: file.size, audioOnly: file.type.startsWith('audio/'), clientRef });
}

// -------------------- Playback clock --------------------
const canControl = () => state.isHost || state.isDj;
const livePlayback = () => (state.playback ? { ...state.playback, positionSec: expectedPosition(state.playback, clock.now()), updatedAt: clock.now() } : null);
const sync = { nudging: false, snapAt: 0, driftMs: 0 };
function syncTick() {
  const pb = state.playback;
  if (!pb || state.suppressSyncEvents) return;
  const yt = state.streamMode === 'youtube';
  const cm = $('cloudMediaPlayer');
  let actual;
  let duration;
  if (yt && state.ytPlayer && state.ytReady) {
    const st = state.ytPlayer.getPlayerState?.();
    if (st !== 1 && st !== 2) return; // buffering, or an ad is running
    actual = state.ytPlayer.getCurrentTime();
    duration = state.ytPlayer.getDuration();
  } else if (state.streamMode === 'cloud-media' && cm.src && cm.readyState >= 1 && !cm.seeking && !cm.ended) {
    actual = cm.currentTime;
    duration = cm.duration;
  } else return;
  const c = driftCorrection({
    actualSec: actual, expectedSec: expectedPosition(pb, clock.now(), duration), paused: pb.paused, nudging: sync.nudging, sinceSnapMs: Date.now() - sync.snapAt
  }, yt ? YOUTUBE_TUNING : FILE_TUNING);
  sync.driftMs = Math.round(c.driftMs);
  sync.nudging = c.action === 'nudge';
  if (c.action === 'snap') {
    sync.snapAt = Date.now();
    quietly(() => { if (yt) state.ytPlayer.seekTo(c.seekTo, true); else cm.currentTime = c.seekTo; });
  }
  if (!yt && cm.playbackRate !== c.rate) cm.playbackRate = c.rate;
}
setInterval(syncTick, 500);
/** Runs a change this client makes to its own player without reporting it back as a user action. */
function quietly(fn, ms = 600) {
  state.suppressSyncEvents = true;
  clearTimeout(quietly.timer);
  quietly.timer = setTimeout(() => { state.suppressSyncEvents = false; }, ms);
  fn();
}

async function playQueueItemOnStage(item, playback) {
  state.playback = playback ? { ...playback } : null;
  sync.nudging = false;
  sync.snapAt = Date.now();
  playback = livePlayback();
  $('localCopyPrompt').classList.add('hidden');
  if (state.localBroadcastStream) stopBroadcastStream(false);
  hideQueueStages();
  $('stagePlaceholder').classList.add('hidden');
  $('audioOnlyStage').classList.add('hidden');
  $('remoteVideo').classList.add('hidden');

  if (item.kind === 'youtube') {
    if (state.pocketMode && !state.isHost) {
      $('audioOnlyStage').classList.remove('hidden');
      $('audioStageSpec').textContent = 'YouTube · Audio Saver';
    } else {
      $('youtubeStageWrap').classList.remove('hidden');
    }

    await loadYouTubeApi();
    if (!state.ytPlayer) {
      state.ytPlayer = new window.YT.Player('youtubePlayerDiv', {
        videoId: item.videoId,
        playerVars: { autoplay: 1, rel: 0, modestbranding: 1, playsinline: 1 },
        events: {
          onReady: (ev) => {
            state.ytReady = true;
            if (playback?.positionSec > 1) ev.target.seekTo(playback.positionSec, true);
            if (playback?.paused) ev.target.pauseVideo();
            else ev.target.playVideo();
          },
          onStateChange: (ev) => {
            if (ev.data === window.YT.PlayerState.ENDED && state.isHost) wsSend({ type: 'queue-ended' });
            if (ev.data === window.YT.PlayerState.PLAYING) reportPlayback(false, state.ytPlayer.getCurrentTime());
            else if (ev.data === window.YT.PlayerState.PAUSED) reportPlayback(true, state.ytPlayer.getCurrentTime());
          }
        }
      });
    } else if (state.ytReady) {
      quietly(() => {
        state.ytPlayer.loadVideoById({ videoId: item.videoId, startSeconds: playback?.positionSec || 0 });
        if (playback?.paused) state.ytPlayer.pauseVideo();
      }, 1500);
    }
  } else if (item.kind === 'upload-audio' || item.kind === 'upload-video' || item.kind === 'local-file') {
    const cm = $('cloudMediaPlayer');
    if (item.kind === 'local-file') {
      const file = state.localFiles.get(item.id) || state.localFiles.get(item.clientRef);
      if (!file) { askForLocalCopy(item); return; }
      state.localFiles.set(item.id, file);
      if (state.localFileUrl) URL.revokeObjectURL(state.localFileUrl);
      state.localFileUrl = URL.createObjectURL(file);
      cm.removeAttribute('crossorigin');
      cm.src = state.localFileUrl;
    } else {
      const src = mediaSrc(item.mediaUrl);
      // Uploads on a friend's server need CORS so a recording may draw them. Other sites' links might not allow it.
      if (server.base && src.startsWith(server.base)) cm.crossOrigin = 'anonymous'; else cm.removeAttribute('crossorigin');
      cm.src = src;
    }
    if (item.kind === 'upload-audio' || item.audioOnly || (state.pocketMode && !state.isHost)) {
      $('audioOnlyStage').classList.remove('hidden');
      $('audioStageSpec').textContent = 'Shared Track · Synced';
      cm.classList.add('hidden');
    } else {
      cm.classList.remove('hidden');
    }
    state.suppressSyncEvents = true;
    if (playback?.positionSec > 0.5) cm.currentTime = playback.positionSec;
    quietly(() => {});
    if (item.kind === 'upload-audio' || item.audioOnly) watchElementAudio(cm);
    if (!playback?.paused) {
      cm.play().catch(() => {
        if (!state.isHost) $('enableAudioBtn').classList.remove('hidden');
      });
    }
  }
}

function applyQueueSync(playback) {
  if (!playback) return;
  state.playback = { ...playback };
  const target = expectedPosition(playback, clock.now());
  if (state.streamMode === 'youtube' && state.ytPlayer && state.ytReady) {
    quietly(() => {
      if (Math.abs((state.ytPlayer.getCurrentTime?.() || 0) - target) > 1) { sync.snapAt = Date.now(); state.ytPlayer.seekTo(target, true); }
      if (playback.paused) state.ytPlayer.pauseVideo(); else state.ytPlayer.playVideo();
    });
  } else if (state.streamMode === 'cloud-media') {
    const cm = $('cloudMediaPlayer');
    if (!cm.src) return;
    quietly(() => {
      if (Math.abs(cm.currentTime - target) > (playback.paused ? 0.05 : 0.4)) { sync.snapAt = Date.now(); cm.currentTime = target; }
      if (playback.paused) cm.pause(); else cm.play().catch(() => {});
    });
  }
  emit('playback', playback);
}
// Lets the visualizer hear a music file that plays in this window. The captured stream swaps its own tracks when the
// next song loads, sometimes a moment after 'playing', so follow it instead of reading it once. Chromium sends an
// element's sound only to its newest captured stream, so the visualizer and the recorder share this one.
let elementStream = null;
const playerStream = () => (elementStream ||= $('cloudMediaPlayer').captureStream?.() || null);
let elementTap = null;
function watchElementAudio(el) {
  try {
    if (!elementTap) {
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.8;
      elementTap = { ctx, analyser, source: null, track: '' };
    }
    const tap = () => {
      if (!elementTap) return;
      const stream = playerStream();
      stream?.addEventListener('addtrack', tap);
      const track = stream?.getAudioTracks().filter((t) => t.readyState === 'live').pop();
      if (!track || track.id === elementTap.track) return;
      elementTap.source?.disconnect();
      elementTap.source = elementTap.ctx.createMediaStreamSource(new MediaStream([track]));
      elementTap.source.connect(elementTap.analyser);
      elementTap.track = track.id;
      elementTap.ctx.resume().catch(() => {});
      wakeVisualizer();
    };
    el.addEventListener('playing', tap, { once: true });
  } catch {}
}
/** A controller changed playback on their own player. */
function reportPlayback(paused, positionSec) {
  if (state.suppressSyncEvents) return;
  if (canControl()) state.playback = { paused, positionSec, updatedAt: clock.now() };
  wsSend({ type: 'queue-sync', paused, positionSec });
}

/** Where the synced player is, or null when there is nothing to seek in (a live stream, or not loaded yet). */
function playerPosition() {
  const cm = $('cloudMediaPlayer');
  if (state.streamMode === 'cloud-media' && cm.readyState >= 1) return { current: cm.currentTime, duration: cm.duration };
  if (state.streamMode === 'youtube' && state.ytReady && state.ytPlayer?.getDuration) return { current: state.ytPlayer.getCurrentTime(), duration: state.ytPlayer.getDuration() };
  return null;
}
/** Moves the song for everyone. The room hears about it once, from here, not again from the player's own events. */
function seekPlayer(positionSec) {
  if (!canControl() || !playerPosition()) return;
  const yt = state.streamMode === 'youtube';
  const paused = state.playback ? Boolean(state.playback.paused) : !yt && $('cloudMediaPlayer').paused;
  sync.snapAt = Date.now();
  state.playback = { paused, positionSec, updatedAt: clock.now() };
  quietly(() => { if (yt) state.ytPlayer.seekTo(positionSec, true); else $('cloudMediaPlayer').currentTime = positionSec; });
  wsSend({ type: 'queue-sync', paused, positionSec });
}

const cmPlayer = $('cloudMediaPlayer');
cmPlayer.onplay = () => { if (state.streamMode === 'cloud-media') reportPlayback(false, cmPlayer.currentTime); };
cmPlayer.onpause = () => { if (state.streamMode === 'cloud-media' && !cmPlayer.ended && cmPlayer.src) reportPlayback(true, cmPlayer.currentTime); };
cmPlayer.onseeked = () => { if (state.streamMode === 'cloud-media') reportPlayback(cmPlayer.paused, cmPlayer.currentTime); };
cmPlayer.onended = () => { if (state.isHost && state.streamMode === 'cloud-media') wsSend({ type: 'queue-ended' }); };

// -------------------- Push-to-Talk Voice --------------------
async function startPttVoice() {
  if (state.pttActive) return;
  state.pttActive = true;
  $('pttBtn').classList.add('btn-active');
  wsSend({ type: 'ptt-state', speaking: true });

  try {
    if (!state.pttStream) {
      state.pttStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    }
    if (!state.pttCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      state.pttCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
      await state.pttCtx.audioWorklet.addModule('/pcm-capture-worklet.js');
      const src = state.pttCtx.createMediaStreamSource(state.pttStream);
      state.pttNode = new AudioWorkletNode(state.pttCtx, 'pcm-capture-processor', {
        processorOptions: { packetType: 2, mono: true }
      });
      state.pttNode.port.onmessage = (ev) => {
        if (state.pttActive && state.ws && state.ws.readyState === WebSocket.OPEN && state.ws.bufferedAmount < 128 * 1024) {
          state.ws.send(ev.data);
        }
      };
      src.connect(state.pttNode);
    }
    if (state.pttCtx.state === 'suspended') await state.pttCtx.resume();
  } catch {
    showToast('Microphone unavailable');
  }
}

function stopPttVoice() {
  if (!state.pttActive) return;
  state.pttActive = false;
  $('pttBtn').classList.remove('btn-active');
  wsSend({ type: 'ptt-state', speaking: false });
}

// -------------------- Presenter Screen & Lossless PCM Broadcast --------------------
async function startPcmCapture(mediaStream) {
  stopPcmCapture();
  const audioTracks = mediaStream.getAudioTracks();
  if (!audioTracks.length) return false;

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  state.captureCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
  await state.captureCtx.audioWorklet.addModule('/pcm-capture-worklet.js');

  const source = state.captureCtx.createMediaStreamSource(new MediaStream([audioTracks[0]]));
  const analyser = state.captureCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.8;
  state.analyser = analyser;

  state.captureNode = new AudioWorkletNode(state.captureCtx, 'pcm-capture-processor', {
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { packetType: 1, mono: false }
  });

  state.captureNode.port.onmessage = (ev) => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN && state.ws.bufferedAmount < 512 * 1024) {
      state.ws.send(ev.data);
    }
  };

  source.connect(analyser);
  analyser.connect(state.captureNode);
  state.pcmActive = true;
  return true;
}

function stopPcmCapture() {
  state.pcmActive = false;
  if (state.captureNode) { try { state.captureNode.disconnect(); } catch {} state.captureNode = null; }
  if (state.captureCtx) { try { state.captureCtx.close(); } catch {} state.captureCtx = null; }
  if (state.presenterId === state.peerId) state.analyser = null;
}

function stopBroadcastStream(notify = true) {
  stopPcmCapture();
  hideQueueStages();
  if (state.localBroadcastStream) {
    state.localBroadcastStream.getTracks().forEach((t) => t.stop());
    state.localBroadcastStream = null;
  }
  for (const pc of state.broadcastOutPeers.values()) {
    try { pc.close(); } catch {}
  }
  state.broadcastOutPeers.clear();

  const pv = $('hostPreviewVideo');
  pv.pause();
  pv.srcObject = null;
  pv.removeAttribute('src');
  pv.classList.add('hidden');
  if (state.movieObjectUrl) {
    URL.revokeObjectURL(state.movieObjectUrl);
    state.movieObjectUrl = null;
  }

  $('audioOnlyStage').classList.add('hidden');
  $('stagePlaceholder').classList.remove('hidden');
  $('stopStreamBtn').classList.add('hidden');

  state.streamMode = 'idle';
  if (notify) {
    wsSend({
      type: 'stream-status',
      streamMode: 'idle',
      pcmActive: false,
      nowPlaying: { title: 'Ready', artist: 'Share screen, audio, or queue a track', status: 'Paused' }
    });
  }
}

async function createBroadcastPeer(viewerId) {
  if (goesRemote(viewerId)) await iceReady();
  if (state.broadcastOutPeers.has(viewerId)) {
    try { state.broadcastOutPeers.get(viewerId).close(); } catch {}
    state.broadcastOutPeers.delete(viewerId);
  }
  if (!state.localBroadcastStream) return;

  const pc = new RTCPeerConnection(rtcConfigFor(viewerId));
  state.broadcastOutPeers.set(viewerId, pc);

  for (const track of state.localBroadcastStream.getTracks()) {
    pc.addTrack(track, state.localBroadcastStream);
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      wsSend({ type: 'signal', targetId: viewerId, channel: 'broadcast', signal: { candidate: e.candidate } });
    }
  };

  const profile = profileFor(viewerId);
  superviseConnection(pc, {
    isCurrent: () => state.broadcastOutPeers.get(viewerId) === pc,
    restart: () => sendRestartOffer(pc, viewerId, 'broadcast', (sdp) => enhanceAudioSDP(sdp, profileFor(viewerId).audioKbps * 1000)),
    rebuild: () => { if (state.localBroadcastStream && state.peersSnapshot.some((p) => p.id === viewerId)) createBroadcastPeer(viewerId); }
  });
  preferCodecs(pc);
  const offer = await pc.createOffer();
  offer.sdp = enhanceAudioSDP(offer.sdp, profile.audioKbps * 1000);
  await pc.setLocalDescription(offer);

  await tuneVideoSender(pc, {
    maxBitrateMbps: profile.mbps,
    maxFramerate: profile.fps,
    scaleDown: profile.scaleDown,
    audioBitrateKbps: profile.audioKbps,
    contentHint: $('contentHintSelect')?.value || 'detail'
  });

  wsSend({ type: 'signal', targetId: viewerId, channel: 'broadcast', signal: { sdp: pc.localDescription } });
}

async function broadcastToAllViewers() {
  for (const p of state.peersSnapshot) {
    if (p.id !== state.peerId) {
      await createBroadcastPeer(p.id);
    }
  }
}

// The desktop app explains blocked captures itself; don't follow that with "Nothing was shared".
let lastCaptureError = 0;
const captureErrorShown = () => Date.now() - lastCaptureError < 1500;
if (desktop) desktop.on('capture:error', (message) => { lastCaptureError = Date.now(); showToast(message); });

/** Feeds the visualizer from a shared stream that isn't going through the PCM capture graph. */
function watchProgramAudio(stream) {
  const track = stream && stream.getAudioTracks()[0];
  if (!track || !state.levelCtx && !window.AudioContext) return;
  try {
    if (!state.levelCtx) state.levelCtx = new AudioContext();
    state.levelCtx.resume().catch(() => {});
    const analyser = state.levelCtx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.8;
    state.levelCtx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    state.analyser = analyser;
  } catch {}
  wakeVisualizer();
}

async function startScreenShare(audioOnly = false) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast('Screen sharing requires a desktop browser on https://localhost:3443');
    return;
  }

  stopBroadcastStream(true);
  await ensureAudioPlayerReady().catch(() => {});

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia(displayConstraints(prefs.shareQuality, audioOnly));
    // Without the OS permission for system audio, the track arrives already ended and silent, and nothing throws.
    for (const t of stream.getAudioTracks().filter((x) => x.readyState === 'ended')) {
      stream.removeTrack(t);
      showToast(platform === 'darwin'
        ? 'System audio is blocked. Allow WaveRoom under Privacy & Security, System Audio Recording.'
        : 'System audio could not start, so only the picture is shared.');
    }
    const sound = stream.getAudioTracks()[0];
    if (desktop && sound && sound.getSettings().restrictOwnAudio === false && state.peersSnapshot.some((p) => p.id !== state.peerId && p.micOn)) {
      showToast('This system can’t keep your friends’ voices out of the shared sound, so they may hear an echo.');
    }

    if (audioOnly) {
      stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
      if (!stream.getAudioTracks().length) {
        showToast(desktop ? 'No system audio was shared' : 'Enable "Also share system audio" in the picker');
        return;
      }
    } else if (!stream.getAudioTracks().length) {
      showToast('Sharing video only (system audio was not enabled)');
    }

    // Razor-sharp text: tell the encoder this is detail content before it is added to any peer connection.
    stream.getVideoTracks().forEach((t) => { try { t.contentHint = $('contentHintSelect')?.value || 'detail'; } catch {} });
    state.localBroadcastStream = stream;
    state.streamMode = audioOnly ? 'audio' : 'screen';
    state.presenterId = state.peerId;

    // Same Wi-Fi: lossless PCM. Friends on other networks: stereo Opus over WebRTC, which copes with lost packets.
    const usePcm = $('pcmBoostToggle').checked && wantPcm();
    let pcmStarted = false;
    if (usePcm && stream.getAudioTracks().length) {
      pcmStarted = await startPcmCapture(stream);
    }

    $('stagePlaceholder').classList.add('hidden');
    $('stopStreamBtn').classList.remove('hidden');

    if (audioOnly) {
      $('audioOnlyStage').classList.remove('hidden');
      $('audioStageSpec').textContent = pcmStarted ? '48 kHz · 16-bit PCM' : `Stereo Opus · ${profileFor(null).audioKbps} kbps`;
      if (!pcmStarted) watchProgramAudio(stream);
    } else {
      const pv = $('hostPreviewVideo');
      pv.srcObject = stream;
      pv.muted = true;
      pv.classList.remove('hidden');
      pv.play().catch(() => {});
    }

    const primaryTrack = stream.getTracks()[0];
    if (primaryTrack) primaryTrack.onended = () => stopBroadcastStream(true);

    wsSend({
      type: 'stream-status',
      streamMode: state.streamMode,
      pcmActive: pcmStarted,
      sampleRate: 48000,
      nowPlaying: {
        title: audioOnly ? 'Audio stream' : `${state.displayName}'s screen`,
        artist: pcmStarted ? '48 kHz PCM' : `${profileFor(null).audioKbps} kbps Opus`,
        status: 'Playing'
      }
    });

    if (!audioOnly || !pcmStarted) await broadcastToAllViewers();
    showToast(audioOnly ? 'Your music is live' : 'Screen share live');
    wakeVisualizer();
  } catch (err) {
    if (err.name !== 'NotAllowedError') showToast(`Sharing could not start: ${err.message}`);
    else if (!captureErrorShown()) showToast('Nothing was shared');
  }
}

async function startLocalMovieFile(file) {
  if (!file) return;
  stopBroadcastStream(true);
  await ensureAudioPlayerReady().catch(() => {});

  const pv = $('hostPreviewVideo');
  state.movieObjectUrl = URL.createObjectURL(file);
  pv.src = state.movieObjectUrl;
  pv.muted = false;
  pv.classList.remove('hidden');
  $('stagePlaceholder').classList.add('hidden');
  $('stopStreamBtn').classList.remove('hidden');

  await pv.play();
  const captureFn = pv.captureStream || pv.mozCaptureStream;
  if (!captureFn) {
    showToast('Use Chrome or Edge for local file streaming');
    return;
  }

  state.localBroadcastStream = captureFn.call(pv, 60);
  state.streamMode = 'file';
  state.presenterId = state.peerId;

  let pcmStarted = false;
  if ($('pcmBoostToggle').checked && wantPcm() && state.localBroadcastStream.getAudioTracks().length) {
    pcmStarted = await startPcmCapture(state.localBroadcastStream);
  }

  wsSend({
    type: 'stream-status',
    streamMode: 'file',
    pcmActive: pcmStarted,
    nowPlaying: { title: file.name.replace(/\.[^.]+$/, ''), artist: 'Local file', status: 'Playing' }
  });

  await broadcastToAllViewers();
  showToast(`Streaming ${file.name}`);
}

// -------------------- Viewer WebRTC Receiver (Phones & Guests) --------------------
function teardownBroadcastInPc() {
  if (state.broadcastInPc) {
    try { state.broadcastInPc.close(); } catch {}
    state.broadcastInPc = null;
  }
  const rv = $('remoteVideo');
  rv.pause();
  rv.srcObject = null;
  rv.classList.add('hidden');
}

async function handleBroadcastSignal(fromId, signal) {
  if (goesRemote(fromId)) await iceReady();
  const restartable = signal.restart && state.broadcastInPc?.signalingState === 'stable';
  if (signal.sdp && signal.sdp.type === 'offer' && !restartable) {
    teardownBroadcastInPc();
  }

  if (!state.broadcastInPc) {
    const pc = new RTCPeerConnection(rtcConfigFor(fromId));
    state.broadcastInPc = pc;
    pc.addEventListener('connectionstatechange', () => samplePaths());

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        wsSend({ type: 'signal', targetId: fromId, channel: 'broadcast', signal: { candidate: e.candidate } });
      }
    };

    pc.ontrack = (e) => {
      const rv = $('remoteVideo');
      const incomingStream = e.streams[0] || new MediaStream([e.track]);
      if (rv.srcObject !== incomingStream) {
        rv.srcObject = incomingStream;
      }

      if (!state.pocketMode && state.streamMode !== 'audio') {
        $('stagePlaceholder').classList.add('hidden');
        $('audioOnlyStage').classList.add('hidden');
        rv.classList.remove('hidden');
      }

      // Start muted first so mobile Safari/Chrome NEVER block video frame rendering,
      // then unmute automatically if user already unlocked audio!
      rv.muted = !state.audioUnlocked || state.pcmActive;
      if (state.streamMode === 'audio' && !state.pcmActive) watchProgramAudio(incomingStream);
      rv.play().catch(() => {
        rv.muted = true;
        rv.play().catch(() => {});
      });

      if (!state.audioUnlocked) {
        $('enableAudioBtn').classList.remove('hidden');
      }
    };
  }

  const pc = state.broadcastInPc;
  if (signal.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    await flushIce('broadcast', fromId, pc);
    if (signal.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      answer.sdp = enhanceAudioSDP(answer.sdp, 510000);
      await pc.setLocalDescription(answer);
      wsSend({ type: 'signal', targetId: fromId, channel: 'broadcast', signal: { sdp: pc.localDescription } });
    }
  } else if (signal.candidate) {
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)); } catch {}
    } else {
      bufferIce('broadcast', fromId, signal.candidate);
    }
  }
}

// -------------------- Render Queue, People & Room State --------------------
function renderQueue() {
  const list = $('queueList');
  list.innerHTML = '';
  $('queueCount').textContent = String(state.queueSnapshot.length);

  if (state.queueSnapshot.length === 0) {
    const empty = document.createElement('div');
    empty.style.fontSize = '12px';
    empty.style.color = 'var(--text-3)';
    empty.style.padding = '12px 4px';
    empty.textContent = 'Queue is empty. Paste a YouTube link, type a song name, or upload an audio/video file above.';
    list.appendChild(empty);
    return;
  }

  for (const item of state.queueSnapshot) {
    const row = document.createElement('div');
    row.className = 'queue-item';

    const info = document.createElement('div');
    info.className = 'queue-info';

    const title = document.createElement('div');
    title.className = 'queue-title';
    title.textContent = item.title;

    const meta = document.createElement('div');
    meta.className = 'queue-meta';
    const typeTag = item.kind === 'youtube' ? 'YouTube' : ({ request: 'Request', 'local-file': 'Own copies' }[item.kind] || 'Uploaded');
    meta.textContent = `${typeTag} · Added by ${item.addedBy}`;

    info.appendChild(title);
    info.appendChild(meta);
    row.appendChild(info);

    const btns = document.createElement('div');
    btns.className = 'queue-btns';

    const voteBtn = document.createElement('button');
    const voted = (item.votes || []).includes(state.displayName);
    voteBtn.className = `vote-btn ${voted ? 'voted' : ''}`;
    voteBtn.textContent = `▲ ${(item.votes || []).length}`;
    voteBtn.onclick = () => wsSend({ type: 'queue-vote', itemId: item.id });
    btns.appendChild(voteBtn);

    if (state.isHost || state.isDj) {
      const playBtn = document.createElement('button');
      playBtn.className = 'btn btn-secondary btn-xs';
      playBtn.textContent = 'Play';
      playBtn.onclick = () => wsSend({ type: 'queue-play-now', itemId: item.id });
      btns.appendChild(playBtn);
    }

    if (state.isHost || item.addedBy === state.displayName) {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-ghost btn-xs';
      delBtn.textContent = '×';
      delBtn.onclick = () => wsSend({ type: 'queue-remove', itemId: item.id });
      btns.appendChild(delBtn);
    }

    row.appendChild(btns);
    list.appendChild(row);
  }
}

function setRoomMode(mode) {
  const changed = mode !== state.roomMode;
  state.roomMode = mode;
  document.querySelectorAll('[data-room-mode]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.roomMode === mode));
    b.disabled = !isMod() && b.dataset.roomMode !== mode;
  });
  $('roomView').dataset.mode = mode;
  if (!changed) return;
  // Movies favour smooth motion, calls and jams favour sharp text.
  $('contentHintSelect').value = MODE_PROFILES[mode].contentHint;
  updateEffectiveVolume();
  scheduleProfile();
  emit('mode', mode);
}
document.querySelectorAll('[data-room-mode]').forEach((b) => { b.onclick = () => wsSend({ type: 'set-mode', mode: b.dataset.roomMode }); });

function renderRoomState(msg) {
  state.peersSnapshot = msg.peers || [];
  state.queueSnapshot = msg.queue || [];
  state.activeQueueItem = msg.activeQueueItem || null;
  state.presenterId = msg.presenterId || msg.hostId;
  state.allowGuestShare = Boolean(msg.allowGuestShare);
  state.room = {
    locked: Boolean(msg.locked),
    waitingRoom: Boolean(msg.waitingRoom),
    allowUnmute: msg.allowUnmute !== false,
    allowChat: msg.allowChat !== false,
    allowGuestShare: Boolean(msg.allowGuestShare),
    allowGuestQueue: Boolean(msg.allowGuestQueue),
    allowAllDj: Boolean(msg.allowAllDj)
  };
  state.room.allowRecording = msg.allowRecording !== false;
  state.room.allowClipping = msg.allowClipping !== false;
  if (msg.queuePlayback && msg.activeQueueItem) state.playback = { ...msg.queuePlayback };
  state.spotlightId = msg.spotlightId || null;
  state.waiting = Array.isArray(msg.waiting) ? msg.waiting : [];
  state.hostId = msg.hostId;
  const meNow = state.peersSnapshot.find((p) => p.id === state.peerId);
  const wasMod = isMod();
  state.isCoHost = Boolean(meNow && meNow.isCoHost);
  if (wasMod !== isMod()) showToast(isMod() ? 'You are now a co-host' : 'You are no longer a co-host');
  state.streamMode = msg.streamMode;
  state.pcmActive = msg.pcmActive;
  if (msg.createdAt) state.roomCreatedAt = msg.createdAt;

  updateMediaSessionMetadata(msg.nowPlaying);
  renderQueue();
  renderMeetStrip();

  const dot = $('statusDot');
  const txt = $('codecStatusText');
  if (msg.streamMode === 'idle') {
    dot.classList.add('idle');
    txt.textContent = 'Standby';
  } else {
    dot.classList.remove('idle');
    const labelMap = {
      audio: '48 kHz PCM',
      screen: msg.pcmActive ? 'Screen · 48 kHz PCM' : 'Screen · Opus stereo',
      file: msg.pcmActive ? 'File · 48 kHz PCM' : 'File · Opus stereo',
      youtube: 'YouTube Sync',
      'cloud-media': 'Shared Track'
    };
    txt.textContent = labelMap[msg.streamMode] || msg.streamMode;
  }

  const iAmPresenter = state.presenterId === state.peerId;
  if (iAmPresenter) $('stopStreamBtn').classList.toggle('hidden', msg.streamMode === 'idle');

  if (!isMod()) {
    $('shareScreenBtn').classList.toggle('hidden', !state.allowGuestShare);
  } else {
    $('shareScreenBtn').classList.remove('hidden');
  }

  // If I am NOT the active presenter, render incoming stream stage
  if (!iAmPresenter) {
    const rv = $('remoteVideo');
    rv.muted = !state.audioUnlocked || msg.pcmActive;
    if (!state.audioUnlocked && msg.streamMode !== 'idle') {
      $('enableAudioBtn').classList.remove('hidden');
    }
    if (msg.streamMode === 'audio' || (state.pocketMode && msg.streamMode !== 'idle')) {
      rv.classList.add('hidden');
      $('youtubeStageWrap').classList.add('hidden');
      $('cloudMediaPlayer').classList.add('hidden');
      $('stagePlaceholder').classList.add('hidden');
      $('audioOnlyStage').classList.remove('hidden');
    } else if (msg.streamMode === 'idle') {
      rv.classList.add('hidden');
      hideQueueStages();
      $('audioOnlyStage').classList.add('hidden');
      $('stagePlaceholder').classList.remove('hidden');
      $('placeholderTitle').textContent = 'Connected';
      $('placeholderDesc').textContent = 'Share your screen, turn on cam/mic, or add tracks to the Queue.';
    }
  }

  const me = state.peersSnapshot.find((p) => p.id === state.peerId);
  if (me) {
    state.isDj = me.isHost || me.isDj || msg.allowAllDj;
    $('djRoleBadge').textContent = me.isHost ? 'Host' : (state.isDj ? 'Controller' : 'Listener');
  }

  $('peerCount').textContent = String(state.peersSnapshot.length);
  scheduleProfile();
  renderHealth();
  $('allowAllDjCheck').checked = Boolean(msg.allowAllDj);
  renderHostControls();
  renderPeople();
  renderChatPermissions();
  updateMediaButtons();
  setRoomMode(msg.mode || 'call');
  wakeVisualizer();
  emit('room-state', msg);
  if (state.negotiateOnJoin) {
    // We joined with camera/mic already on: offer to everyone who has no media of their own
    // (peers with media send us their offer from 'peer-joined', which avoids offer glare).
    state.negotiateOnJoin = false;
    for (const p of state.peersSnapshot) {
      if (p.id !== state.peerId && !p.camOn && !p.micOn) initiateCallPeer(p.id);
    }
  }
}

// -------------------- WebSocket + Stream Watchdog --------------------
// -------------------- Connection resilience (Sprint 8D) --------------------
// Reconnect with exponential backoff + full jitter (0.5 s → 15 s cap), so a room full of phones that all
// lost the same Wi-Fi don't stampede the server in lock-step. The session (room code, host key, name)
// lives in sessionStorage, so a refresh rejoins the same room — the host gets the same room back.
const SILENT_MS = 10000;
const SESSION_KEY = 'waveroom.session';
let reconnectAttempt = 0;
let lastMsgAt = Date.now();

function reconnectDelay(attempt) {
  const cap = Math.min(15000, 500 * 2 ** attempt);
  return Math.round(cap / 2 + Math.random() * (cap / 2));
}

function scheduleReconnect() {
  if (state.intentionalLeave || !state.roomCode) return;
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
  const wait = reconnectDelay(reconnectAttempt);
  reconnectAttempt += 1;
  $('codecStatusText').textContent = 'Reconnecting...';
  renderHealth();
  setLinkBanner(reconnectAttempt > 3 ? 'Weak connection — still trying to reconnect…' : 'Reconnecting…');
  state.reconnectTimer = setTimeout(() => { state.reconnectTimer = null; connectAndEnter(state.mode, state.roomCode); }, wait);
}

function setLinkBanner(text) {
  let el = document.getElementById('linkBanner');
  if (!text) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'linkBanner';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:9999;padding:6px 12px;border-radius:6px;font:500 13px/1.4 system-ui,sans-serif;background:rgba(20,22,28,.92);color:#f3f4f6;border:1px solid rgba(255,255,255,.12);pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = text;
}

function readSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}
function writeSession(v) {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...v, at: Date.now() })); } catch {}
}
function clearSession() {
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
}

// Stop every capture track and close every peer connection / audio graph: the camera, mic and
// screen-share indicators must go off the moment you leave, refresh or close the tab.
function releaseMedia() {
  for (const key of ['localBroadcastStream', 'localCallStream', 'pttStream']) {
    if (state[key]) { try { state[key].getTracks().forEach((t) => t.stop()); } catch {} state[key] = null; }
  }
  for (const map of [state.broadcastOutPeers, state.callPeers]) {
    for (const pc of map.values()) { try { pc.close(); } catch {} }
    map.clear();
  }
  if (state.broadcastInPc) { try { state.broadcastInPc.close(); } catch {} state.broadcastInPc = null; }
  for (const key of ['captureCtx', 'pttCtx', 'playerCtx']) {
    if (state[key]) { try { state[key].close(); } catch {} state[key] = null; }
  }
  for (const key of ['pingTimer', 'watchdogTimer', 'sessionTimer']) {
    if (state[key]) { clearInterval(state[key]); state[key] = null; }
  }
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  if (state.lobbyStream) { try { state.lobbyStream.getTracks().forEach((t) => t.stop()); } catch {} state.lobbyStream = null; }
  emit('release');
  for (const ctx of [boostCtx, elementTap && elementTap.ctx, state.chimeCtx]) { if (ctx) ctx.close().catch(() => {}); }
  boostCtx = null; elementTap = null; state.chimeCtx = null; boosts.clear();
  state.analyser = null;
  if (state.levelCtx) { try { state.levelCtx.close(); } catch {} state.levelCtx = null; state.levels.clear(); }
}

function leaveRoom() {
  emit('leaving');
  state.intentionalLeave = true;
  clearSession();
  try { if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify({ type: 'leave' })); } catch {}
  releaseMedia();
}

/** Back to the Lounge with a clean page. A recording that is still being written to disk is finished first. */
const exitTasks = [];
function exitToLounge(delay) {
  releaseMedia();
  const flushed = Promise.allSettled(exitTasks.map((fn) => fn()));
  Promise.all([Promise.race([flushed, new Promise((r) => setTimeout(r, 15000))]), new Promise((r) => setTimeout(r, delay))]).then(() => location.replace(location.pathname));
}

// Page is going away (refresh, close, navigate, iframe removed): release devices. A refresh keeps the
// session in sessionStorage, so the next load rejoins; a deliberate leave cleared it already.
window.addEventListener('pagehide', () => {
  state.intentionalLeave = true;
  releaseMedia();
  try { if (state.ws) state.ws.close(1001, 'pagehide'); } catch {}
});
window.addEventListener('online', () => {
  setTimeout(repairAll, 500);
  if (state.reconnectTimer && !state.intentionalLeave) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    connectAndEnter(state.mode, state.roomCode);
  }
});

function connectAndEnter(mode, roomCode = '') {
  state.mode = mode;
  state.intentionalLeave = false;
  state.displayName = ($('nameInput').value || '').trim() || (mode === 'host' ? 'Host' : 'Guest');

  if (state.ws && state.ws.readyState <= WebSocket.OPEN) { state.ws.onclose = null; try { state.ws.close(); } catch {} }
  const ws = new WebSocket(serverOrigin().replace(/^http/i, 'ws'));
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.onopen = () => {
    clock.reset();
    for (let i = 0; i < 4; i++) setTimeout(() => { if (state.ws === ws) wsSend({ type: 'ping', t: Date.now(), lastRtt: state.lastRtt }); }, i * 120);
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    const saved = readSession();
    const resumeKey = mode === 'host' && saved && saved.code === (state.roomCode || roomCode) ? saved.hostKey : undefined;
    if (mode === 'host') wsSend({ type: 'create-room', name: state.displayName, roomCode: state.roomCode || roomCode, resumeKey, mode: state.pendingMode });
    else wsSend({ type: 'join-room', name: state.displayName, roomCode: state.roomCode || roomCode });
  };

  ws.onmessage = async (event) => {
    lastMsgAt = Date.now();
    if (event.data instanceof ArrayBuffer) {
      if (state.playerNode) state.playerNode.port.postMessage(event.data, [event.data]);
      return;
    }

    const msg = JSON.parse(event.data);
    switch (msg.type) {
      case 'welcome':
        state.peerId = msg.peerId;
        break;
      case 'room-created':
        state.isHost = true;
        state.peerId = msg.peerId || state.peerId;
        state.roomCode = msg.roomCode;
        reconnectAttempt = 0;
        state.token = msg.token || '';
        loadIceConfig();
        writeSession({ mode: 'host', code: msg.roomCode, hostKey: msg.hostKey, name: state.displayName, server: server.base });
        setLinkBanner(null);
        if (!$('roomView').classList.contains('hidden')) { showToast('Reconnected'); resumeMedia(); break; }
        enterRoomUI();
        applyJoinMedia();
        break;
      case 'room-joined':
        state.isHost = false;
        state.roomCode = msg.roomCode;
        state.hostId = msg.hostId;
        reconnectAttempt = 0;
        state.token = msg.token || '';
        loadIceConfig();
        writeSession({ mode: 'guest', code: msg.roomCode, name: state.displayName, server: server.base });
        setLinkBanner(null);
        if (!$('roomView').classList.contains('hidden')) { showToast('Reconnected'); resumeMedia(); break; }
        enterRoomUI();
        applyJoinMedia();
        if (!state.audioUnlocked) $('enableAudioBtn').classList.remove('hidden');
        break;
      case 'room-state':
        renderRoomState(msg);
        break;
      case 'now-playing':
        updateMediaSessionMetadata(msg.nowPlaying);
        break;
      case 'queue-play':
        await playQueueItemOnStage(msg.item, msg.playback);
        break;
      case 'queue-sync':
        applyQueueSync(msg.playback);
        break;
      case 'host-open-request':
        if (state.isHost && msg.item?.searchUrl) {
          wsSend({ type: 'launch-host-app', customUrl: msg.item.searchUrl });
        }
        break;
      case 'peer-joined':
        net.remoteHints.set(msg.peerId, Boolean(msg.remote));
        if (!msg.resumed) { showToast(`${msg.name} joined`); emit('joined', msg); }
        if (state.localBroadcastStream && !(state.streamMode === 'audio' && state.pcmActive)) {
          await createBroadcastPeer(msg.peerId);
        }
        if (state.localCallStream) {
          await initiateCallPeer(msg.peerId);
        }
        break;
      case 'peer-needs-stream':
        if (state.localBroadcastStream && !(state.streamMode === 'audio' && state.pcmActive)) {
          await createBroadcastPeer(msg.peerId);
        }
        break;
      case 'peer-left':
        if (state.broadcastOutPeers.has(msg.peerId)) {
          try { state.broadcastOutPeers.get(msg.peerId).close(); } catch {}
          state.broadcastOutPeers.delete(msg.peerId);
        }
        if (state.callPeers.has(msg.peerId)) {
          try { state.callPeers.get(msg.peerId).close(); } catch {}
          state.callPeers.delete(msg.peerId);
        }
        state.remoteCallStreams.delete(msg.peerId);
        unwatchLevel(msg.peerId);
        renderMeetStrip();
        break;
      case 'stream-stopped':
        teardownBroadcastInPc();
        hideQueueStages();
        if (state.playerNode) state.playerNode.port.postMessage({ type: 'config', flush: true });
        break;
      case 'signal':
        if (msg.channel === 'call') {
          await handleCallSignal(msg.fromId, msg.signal);
        } else if (state.localBroadcastStream && msg.signal.sdp?.type === 'answer') {
          const pc = state.broadcastOutPeers.get(msg.fromId);
          if (pc) {
            // Start near the target instead of climbing from 300 kbps, so the first seconds of a film are sharp too.
            const target = profileFor(msg.fromId).mbps * 1000;
            const sdp = withStartBitrate(msg.signal.sdp.sdp, Math.round(target * (goesRemote(msg.fromId) ? 0.4 : 0.6)));
            await pc.setRemoteDescription({ type: msg.signal.sdp.type, sdp });
            await flushIce('broadcast', msg.fromId, pc);
          }
        } else if (state.localBroadcastStream && msg.signal.candidate) {
          const pc = state.broadcastOutPeers.get(msg.fromId);
          if (pc && pc.remoteDescription) {
            try { await pc.addIceCandidate(new RTCIceCandidate(msg.signal.candidate)); } catch {}
          } else {
            bufferIce('broadcast', msg.fromId, msg.signal.candidate);
          }
        } else {
          await handleBroadcastSignal(msg.fromId, msg.signal);
        }
        break;
      case 'peer-pocket-mode':
        if (state.broadcastOutPeers.has(msg.peerId)) {
          const pc = state.broadcastOutPeers.get(msg.peerId);
          const videoTrack = state.localBroadcastStream?.getVideoTracks()[0] || null;
          for (const sender of pc.getSenders()) {
            if (sender.track?.kind === 'video' || (!sender.track && videoTrack)) {
              sender.replaceTrack(msg.enabled ? null : videoTrack).catch(() => {});
            }
          }
        }
        break;
      case 'remote-playback-command':
        if (state.isHost && state.streamMode === 'file') {
          const pv = $('hostPreviewVideo');
          if (msg.action === 'play-pause') {
            if (pv.paused) pv.play().catch(() => {});
            else pv.pause();
          } else if (msg.action === 'next') {
            pv.currentTime = Math.min(pv.duration || 0, pv.currentTime + 15);
          } else if (msg.action === 'previous') {
            pv.currentTime = Math.max(0, pv.currentTime - 15);
          }
        }
        break;
      case 'force-mute':
        if (state.micOn || state.pttUnmuted) {
          state.pttUnmuted = false;
          await setMeetMedia({ mic: false });
        }
        showToast(msg.reason || (msg.by ? `${msg.by} muted your microphone` : 'Your microphone was muted'));
        break;
      case 'reaction':
        spawnReaction(msg.emoji);
        break;
      case 'resync-now':
        if (state.playerNode) state.playerNode.port.postMessage({ type: 'config', flush: true });
        if (msg.playback) applyQueueSync(msg.playback);
        break;
      case 'ptt-state':
        state.ducking = msg.speaking;
        updateEffectiveVolume();
        if (msg.speaking) showToast(`${msg.name} is speaking`);
        break;
      case 'chat':
        addChatMessage(msg.message);
        break;
      case 'chat-update':
        updateChatMessage(msg.message);
        break;
      case 'room-extras':
        applyRoomExtras(msg);
        break;
      case 'polls':
        state.polls = msg.polls || [];
        renderPolls();
        break;
      case 'notes':
        applyRemoteNotes(msg.notes, msg.by);
        break;
      case 'decisions':
        state.decisions = msg.decisions || [];
        renderDecisions();
        break;
      case 'waiting':
        showWaitingView(msg.roomTitle);
        break;
      case 'knock':
        playKnockChime();
        showToast(`${msg.name} is waiting to join`);
        emit('knock', msg);
        break;
      case 'denied':
      case 'removed':
        state.intentionalLeave = true;
        clearSession();
        showToast(msg.message);
        exitToLounge(1800);
        break;
      case 'force-cam-off':
        if (state.camOn) await setMeetMedia({ cam: false });
        showToast(msg.by ? `${msg.by} turned off your camera` : 'Your camera was turned off');
        break;
      case 'force-stop-share':
        if (state.localBroadcastStream) stopBroadcastStream(true);
        showToast(msg.reason || (msg.by ? `${msg.by} stopped your screen share` : 'Screen share stopped'));
        break;
      case 'force-stop-capture':
        emit('force-stop-capture', msg);
        break;
      case 'hand-lowered':
        state.handRaised = false;
        $('raiseHandBtn').classList.remove('btn-active');
        showToast(msg.by ? `${msg.by} lowered your hand` : 'Your hand was lowered');
        break;
      case 'toast':
        showToast(msg.text);
        break;
      case 'host-left':
        state.intentionalLeave = true;
        clearSession();
        showToast(msg.message);
        exitToLounge(1500);
        break;
      case 'error':
        state.intentionalLeave = true;
        clearSession();
        showToast(msg.message);
        setLinkBanner(null);
        ws.close();
        if (!state.roomCode || !$('roomView').classList.contains('hidden')) { state.roomCode = null; releaseMedia(); showView('landingView'); loadLiveLanRooms(); }
        break;
      case 'pong':
        state.lastRtt = Date.now() - msg.t;
        clock.add(msg.t, msg.serverTime, Date.now());
        $('pingPill').textContent = `${state.lastRtt} ms`;
        if (!$('healthPopover').classList.contains('hidden')) renderHealth();
        break;
    }
  };

  ws.onclose = () => {
    if (state.ws !== ws) return; // a superseded socket
    $('statusDot').classList.add('idle');
    if (state.pingTimer) { clearInterval(state.pingTimer); state.pingTimer = null; }
    if (state.watchdogTimer) { clearInterval(state.watchdogTimer); state.watchdogTimer = null; }
    scheduleReconnect();
  };

  lastMsgAt = Date.now();
  if (state.pingTimer) clearInterval(state.pingTimer);
  state.pingTimer = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      wsSend({ type: 'ping', t: Date.now(), lastRtt: state.lastRtt });
      // Half-open socket (laptop slept, Wi-Fi switched): pongs stopped, but 'close' never fires.
      if (Date.now() - lastMsgAt > SILENT_MS) {
        ws.onclose = null;
        try { ws.close(); } catch {}
        $('statusDot').classList.add('idle');
        clearInterval(state.pingTimer); state.pingTimer = null;
        if (state.watchdogTimer) { clearInterval(state.watchdogTimer); state.watchdogTimer = null; }
        scheduleReconnect();
      }
    }
  }, 2500);

  // Watchdog: if a stream is active on the room, but viewer hasn't received frames yet, automatically request a fresh offer
  if (state.watchdogTimer) clearInterval(state.watchdogTimer);
  state.watchdogTimer = setInterval(() => {
    const iAmViewer = state.presenterId && state.presenterId !== state.peerId;
    const expectsVideo = state.streamMode === 'screen' || state.streamMode === 'file';
    const rv = $('remoteVideo');
    if (iAmViewer && expectsVideo && !state.pocketMode && (!rv.srcObject || rv.readyState < 2)) {
      wsSend({ type: 'request-stream-offer' });
    }
  }, 2600);
}

// Back after a network change. The server knows us under a new id, so every media connection is made again, and
// whatever was on before (mic, camera, a running share) comes back without anyone clicking anything.
function resumeMedia() {
  for (const map of [state.callPeers, state.broadcastOutPeers]) {
    for (const pc of map.values()) { try { pc.close(); } catch {} }
    map.clear();
  }
  teardownBroadcastInPc();
  state.remoteCallStreams.clear();
  state.pendingIce.clear();
  wsSend({ type: 'media-presence', camOn: state.camOn, micOn: state.micOn });
  if (state.handRaised) wsSend({ type: 'raise-hand', raised: true });
  if (state.localCallStream) state.negotiateOnJoin = true;
  const share = state.localBroadcastStream;
  if (share && share.getTracks().some((t) => t.readyState === 'live')) {
    const mode = share.getVideoTracks().length ? ($('hostPreviewVideo').src ? 'file' : 'screen') : 'audio';
    state.streamMode = mode;
    state.presenterId = state.peerId;
    announceStreamAudio();
    if (!(mode === 'audio' && state.captureNode)) once('room-state', () => broadcastToAllViewers());
  }
  renderMeetStrip();
  emit('reconnected');
}
const once = (type, fn) => hub.addEventListener(type, (e) => fn(e.detail), { once: true });

const VIEWS = ['landingView', 'lobbyView', 'waitingView', 'roomView', 'vaultView'];
function showView(id) { for (const v of VIEWS) $(v).classList.toggle('hidden', v !== id); emit('view', id); }

function enterRoomUI() {
  showView('roomView');
  $('roomCodeDisplay').textContent = state.roomCode;
  fetchServerInfo(state.roomCode);

  $('sharePopoverCode').textContent = state.roomCode;
  $('tbRoomLabel').textContent = state.roomCode;
  if (state.isHost) {
    $('appsMenuBtn').classList.remove('hidden');
    $('shareLosslessBtn').classList.remove('hidden');
    $('localMovieLabel').classList.remove('hidden');
    $('hostQualityGroup').classList.remove('hidden');
    $('hostPermissionsBox').classList.remove('hidden');
  } else {
    $('hostWinTip').classList.add('hidden');
    $('guestAudioGroup').classList.remove('hidden');
    $('pocketModeBtn').classList.remove('hidden');
    $('pttBtn').classList.remove('hidden');
  }

  renderHealth();
  samplePaths();
  emit('entered');
  // Live session timer (like Google Meet)
  if (state.sessionTimer) clearInterval(state.sessionTimer);
  state.sessionTimer = setInterval(() => {
    const sec = Math.max(0, Math.floor((Date.now() - state.roomCreatedAt) / 1000));
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    $('sessionTimerPill').textContent = `${m}:${s}`;
  }, 1000);
}

// -------------------- Event Listeners --------------------
for (const [id, mode] of [['createRoomBtn', 'call'], ['movieNightBtn', 'movie'], ['musicJamBtn', 'music']]) {
  $(id).onclick = () => { state.pendingMode = mode; useServer(''); openLobby('host'); };
}
$('joinRoomBtn').onclick = () => {
  const invite = parseInvite($('roomCodeInput').value);
  if (!invite) return showToast('Enter a room code or paste an invite link');
  openInvite(invite);
};
/** Points this client at another WaveRoom server ('' is our own). Only the desktop app can do that in place. */
function useServer(origin) {
  const next = origin === location.origin ? '' : origin;
  if (next === server.base) return;
  server.base = next;
  let host = '';
  try { host = new URL(next || location.origin).hostname; } catch {}
  net.ownOriginRemote = !isPrivateHost(host);
  state.token = '';
  if (net.ownOriginRemote) setConnectMode('remote');
  loadIceConfig();
}
function openInvite({ code, server: origin }) {
  if (origin && origin !== location.origin) {
    if (!desktop) { location.href = `${origin}/${code ? `?room=${encodeURIComponent(code)}` : ''}`; return; }
    useServer(origin);
  } else useServer('');
  if (!code) { showToast('That link has no room code'); return; }
  openLobby('guest', code);
}

$('roomCodeInput').onkeydown = (e) => { if (e.key === 'Enter') $('joinRoomBtn').click(); };
$('ipSelect').onchange = (e) => fetchServerInfo(state.roomCode, e.target.value);

document.querySelectorAll('[data-launch-app]').forEach((btn) => {
  btn.onclick = () => wsSend({ type: 'launch-host-app', appKey: btn.dataset.launchApp });
});

$('toggleMicBtn').onclick = () => toggleMeetMedia('mic');
$('toggleCamBtn').onclick = () => toggleMeetMedia('cam');
function toggleHand() {
  state.handRaised = !state.handRaised;
  $('raiseHandBtn').classList.toggle('btn-active', state.handRaised);
  wsSend({ type: 'raise-hand', raised: state.handRaised });
}
$('raiseHandBtn').onclick = toggleHand;

$('shareScreenBtn').onclick = () => startScreenShare(false);
$('shareLosslessBtn').onclick = () => startScreenShare(true);
$('stopStreamBtn').onclick = () => stopBroadcastStream(true);

$('movieFileInput').onchange = (e) => {
  const file = e.target.files?.[0];
  if (file) startLocalMovieFile(file);
  e.target.value = '';
};

$('qualitySelect').onchange = async () => {
  await applyProfile();
  showToast(`LAN bitrate set to ${$('qualitySelect').value} Mbps`);
};

$('contentHintSelect').onchange = () => applyProfile();

document.querySelectorAll('#qualityModeSeg [data-qmode]').forEach((b) => {
  b.onclick = async () => {
    state.qualityMode = b.dataset.qmode;
    try { localStorage.setItem(QMODE_KEY, state.qualityMode); } catch {}
    await applyProfile();
    showToast({ auto: 'Auto adaptive quality', lossless: 'Forced lossless PCM', saver: 'Data saver on' }[state.qualityMode]);
  };
});

$('resyncBtn').onclick = () => wsSend({ type: 'resync-request' });
$('allowAllDjCheck').onchange = (e) => wsSend({ type: 'toggle-dj', targetId: 'ALL', enabled: e.target.checked });
$('enableAudioBtn').onclick = () => activateGuestAudioAndEarbuds();

$('queueForm').onsubmit = (e) => {
  e.preventDefault();
  const input = $('queueInput');
  const query = input.value.trim();
  if (!query) return;
  wsSend({ type: 'queue-add', query });
  input.value = '';
};

$('queueFileUpload').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file || !state.roomCode) return;
  const label = $('uploadFileLabel');
  label.textContent = 'Uploading...';
  try {
    const res = await fetch(api(`/api/rooms/${encodeURIComponent(state.roomCode)}/upload`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
        'X-Sender-Name': encodeURIComponent(state.displayName || 'Guest')
      },
      body: file
    });
    const data = await res.json();
    if (!data.ok) showToast(data.error || 'Upload failed');
  } catch {
    showToast('Upload failed');
  } finally {
    label.textContent = 'Upload audio/video';
    e.target.value = '';
  }
};

$('pocketModeBtn').onclick = () => {
  state.pocketMode = !state.pocketMode;
  $('pocketModeBtn').classList.toggle('btn-active', state.pocketMode);
  wsSend({ type: 'pocket-mode', enabled: state.pocketMode });
  if (state.pocketMode) {
    $('remoteVideo').classList.add('hidden');
    $('youtubeStageWrap').classList.add('hidden');
    $('cloudMediaPlayer').classList.add('hidden');
    $('audioOnlyStage').classList.remove('hidden');
    showToast('Video paused — audio only');
  } else if (state.streamMode !== 'audio' && state.streamMode !== 'idle') {
    $('audioOnlyStage').classList.add('hidden');
    if (state.streamMode === 'youtube') $('youtubeStageWrap').classList.remove('hidden');
    else if (state.streamMode === 'cloud-media') $('cloudMediaPlayer').classList.remove('hidden');
    else $('remoteVideo').classList.remove('hidden');
  }
};

state.volume = prefs.media;
for (const id of ['volumeSlider', 'mixVolume']) {
  $(id).value = Math.round(state.volume * 100);
  $(id).oninput = (e) => {
    state.volume = Number(e.target.value) / 100;
    for (const other of ['volumeSlider', 'mixVolume']) $(other).value = e.target.value;
    $('mixVolumeOut').textContent = `${e.target.value}%`;
    savePrefs({ media: state.volume });
    updateEffectiveVolume();
  };
}
$('mixVolumeOut').textContent = `${$('mixVolume').value}%`;

$('lipSyncSlider').oninput = (e) => {
  const ms = Number(e.target.value);
  $('lipSyncVal').textContent = `${ms}ms`;
  if (state.playerNode) state.playerNode.port.postMessage({ type: 'config', extraDelayMs: ms });
  wsSend({ type: 'lip-sync', ms });
};

$('pttBtn').onpointerdown = () => startPttVoice();
$('pttBtn').onpointerup = () => stopPttVoice();
$('pttBtn').onpointerleave = () => stopPttVoice();

document.querySelectorAll('[data-react]').forEach((btn) => {
  btn.onclick = () => wsSend({ type: 'reaction', emoji: btn.dataset.react });
});

// Shortcuts: Ctrl/Cmd+D mic, Ctrl/Cmd+E camera, Ctrl/Cmd+Alt+H hand, hold Space to talk, F fullscreen, M mic.
window.addEventListener('keydown', (e) => {
  const inRoom = Boolean(state.roomCode) && !$('roomView').classList.contains('hidden');
  const inLobby = !$('lobbyView').classList.contains('hidden');
  const mod = e.ctrlKey || e.metaKey;
  const key = (e.key || '').toLowerCase();
  if (mod && !e.altKey && !e.shiftKey && key === 'd' && (inRoom || inLobby)) {
    e.preventDefault();
    if (inLobby) $('lobbyMicBtn').click(); else toggleMeetMedia('mic');
    return;
  }
  if (mod && !e.altKey && !e.shiftKey && key === 'e' && (inRoom || inLobby)) {
    e.preventDefault();
    if (inLobby) $('lobbyCamBtn').click(); else toggleMeetMedia('cam');
    return;
  }
  if (mod && e.altKey && (key === 'h' || e.code === 'KeyH') && inRoom) {
    e.preventDefault();
    toggleHand();
    return;
  }
  if (e.key === 'Escape' && inRoom) {
    const anyPop = POPOVERS.some((id) => !$(id).classList.contains('hidden'));
    if (anyPop) closePopovers(); else if (drawerOpen()) closeDrawer();
    return;
  }
  if (e.altKey && !mod && inRoom && /^[1-6]$/.test(e.key)) {
    e.preventDefault();
    const name = Object.keys(RAIL_TABS)[Number(e.key) - 1];
    if (drawerOpen() && activeRailTab === name) closeDrawer(); else openDrawer(name);
    return;
  }
  if (e.key === 'F11' && winApi) {
    e.preventDefault();
    winApi.isFullscreen().then((f) => winApi.setFullscreen(!f)).catch(() => {});
    return;
  }
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (!inRoom) return;
  if (e.code === 'Space' && !e.repeat) {
    e.preventDefault();
    // Push-to-talk: hold Space to unmute while it is held.
    if (!state.micOn && (isMod() || state.room.allowUnmute)) {
      state.pttUnmuted = true;
      setMeetMedia({ mic: true });
    }
  } else if ((key === 'f') && !mod) {
    $('fullscreenBtn').click();
  } else if ((key === 'm') && !mod) {
    $('toggleMicBtn').click();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && state.pttUnmuted) {
    e.preventDefault();
    state.pttUnmuted = false;
    setMeetMedia({ mic: false });
  }
});

document.querySelectorAll('[data-media]').forEach((btn) => {
  btn.onclick = () => wsSend({ type: 'media-control', action: btn.dataset.media, source: 'remote' });
});

const RAIL_TABS = { peers: ['tabPeersBtn', 'peersPanel'], chat: ['tabChatBtn', 'chatPanel'], notes: ['tabNotesBtn', 'notesPanel'], clips: ['tabClipsBtn', 'clipsPanel'], queue: ['tabQueueBtn', 'queuePanel'], net: ['tabNetBtn', 'netPanel'] };
const RAIL_TITLES = { peers: 'People', chat: 'Chat', notes: 'Notes and decisions', clips: 'Recordings and clips', queue: 'Queue', net: 'Network' };
let activeRailTab = 'chat';
const drawerOpen = () => !$('workspaceGrid').classList.contains('sidebar-collapsed');
function syncRailButtons() {
  const open = drawerOpen();
  for (const [name, [btn]] of Object.entries(RAIL_TABS)) {
    const on = open && name === activeRailTab;
    $(btn).classList.toggle('active', on);
    $(btn).setAttribute('aria-pressed', String(on));
  }
}
function setSidebarTab(tab) {
  activeRailTab = tab;
  for (const [name, [, panel]] of Object.entries(RAIL_TABS)) $(panel).classList.toggle('hidden', name !== tab);
  $('drawerTitle').textContent = RAIL_TITLES[tab];
  // Notes and clips live behind the More menu, so they show their name instead of a tab.
  $('drawerTitle').classList.toggle('hidden', !['notes', 'clips'].includes(tab));
  $('chatDockBtn').classList.toggle('active', drawerOpen() && tab === 'chat');
  $('queueDockBtn').classList.toggle('active', drawerOpen() && tab === 'queue');
  if (tab === 'net') { closePopovers(); $('netPanel').appendChild($('healthBody')); renderHealth(); samplePaths(); }
  if (tab === 'chat' && drawerOpen()) {
    unreadChat = 0;
    $('chatUnread').classList.add('hidden');
    const box = $('chatMessages');
    box.scrollTop = box.scrollHeight;
  }
  syncRailButtons();
}
function openDrawer(tab) {
  closePopovers();
  if (tab) activeRailTab = tab;
  $('workspaceGrid').classList.remove('sidebar-collapsed');
  setSidebarTab(activeRailTab);
}
function closeDrawer() {
  $('workspaceGrid').classList.add('sidebar-collapsed');
  $('chatDockBtn').classList.remove('active');
  $('queueDockBtn').classList.remove('active');
  syncRailButtons();
}
for (const name of Object.keys(RAIL_TABS)) {
  $(RAIL_TABS[name][0]).onclick = () => openDrawer(name);
}
for (const [id, name] of [['chatDockBtn', 'chat'], ['queueDockBtn', 'queue']]) {
  $(id).onclick = () => (drawerOpen() && activeRailTab === name ? closeDrawer() : openDrawer(name));
}
$('sidebarToggleBtn').onclick = closeDrawer;
setSidebarTab('chat');

const copyText = async (text, label) => {
  if (!text) return showToast('Link not available yet');
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copied`);
  } catch {
    showToast(text);
  }
};
const copyJoinLink = () => copyInvite(state.roomCode);
$('copyLinkBtn').onclick = () => copyText(state.lanUrl || window.location.href, 'LAN link');
$('roomCodeChip').onclick = copyJoinLink;
$('copyHttpLinkBtn').onclick = () => copyText(state.lanHttpUrl, 'HTTP link');
$('copyPublicLinkBtn').onclick = () => copyText(publicRoomUrl(), 'Public link');

$('fullscreenBtn').onclick = () => {
  const box = $('cinemaBox');
  if (!document.fullscreenElement) box.requestFullscreen?.().catch(() => {});
  else document.exitFullscreen?.().catch(() => {});
};

$('leaveBtn').onclick = () => {
  leaveRoom();
  exitToLounge(120); // let the 'leave' frame flush
};

// ======================================================================================
// Pre-join green room, devices, layouts, host controls, chat, polls, notes, clips, desktop
// ======================================================================================

// -------------------- Popovers --------------------
const POPOVERS = ['sharePopover', 'hostControlsPopover', 'devicePopover', 'peerMenu', 'healthPopover', 'shareMenu', 'reactMenu', 'moreMenu', 'mixPopover', 'clipMenu'];
const POPOVER_BUTTONS = { sharePopover: 'sharePillBtn', hostControlsPopover: 'hostControlsBtn', healthPopover: 'healthPillBtn', shareMenu: 'shareMenuBtn', reactMenu: 'reactMenuBtn', moreMenu: 'moreMenuBtn', mixPopover: 'mixBtn', clipMenu: 'clipMenuBtn' };
function syncPopoverButtons() {
  for (const [pop, btn] of Object.entries(POPOVER_BUTTONS)) $(btn).setAttribute('aria-expanded', String(!$(pop).classList.contains('hidden')));
}
function closePopovers(except = '') {
  for (const id of POPOVERS) if (id !== except) $(id).classList.add('hidden');
  syncPopoverButtons();
}
function togglePopover(id) {
  const el = $(id);
  const open = el.classList.contains('hidden');
  closePopovers(id);
  el.classList.toggle('hidden', !open);
  if (open && id === 'healthPopover') { $('healthPopover').appendChild($('healthBody')); if (activeRailTab === 'net') closeDrawer(); renderHealth(); samplePaths(); }
  syncPopoverButtons();
  return open;
}
// Places a fixed-position popover next to `anchor`, above it when there is no room below.
function placeFixed(el, anchor) {
  const r = anchor.getBoundingClientRect();
  el.style.position = 'fixed';
  el.classList.remove('hidden');
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
  const below = r.bottom + 6 + h < window.innerHeight - 8;
  el.style.left = `${left}px`;
  el.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;
}
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.popover, .pop-anchor, .caret-btn, .peer-more-btn')) return;
  closePopovers();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePopovers(); });

// -------------------- Devices --------------------
const DEVICE_KEYS = { audioinput: 'audioIn', videoinput: 'videoIn', audiooutput: 'audioOut' };
const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

async function populateDeviceSelects() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices;
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const names = { audioinput: 'Microphone', videoinput: 'Camera', audiooutput: 'Speaker' };
  for (const sel of document.querySelectorAll('select[data-device-kind]')) {
    const kind = sel.dataset.deviceKind;
    const key = DEVICE_KEYS[kind];
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = kind === 'audiooutput' && !canPickSpeaker ? 'System default (set by your OS)' : 'System default';
    sel.appendChild(def);
    let n = 0;
    for (const d of devices) {
      if (d.kind !== kind || !d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
      n += 1;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `${names[kind]} ${n}`;
      sel.appendChild(opt);
    }
    sel.value = [...sel.options].some((o) => o.value === state.devices[key]) ? state.devices[key] : '';
    sel.disabled = kind === 'audiooutput' && !canPickSpeaker;
  }
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => populateDeviceSelects());

function applySpeaker() {
  if (!canPickSpeaker) return;
  const id = state.devices.audioOut || '';
  const els = [...document.querySelectorAll('#callAudio audio'), $('remoteVideo'), $('cloudMediaPlayer'), $('hostPreviewVideo')];
  for (const el of els) { try { el.setSinkId(id).catch(() => {}); } catch {} }
  if (boostCtx && boostCtx.setSinkId) boostCtx.setSinkId(id).catch(() => {});
  if (state.playerCtx && typeof state.playerCtx.setSinkId === 'function') state.playerCtx.setSinkId(id).catch(() => {});
}

// Swaps the live mic or camera for the newly picked device on every call connection, no renegotiation.
async function switchLiveDevice(kind) {
  const s = state.localCallStream;
  const trackKind = kind === 'audioinput' ? 'audio' : 'video';
  const old = s ? (trackKind === 'audio' ? s.getAudioTracks()[0] : s.getVideoTracks()[0]) : null;
  if (!old) return;
  let fresh;
  try { fresh = await getTrack(trackKind); } catch (err) { showToast(`Could not switch device: ${err.message}`); return; }
  if (trackKind === 'audio') fresh.enabled = state.micOn;
  s.removeTrack(old);
  s.addTrack(fresh);
  old.stop();
  for (const pc of state.callPeers.values()) {
    for (const sender of pc.getSenders()) {
      if (sender.track && sender.track.kind === trackKind) sender.replaceTrack(fresh).catch(() => {});
    }
  }
  watchLevel(state.peerId, s);
  renderMeetStrip();
}

document.querySelectorAll('select[data-device-kind]').forEach((sel) => {
  sel.onchange = async () => {
    const kind = sel.dataset.deviceKind;
    state.devices[DEVICE_KEYS[kind]] = sel.value;
    saveDevicePrefs();
    document.querySelectorAll(`select[data-device-kind="${kind}"]`).forEach((other) => { other.value = sel.value; });
    if (kind === 'audiooutput') return applySpeaker();
    if (!$('lobbyView').classList.contains('hidden')) return startLobbyPreview();
    await switchLiveDevice(kind);
  };
});

function openDevicePopover(which, anchor) {
  const pop = $('devicePopover');
  const wasOpen = !pop.classList.contains('hidden') && pop.dataset.which === which;
  closePopovers();
  if (wasOpen) return;
  pop.dataset.which = which;
  $('devPopMic').classList.toggle('hidden', which !== 'mic');
  $('devPopSpeaker').classList.toggle('hidden', which !== 'mic');
  $('devPopCam').classList.toggle('hidden', which !== 'cam');
  populateDeviceSelects().then(() => placeFixed(pop, anchor));
  placeFixed(pop, anchor);
}
$('micDevBtn').onclick = (e) => openDevicePopover('mic', e.currentTarget);
$('camDevBtn').onclick = (e) => openDevicePopover('cam', e.currentTarget);

// -------------------- Pre-join green room --------------------
let lobbyMeterRaf = 0;
let lobbyMeterCtx = null;
try {
  const prefs = JSON.parse(localStorage.getItem('waveroom.joinPrefs') || 'null');
  if (prefs) { state.joinWithMic = prefs.mic !== false; state.joinWithCam = prefs.cam !== false; }
} catch {}

function stopLobbyStream() {
  if (lobbyMeterRaf) cancelAnimationFrame(lobbyMeterRaf);
  lobbyMeterRaf = 0;
  if (lobbyMeterCtx) { try { lobbyMeterCtx.close(); } catch {} lobbyMeterCtx = null; }
  if (state.lobbyStream) { state.lobbyStream.getTracks().forEach((t) => t.stop()); state.lobbyStream = null; }
  $('lobbyVideo').srcObject = null;
  $('lobbyMicLevel').style.transform = 'scaleX(0)';
  drawLobbyWave(null);
}

// Live mic waveform in the Green Room (bars driven by the analyser; flat line when the mic is off).
function drawLobbyWave(freq) {
  const c = $('lobbyWave');
  if (!c) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const bars = Math.max(12, Math.floor(w / (6 * dpr)));
  const step = w / bars;
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, '#F2A93B');
  grad.addColorStop(1, '#F6C878');
  ctx.fillStyle = freq ? grad : 'rgba(255,255,255,0.14)';
  for (let i = 0; i < bars; i++) {
    const v = freq ? freq[Math.min(freq.length - 1, Math.floor((i / bars) * freq.length * 0.6))] / 255 : 0;
    const bh = Math.max(2 * dpr, v * h);
    ctx.beginPath();
    ctx.roundRect(i * step + step * 0.2, (h - bh) / 2, step * 0.6, bh, step * 0.3);
    ctx.fill();
  }
}

function lobbyInitials() {
  const name = ($('nameInput').value || '').trim();
  const parts = name.split(/\s+/).filter(Boolean);
  const text = parts.length ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() : '?';
  $('lobbyAvatar').textContent = text;
  $('lobbyNameTag').textContent = name || 'You';
}

function renderLobbyToggles() {
  lobbyInitials();
  const mic = $('lobbyMicBtn');
  const cam = $('lobbyCamBtn');
  mic.classList.toggle('btn-active', state.joinWithMic);
  cam.classList.toggle('btn-active', state.joinWithCam);
  mic.querySelector('span').textContent = state.joinWithMic ? 'Mic on' : 'Mic off';
  cam.querySelector('span').textContent = state.joinWithCam ? 'Cam on' : 'Cam off';
  mic.dataset.tip = state.joinWithMic ? 'Turn off microphone (Ctrl/Cmd+D)' : 'Turn on microphone (Ctrl/Cmd+D)';
  cam.dataset.tip = state.joinWithCam ? 'Turn off camera (Ctrl/Cmd+E)' : 'Turn on camera (Ctrl/Cmd+E)';
  const hasVideo = Boolean(state.lobbyStream && state.lobbyStream.getVideoTracks().length);
  $('lobbyCamOff').classList.toggle('hidden', hasVideo);
  try { localStorage.setItem('waveroom.joinPrefs', JSON.stringify({ mic: state.joinWithMic, cam: state.joinWithCam })); } catch {}
}

function lobbyNotice(text) {
  $('lobbyNotice').textContent = text || '';
  $('lobbyNotice').classList.toggle('hidden', !text);
}

async function startLobbyPreview() {
  stopLobbyStream();
  lobbyNotice('');
  if (!navigator.mediaDevices?.getUserMedia) {
    state.joinWithMic = false;
    state.joinWithCam = false;
    renderLobbyToggles();
    lobbyNotice('Camera and mic need a secure link (https:// on port 3443, or the desktop app). You can still join to watch and listen.');
    return;
  }
  if (state.joinWithMic || state.joinWithCam) {
    const want = { audio: state.joinWithMic ? audioConstraints() : false, video: state.joinWithCam ? videoConstraints() : false };
    try {
      state.lobbyStream = await navigator.mediaDevices.getUserMedia(want);
    } catch (err) {
      // One device missing or blocked: keep whatever still works.
      try {
        if (want.audio && want.video) {
          state.lobbyStream = await navigator.mediaDevices.getUserMedia({ audio: want.audio }).catch(() => navigator.mediaDevices.getUserMedia({ video: want.video }));
        }
      } catch {}
      if (!state.lobbyStream) {
        state.joinWithMic = false;
        state.joinWithCam = false;
      }
      lobbyNotice(`Couldn't use ${want.video ? 'camera' : 'microphone'}: ${err.message}`);
    }
  }
  if (state.lobbyStream) {
    if (!state.lobbyStream.getAudioTracks().length) state.joinWithMic = false;
    if (!state.lobbyStream.getVideoTracks().length) state.joinWithCam = false;
    $('lobbyVideo').srcObject = state.lobbyStream;
    $('lobbyVideo').play().catch(() => {});
    const audio = state.lobbyStream.getAudioTracks()[0];
    if (audio) {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        lobbyMeterCtx = new AC();
        const analyser = lobbyMeterCtx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.75;
        lobbyMeterCtx.createMediaStreamSource(new MediaStream([audio])).connect(analyser);
        const buf = new Uint8Array(analyser.fftSize);
        const freq = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          analyser.getByteTimeDomainData(buf);
          analyser.getByteFrequencyData(freq);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
          const level = Math.min(1, Math.sqrt(sum / buf.length) * 4);
          $('lobbyMicLevel').style.transform = `scaleX(${level.toFixed(3)})`;
          drawLobbyWave(freq);
          lobbyMeterRaf = requestAnimationFrame(tick);
        };
        tick();
      } catch {}
    }
  }
  renderLobbyToggles();
  if (!state.lobbyStream || !state.lobbyStream.getAudioTracks().length) drawLobbyWave(null);
  populateDeviceSelects();
}

async function openLobby(mode, roomCode = '') {
  // A host picks the room code up front so the invite link can be shared before the room starts.
  const code = mode === 'host' ? makeRoomCodeClient() : roomCode;
  state.pendingJoin = { mode, roomCode: code };
  showView('lobbyView');
  const remote = state.connectMode === 'remote';
  $('lobbyTitle').textContent = mode === 'host' ? { movie: 'Start Movie Night', music: 'Start a Music Jam', call: 'Start a call' }[state.pendingMode] : (code ? `Join room ${code}` : 'Join a room');
  $('lobbySub').textContent = server.base ? `Hosted at ${new URL(server.base).host}. Check your mic and speaker before you go in.` : 'Check your mic and speaker first. Headphones stop echo.';
  $('lobbyJoinBtn').textContent = mode === 'host' ? 'Start room' : 'Join room';
  $('lobbyRoomCode').textContent = code || '----';
  $('lobbyModePill').className = `status-pill${remote ? ' remote' : ''}`;
  $('lobbyModePill').lastElementChild.textContent = remote ? 'Remote network' : 'Same Wi-Fi (LAN)';
  $('lobbyCopyInviteBtn').disabled = !code;
  fetchServerInfo(code || '');
  pollTunnel();
  await startLobbyPreview();
}

function makeRoomCodeClient() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rnd = new Uint32Array(4);
  crypto.getRandomValues(rnd);
  return Array.from(rnd, (n) => chars[n % chars.length]).join('');
}
$('lobbyCopyInviteBtn').onclick = () => copyInvite(state.pendingJoin && state.pendingJoin.roomCode);
try { if (!$('nameInput').value) $('nameInput').value = localStorage.getItem('waveroom.name') || ''; } catch {}
$('nameInput').addEventListener('input', () => {
  lobbyInitials();
  try { localStorage.setItem('waveroom.name', $('nameInput').value.trim()); } catch {}
});

// Short chime on the chosen speaker, so people can check output before joining.
$('lobbyTestSpeakerBtn').onclick = async () => {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const dest = ctx.createMediaStreamDestination();
    const now = ctx.currentTime;
    for (const [freq, at] of [[659, 0], [880, 0.2], [1319, 0.4]]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, now + at);
      g.gain.exponentialRampToValueAtTime(0.25, now + at + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.45);
      o.connect(g).connect(dest);
      o.start(now + at);
      o.stop(now + at + 0.5);
    }
    const el = new Audio();
    el.srcObject = dest.stream;
    if (canPickSpeaker && state.devices.audioOut) await el.setSinkId(state.devices.audioOut).catch(() => {});
    await el.play();
    setTimeout(() => { try { el.pause(); ctx.close(); } catch {} }, 1100);
  } catch {
    showToast('Could not play the test sound');
  }
};

$('lobbyMicBtn').onclick = () => { state.joinWithMic = !state.joinWithMic; startLobbyPreview(); };
$('lobbyCamBtn').onclick = () => { state.joinWithCam = !state.joinWithCam; startLobbyPreview(); };
$('lobbyBackBtn').onclick = () => {
  stopLobbyStream();
  state.pendingJoin = null;
  showView('landingView');
};
$('lobbyJoinBtn').onclick = () => {
  const join = state.pendingJoin;
  if (!join) return;
  // Hand the preview tracks straight to the call so the browser doesn't prompt again.
  const s = state.lobbyStream;
  state.lobbyStream = null;
  if (lobbyMeterRaf) cancelAnimationFrame(lobbyMeterRaf);
  if (lobbyMeterCtx) { try { lobbyMeterCtx.close(); } catch {} lobbyMeterCtx = null; }
  $('lobbyVideo').srcObject = null;
  if (s) {
    const keep = new MediaStream();
    for (const t of s.getTracks()) {
      if ((t.kind === 'audio' && state.joinWithMic) || (t.kind === 'video' && state.joinWithCam)) keep.addTrack(t);
      else t.stop();
    }
    state.localCallStream = keep.getTracks().length ? keep : null;
  }
  $('lobbyJoinBtn').disabled = true;
  setTimeout(() => { $('lobbyJoinBtn').disabled = false; }, 1500);
  connectAndEnter(join.mode, join.roomCode);
};

// Called once we're in the room: publish what the lobby turned on.
function applyJoinMedia() {
  const s = state.localCallStream;
  state.camOn = Boolean(s && s.getVideoTracks().length);
  state.micOn = Boolean(s && s.getAudioTracks().length);
  updateMediaButtons();
  wsSend({ type: 'media-presence', camOn: state.camOn, micOn: state.micOn });
  if (s) state.negotiateOnJoin = true;
  watchLevel(state.peerId, s);
  applySpeaker();
  renderMeetStrip();
}

function showWaitingView(title) {
  showView('waitingView');
  $('waitingText').textContent = `You'll join ${title || 'the room'} as soon as the host lets you in.`;
}
$('waitingCancelBtn').onclick = () => {
  state.intentionalLeave = true;
  clearSession();
  releaseMedia();
  try { state.ws?.close(); } catch {}
  location.reload();
};

// -------------------- Active speaker detection --------------------
function watchLevel(id, stream) {
  if (!id) return;
  const track = stream ? stream.getAudioTracks().find((t) => t.readyState === 'live') : null;
  const cur = state.levels.get(id);
  if (!track) { unwatchLevel(id); return; }
  if (cur && cur.trackId === track.id) return;
  unwatchLevel(id);
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!state.levelCtx) state.levelCtx = new AC();
    if (state.levelCtx.state === 'suspended') state.levelCtx.resume().catch(() => {});
    const source = state.levelCtx.createMediaStreamSource(new MediaStream([track]));
    const analyser = state.levelCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    state.levels.set(id, { trackId: track.id, source, analyser, buf: new Uint8Array(512), level: 0, speaking: false });
  } catch {}
}
function unwatchLevel(id) {
  const cur = state.levels.get(id);
  if (!cur) return;
  try { cur.source.disconnect(); } catch {}
  state.levels.delete(id);
}
setInterval(() => {
  if (!state.levels.size) return;
  let loudest = null;
  let loudestLevel = 0;
  for (const [id, entry] of state.levels) {
    const peer = state.peersSnapshot.find((p) => p.id === id);
    const micOn = id === state.peerId ? state.micOn : Boolean(peer && peer.micOn);
    entry.analyser.getByteTimeDomainData(entry.buf);
    let sum = 0;
    for (let i = 0; i < entry.buf.length; i++) { const v = (entry.buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / entry.buf.length);
    entry.level = entry.level * 0.6 + rms * 0.4;
    const speaking = micOn && entry.level > 0.025;
    if (speaking !== entry.speaking) {
      entry.speaking = speaking;
      const t = state.tiles.get(id);
      if (t) t.el.classList.toggle('speaking', speaking);
    }
    if (speaking && entry.level > loudestLevel) { loudest = id; loudestLevel = entry.level; }
  }
  updateVoiceDuck(Boolean(loudest));
  if (loudest && loudest !== state.activeSpeakerId) {
    state.activeSpeakerId = loudest;
    if (state.layout === 'spotlight' && !state.spotlightId && !state.pinnedId) renderMeetStrip();
  }
}, 200);

// -------------------- Call tiles + layouts (Auto-Grid, Spotlight/Presentation, speaker ring) --------------------
function ensureRemoteAudio(peerId, stream) {
  const box = $('callAudio');
  let el = box.querySelector(`audio[data-peer-id="${peerId}"]`);
  if (!stream || !stream.getAudioTracks().length) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('audio');
    el.dataset.peerId = peerId;
    el.autoplay = true;
    box.appendChild(el);
    if (canPickSpeaker && state.devices.audioOut) el.setSinkId(state.devices.audioOut).catch(() => {});
  }
  if (el.srcObject !== stream) {
    el.srcObject = stream;
    el.play().catch(() => {});
  }
  applyPersonVolume(peerId);
}

function tileFor(peerId) {
  let t = state.tiles.get(peerId);
  if (t) return t;
  const el = document.createElement('div');
  el.className = 'meet-tile';
  el.dataset.peerId = peerId;
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true; // call audio plays through #callAudio so tiles can move freely
  const av = document.createElement('div');
  av.className = 'meet-avatar';
  const label = document.createElement('div');
  label.className = 'meet-label';
  el.append(video, av, label);
  el.title = 'Double-click to pin';
  el.ondblclick = () => {
    state.pinnedId = state.pinnedId === peerId ? null : peerId;
    renderMeetStrip();
  };
  t = { el, video, av, label };
  state.tiles.set(peerId, t);
  return t;
}

function updateTile(p) {
  const t = tileFor(p.id);
  const mine = p.id === state.peerId;
  const stream = mine ? state.localCallStream : state.remoteCallStreams.get(p.id);
  const hasVideo = Boolean(p.camOn && stream && stream.getVideoTracks().some((tr) => tr.readyState === 'live'));
  if (hasVideo && t.video.srcObject !== stream) t.video.srcObject = stream;
  // A tile that left the page and came back is paused, which would show an empty box.
  if (hasVideo && t.video.paused) t.video.play().catch(() => {});
  t.video.classList.toggle('hidden', !hasVideo);
  t.video.classList.toggle('mirror', mine);
  t.av.classList.toggle('hidden', hasVideo);
  t.av.textContent = (p.name || '?').slice(0, 1).toUpperCase();
  const bits = [`${p.name}${mine ? ' (You)' : ''}`];
  if (p.isHost) bits.push('· Host'); else if (p.isCoHost) bits.push('· Co-host');
  t.label.textContent = '';
  const name = document.createElement('span');
  name.textContent = bits.join(' ');
  const icons = document.createElement('span');
  icons.textContent = `${p.handRaised ? '✋ ' : ''}${p.micOn ? '' : '🔇'}`;
  t.label.append(name, icons);
  t.el.classList.toggle('hand', Boolean(p.handRaised));
  t.el.classList.toggle('spotlit', state.spotlightId === p.id);
  t.el.classList.toggle('pinned', state.pinnedId === p.id);
  if (!mine) ensureRemoteAudio(p.id, stream);
  watchLevel(p.id, mine ? (state.micOn ? stream : null) : stream);
  return t;
}

function renderMeetStrip() {
  const peers = state.peersSnapshot.length ? state.peersSnapshot
    : (state.peerId ? [{ id: state.peerId, name: state.displayName || 'You', camOn: state.camOn, micOn: state.micOn }] : []);
  const ids = new Set(peers.map((p) => p.id));
  for (const [id, t] of state.tiles) {
    if (!ids.has(id)) { t.el.remove(); state.tiles.delete(id); unwatchLevel(id); ensureRemoteAudio(id, null); applyPersonVolume(id); }
  }
  if (state.pinnedId && !ids.has(state.pinnedId)) state.pinnedId = null;

  const callActive = peers.some((p) => p.camOn || p.micOn);
  const stageBusy = state.streamMode && state.streamMode !== 'idle';
  let focusId = state.spotlightId && ids.has(state.spotlightId) ? state.spotlightId : null;
  if (!focusId && state.pinnedId) focusId = state.pinnedId;
  if (!focusId && state.layout === 'spotlight' && callActive) {
    focusId = (state.activeSpeakerId && ids.has(state.activeSpeakerId) ? state.activeSpeakerId : null) ||
      (peers.find((p) => p.camOn) || peers.find((p) => p.micOn) || {}).id || null;
  }
  let mode = 'strip';
  if (focusId) mode = 'focus';
  else if (callActive && (state.layout === 'grid' || (state.layout === 'auto' && !stageBusy))) mode = 'grid';

  const grid = $('callGrid');
  const strip = $('meetStrip');
  const gridMembers = mode === 'grid' ? peers : (mode === 'focus' ? peers.filter((p) => p.id === focusId) : []);
  const stripMembers = mode === 'grid' ? [] : peers.filter((p) => p.id !== focusId && (p.camOn || p.micOn || p.handRaised));

  grid.classList.toggle('hidden', gridMembers.length === 0);
  grid.classList.toggle('focus', mode === 'focus');
  grid.style.setProperty('--cols', String(Math.max(1, Math.ceil(Math.sqrt(gridMembers.length)))));
  for (const p of gridMembers) grid.appendChild(updateTile(p).el);
  for (const p of stripMembers) strip.appendChild(updateTile(p).el);
  // Peers in neither container still need their audio and level meter.
  for (const p of peers) if (!gridMembers.includes(p) && !stripMembers.includes(p)) { const t = updateTile(p); t.el.remove(); }
  strip.classList.toggle('hidden', stripMembers.length === 0);
}

if (state.layout === 'spotlight') state.layout = 'auto';
$('layoutSelect').value = state.layout;
function syncLayoutSeg() {
  document.querySelectorAll('[data-layout]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.layout === state.layout)));
}
$('layoutSelect').onchange = (e) => {
  state.layout = e.target.value;
  state.pinnedId = null;
  try { localStorage.setItem('waveroom.layout', state.layout); } catch {}
  syncLayoutSeg();
  renderMeetStrip();
};
document.querySelectorAll('[data-layout]').forEach((b) => {
  b.onclick = () => { $('layoutSelect').value = b.dataset.layout; $('layoutSelect').onchange({ target: $('layoutSelect') }); };
});
syncLayoutSeg();

// -------------------- People, waiting room, hands, host controls --------------------
function canModerateClient(p) {
  if (!p || p.id === state.peerId) return false;
  if (state.isHost) return true;
  return state.isCoHost && !p.isHost && !p.isCoHost;
}

function playKnockChime() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = state.chimeCtx || (state.chimeCtx = new AC());
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    for (const [freq, at] of [[880, 0], [660, 0.18]]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, now + at);
      g.gain.exponentialRampToValueAtTime(0.2, now + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.4);
      o.connect(g).connect(ctx.destination);
      o.start(now + at);
      o.stop(now + at + 0.45);
    }
  } catch {}
}

function btn(label, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn ${cls}`;
  b.textContent = label;
  b.onclick = onClick;
  return b;
}

function renderHostControls() {
  const mod = isMod();
  $('hostControlsBtn').classList.toggle('hidden', !mod);
  if (!mod) $('hostControlsPopover').classList.add('hidden');
  $('hostRoleTag').textContent = state.isHost ? 'Host' : 'Co-host';
  const map = {
    locked: state.room.locked,
    waitingRoom: state.room.waitingRoom,
    allowUnmute: state.room.allowUnmute,
    allowScreenShare: state.room.allowGuestShare,
    allowChat: state.room.allowChat,
    allowMusicJam: state.room.allowGuestQueue,
    allowRecording: state.room.allowRecording,
    allowClipping: state.room.allowClipping
  };
  document.querySelectorAll('[data-room-setting]').forEach((input) => { input.checked = Boolean(map[input.dataset.roomSetting]); });
  const n = state.waiting.length;
  $('waitingBadge').textContent = String(n);
  $('waitingBadge').classList.toggle('hidden', !mod || n === 0);
  $('admitAllBtnPop').disabled = n === 0;
  $('clearSpotlightBtn').disabled = !state.spotlightId;
  $('lowerAllHandsBtn').disabled = !state.peersSnapshot.some((p) => p.handRaised);
}
document.querySelectorAll('[data-room-setting]').forEach((input) => {
  input.onchange = () => wsSend({ type: 'room-setting', key: input.dataset.roomSetting, value: input.checked });
});
$('hostControlsBtn').onclick = () => togglePopover('hostControlsPopover');
$('muteAllBtn').onclick = () => wsSend({ type: 'mute-all' });
$('lowerAllHandsBtn').onclick = () => wsSend({ type: 'lower-all-hands' });
$('lowerAllBtn').onclick = () => wsSend({ type: 'lower-all-hands' });
$('admitAllBtnPop').onclick = () => wsSend({ type: 'admit-all' });
$('admitAllBtn').onclick = () => wsSend({ type: 'admit-all' });
$('clearSpotlightBtn').onclick = () => wsSend({ type: 'spotlight', targetId: null });

function renderPeople() {
  const mod = isMod();
  // Waiting room
  const wl = $('waitingList');
  wl.innerHTML = '';
  $('waitingSection').classList.toggle('hidden', !mod || state.waiting.length === 0);
  $('waitingCount').textContent = String(state.waiting.length);
  for (const w of state.waiting) {
    const row = document.createElement('div');
    row.className = 'peer-row';
    const name = document.createElement('div');
    name.className = 'peer-name';
    name.textContent = w.name;
    const acts = document.createElement('div');
    acts.className = 'queue-btns';
    acts.append(
      btn('Admit', 'btn-brand btn-xs', () => wsSend({ type: 'admit', peerId: w.id })),
      btn('Deny', 'btn-ghost btn-xs', () => wsSend({ type: 'deny', peerId: w.id }))
    );
    row.append(name, acts);
    wl.appendChild(row);
  }

  // Raise-hand queue (first raised first)
  const hands = state.peersSnapshot.filter((p) => p.handRaised).sort((a, b) => (a.handRaisedAt || 0) - (b.handRaisedAt || 0));
  const hq = $('handQueue');
  hq.innerHTML = '';
  $('handSection').classList.toggle('hidden', hands.length === 0);
  $('lowerAllBtn').classList.toggle('hidden', !mod);
  hands.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'peer-row';
    const name = document.createElement('div');
    name.className = 'peer-name';
    name.textContent = `${i + 1}. ✋ ${p.name}${p.id === state.peerId ? ' (You)' : ''}`;
    row.appendChild(name);
    if (p.id === state.peerId) row.appendChild(btn('Lower', 'btn-ghost btn-xs', toggleHand));
    else if (canModerateClient(p)) row.appendChild(btn('Lower hand', 'btn-ghost btn-xs', () => wsSend({ type: 'mod-action', action: 'lower-hand', targetId: p.id })));
    hq.appendChild(row);
  });

  // Room flags
  const flags = [];
  if (state.room.locked) flags.push('Locked');
  if (state.room.waitingRoom) flags.push('Waiting room');
  if (!state.room.allowChat) flags.push('Chat off');
  if (!state.room.allowUnmute) flags.push('Muted by host');
  if (!state.room.allowRecording) flags.push('No recording');
  $('roomFlags').textContent = flags.join(' · ');

  // Everyone in the room: host, co-hosts, then guests
  const rank = (p) => (p.isHost ? 0 : p.isCoHost ? 1 : 2);
  const sorted = [...state.peersSnapshot].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const list = $('peerList');
  if (list.contains(document.activeElement) && document.activeElement.type === 'range') return; // don't pull the slider from under the pointer
  list.innerHTML = '';
  for (const p of sorted) {
    const row = document.createElement('div');
    row.className = 'peer-row';
    const left = document.createElement('div');
    left.style.minWidth = '0';
    const nameEl = document.createElement('div');
    nameEl.className = 'peer-name';
    nameEl.textContent = `${p.name}${p.id === state.peerId ? ' (You)' : ''}`;
    const metaEl = document.createElement('div');
    metaEl.className = 'peer-meta';
    const bits = [p.micOn ? 'mic on' : 'muted', p.camOn ? 'cam on' : 'cam off', `${p.pingMs} ms`];
    if (p.isPresenter && state.streamMode !== 'idle') bits.push('presenting');
    if (state.spotlightId === p.id) bits.push('spotlight');
    if (p.recording) bits.push('recording');
    if (p.clipReady) bits.push('clips on');
    if (p.pocketMode) bits.push('audio only');
    if (p.lipSyncMs) bits.push(`+${p.lipSyncMs}ms`);
    metaEl.textContent = bits.join(' · ');
    left.append(nameEl, metaEl);
    row.appendChild(left);

    const right = document.createElement('div');
    right.className = 'queue-btns';
    const tag = document.createElement('span');
    tag.className = 'role-tag';
    tag.textContent = p.isHost ? 'Host' : p.isCoHost ? 'Co-host' : (p.isDj || state.room.allowAllDj ? 'Control' : 'Guest');
    right.appendChild(tag);
    if (canModerateClient(p)) {
      const more = btn('⋯', 'btn-ghost btn-xs peer-more-btn', (e) => openPeerMenu(p, e.currentTarget));
      more.title = `Manage ${p.name}`;
      right.appendChild(more);
    }
    row.appendChild(right);
    if (p.id !== state.peerId) row.appendChild(volumeSlider(p));
    list.appendChild(row);
  }
}
function volumeSlider(p) {
  const wrap = document.createElement('label');
  wrap.className = 'person-volume';
  const input = document.createElement('input');
  Object.assign(input, { type: 'range', min: 0, max: 200, step: 5, value: Math.round(personVolume(p.id) * 100) });
  input.setAttribute('aria-label', `Volume for ${p.name}`);
  const out = document.createElement('output');
  out.textContent = `${input.value}%`;
  input.oninput = () => { out.textContent = `${input.value}%`; setPersonVolume(p.id, p.name, input.value / 100); };
  wrap.append(input, out);
  return wrap;
}

function openPeerMenu(p, anchor) {
  const menu = $('peerMenu');
  if (!menu.classList.contains('hidden') && menu.dataset.peerId === p.id) { menu.classList.add('hidden'); return; }
  closePopovers();
  menu.dataset.peerId = p.id;
  menu.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'section-head';
  title.textContent = p.name;
  menu.appendChild(title);
  const act = (label, payload, danger = false) => {
    const b = btn(label, `menu-item ${danger ? 'danger' : ''}`, () => { wsSend(payload); menu.classList.add('hidden'); });
    menu.appendChild(b);
    return b;
  };
  if (p.micOn) act('Mute', { type: 'mod-action', action: 'mute', targetId: p.id });
  if (p.camOn) act('Turn off camera', { type: 'mod-action', action: 'cam-off', targetId: p.id });
  if (p.isPresenter && ['screen', 'file', 'audio', 'pcm'].includes(state.streamMode)) act('Stop screen share', { type: 'mod-action', action: 'stop-share', targetId: p.id });
  if (p.handRaised) act('Lower hand', { type: 'mod-action', action: 'lower-hand', targetId: p.id });
  if (state.spotlightId === p.id) act('Remove spotlight', { type: 'spotlight', targetId: null });
  else act('Spotlight for everyone', { type: 'spotlight', targetId: p.id });
  if (state.isHost) act(p.isCoHost ? 'Remove co-host' : 'Make co-host', { type: 'mod-action', action: 'cohost', targetId: p.id, enabled: !p.isCoHost });
  act(p.isDj ? 'Revoke playback control' : 'Allow playback control', { type: 'toggle-dj', targetId: p.id, enabled: !p.isDj });
  const remove = btn('Remove from room', 'menu-item danger', () => {
    if (remove.dataset.armed) {
      wsSend({ type: 'mod-action', action: 'remove', targetId: p.id });
      menu.classList.add('hidden');
    } else {
      remove.dataset.armed = '1';
      remove.textContent = `Click again to remove ${p.name}`;
    }
  });
  menu.appendChild(remove);
  placeFixed(menu, anchor);
}

// -------------------- Chat: persisted session chat, code, links, replies, reactions --------------------
const CHAT_REACTIONS = [['+1', '👍'], ['bug', '🐛'], ['ship', '🚢'], ['fire', '🔥']];
let unreadChat = 0;
const pad2 = (n) => String(n).padStart(2, '0');
const stamp = (ts) => { const d = new Date(ts); return `@${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

function linkify(text, parent) {
  const rx = /\bhttps?:\/\/[^\s<>"'`]+/gi;
  let last = 0;
  for (const m of text.matchAll(rx)) {
    const url = m[0].replace(/[),.;:!?]+$/, '');
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = url;
    parent.appendChild(a);
    last = m.index + url.length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

// ```blocks```, `inline code` and bare links; everything is built as DOM nodes, never innerHTML.
function formatMessage(text, parent) {
  const blocks = text.split('```');
  blocks.forEach((part, i) => {
    if (i % 2 === 1 && i < blocks.length - 1) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = part.replace(/^[\w+-]*\n/, '').replace(/\n$/, '');
      pre.appendChild(code);
      parent.appendChild(pre);
      return;
    }
    const text2 = i % 2 === 1 ? '```' + part : part;
    text2.split(/`([^`\n]+)`/).forEach((seg, k) => {
      if (k % 2 === 1) {
        const code = document.createElement('code');
        code.textContent = seg;
        parent.appendChild(code);
      } else if (seg) {
        linkify(seg, parent);
      }
    });
  });
}

function setReply(m) {
  state.replyTo = m ? m.id : null;
  $('replyBar').classList.toggle('hidden', !m);
  if (m) {
    $('replyBarText').textContent = `Replying to ${m.fromName}: ${m.text.slice(0, 60)}`;
    $('chatInput').focus();
  }
}
$('replyCancelBtn').onclick = () => setReply(null);

function renderChatItem(m) {
  const div = document.createElement('div');
  div.className = 'chat-item';
  div.dataset.msgId = m.id;
  if (m.fromId === state.peerId) div.classList.add('mine');
  if (m.replyTo) {
    const parent = state.chat.find((x) => x.id === m.replyTo);
    const q = document.createElement('div');
    q.className = 'chat-quote';
    q.textContent = parent ? `↪ ${parent.fromName}: ${parent.text.slice(0, 80)}` : '↪ earlier message';
    q.onclick = () => document.querySelector(`[data-msg-id="${m.replyTo}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    div.appendChild(q);
  }
  const head = document.createElement('div');
  head.className = 'chat-head';
  const who = document.createElement('strong');
  who.textContent = m.fromName;
  head.appendChild(who);
  if (m.isHost || m.isCoHost) {
    const tag = document.createElement('span');
    tag.className = 'role-tag';
    tag.textContent = m.isHost ? 'Host' : 'Co-host';
    head.appendChild(tag);
  }
  const ts = document.createElement('span');
  ts.className = 'chat-ts';
  ts.textContent = stamp(m.ts);
  ts.title = new Date(m.ts).toLocaleString();
  head.appendChild(ts);
  div.appendChild(head);

  const body = document.createElement('div');
  body.className = 'chat-body';
  formatMessage(m.text, body);
  div.appendChild(body);

  const foot = document.createElement('div');
  foot.className = 'chat-foot';
  for (const [key, emoji] of CHAT_REACTIONS) {
    const who2 = (m.reactions && m.reactions[key]) || [];
    if (!who2.length) continue;
    const chip = btn(`${emoji} ${who2.length}`, `react-chip ${who2.includes(state.displayName) ? 'mine' : ''}`, () => wsSend({ type: 'chat-react', messageId: m.id, reaction: key }));
    chip.title = who2.join(', ');
    foot.appendChild(chip);
  }
  const actions = document.createElement('span');
  actions.className = 'chat-actions';
  for (const [key, emoji] of CHAT_REACTIONS) {
    const b = btn(emoji, 'react-add', () => wsSend({ type: 'chat-react', messageId: m.id, reaction: key }));
    b.title = key;
    actions.appendChild(b);
  }
  actions.appendChild(btn('Reply', 'react-add', () => setReply(m)));
  foot.appendChild(actions);
  div.appendChild(foot);
  return div;
}

function renderChat() {
  const box = $('chatMessages');
  box.innerHTML = '';
  for (const m of state.chat) box.appendChild(renderChatItem(m));
  box.scrollTop = box.scrollHeight;
}

function addChatMessage(m) {
  if (!m) return;
  state.chat.push(m);
  if (state.chat.length > 300) state.chat.shift();
  const box = $('chatMessages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.appendChild(renderChatItem(m));
  while (box.children.length > 300) box.firstChild.remove();
  if (nearBottom || m.fromId === state.peerId) box.scrollTop = box.scrollHeight;
  if (!(activeRailTab === 'chat' && drawerOpen()) && m.fromId !== state.peerId) {
    unreadChat += 1;
    $('chatUnread').textContent = String(unreadChat);
    $('chatUnread').classList.remove('hidden');
  }
}

function updateChatMessage(m) {
  const i = state.chat.findIndex((x) => x.id === m.id);
  if (i !== -1) state.chat[i] = m;
  const el = document.querySelector(`[data-msg-id="${m.id}"]`);
  if (el) el.replaceWith(renderChatItem(m));
}

function applyRoomExtras(msg) {
  state.chat = msg.chat || [];
  state.polls = msg.polls || [];
  state.decisions = msg.decisions || [];
  renderChat();
  renderPolls();
  renderDecisions();
  setNotesValue(msg.notes || '', msg.notesBy || '');
}

function renderChatPermissions() {
  const blocked = !state.room.allowChat && !isMod();
  $('chatInput').disabled = blocked;
  $('chatInput').placeholder = blocked ? 'The host has turned off chat' : 'Message the room';
  $('pollOpenBtn').disabled = blocked;
  $('notesArea').readOnly = blocked;
  $('decisionInput').disabled = blocked;
}

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  wsSend({ type: 'chat', text, replyTo: state.replyTo });
  input.value = '';
  input.style.height = '';
  setReply(null);
};
$('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('chatForm').requestSubmit();
  }
});
$('chatInput').addEventListener('input', (e) => {
  e.target.style.height = '';
  e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`;
});

// -------------------- Live quick polls --------------------
function renderPolls() {
  const box = $('pollList');
  box.innerHTML = '';
  const polls = [...state.polls].reverse().slice(0, 5);
  for (const poll of polls) {
    const card = document.createElement('div');
    card.className = `poll-card ${poll.closed ? 'closed' : ''}`;
    const q = document.createElement('div');
    q.className = 'poll-q';
    q.textContent = poll.question;
    const meta = document.createElement('div');
    meta.className = 'poll-meta';
    const total = poll.options.reduce((n, o) => n + o.votes.length, 0);
    meta.textContent = `${poll.closed ? 'Closed' : 'Live'} poll by ${poll.by} · ${total} vote${total === 1 ? '' : 's'}`;
    card.append(q, meta);
    poll.options.forEach((o, idx) => {
      const pct = total ? Math.round((o.votes.length / total) * 100) : 0;
      const mine = o.votes.includes(state.displayName);
      const opt = btn('', `poll-opt ${mine ? 'mine' : ''}`, () => wsSend({ type: 'poll-vote', pollId: poll.id, option: idx }));
      opt.disabled = poll.closed;
      opt.title = o.votes.join(', ');
      const bar = document.createElement('span');
      bar.className = 'poll-bar';
      bar.style.width = `${pct}%`;
      const label = document.createElement('span');
      label.className = 'poll-label';
      label.textContent = `${mine ? '✓ ' : ''}${o.text}`;
      const count = document.createElement('span');
      count.className = 'poll-count';
      count.textContent = `${o.votes.length} · ${pct}%`;
      opt.append(bar, label, count);
      card.appendChild(opt);
    });
    if (!poll.closed && (isMod() || poll.by === state.displayName)) {
      card.appendChild(btn('End poll', 'btn-ghost btn-xs', () => wsSend({ type: 'poll-close', pollId: poll.id })));
    }
    box.appendChild(card);
  }
}

$('pollOpenBtn').onclick = () => {
  $('pollForm').classList.toggle('hidden');
  if (!$('pollForm').classList.contains('hidden')) $('pollQuestion').focus();
};
$('pollCancelBtn').onclick = () => $('pollForm').classList.add('hidden');
$('pollAddOptBtn').onclick = () => {
  const box = $('pollOptions');
  if (box.children.length >= 6) return;
  const input = document.createElement('input');
  input.className = 'input input-sm';
  input.type = 'text';
  input.maxLength = 60;
  input.placeholder = `Option ${box.children.length + 1}`;
  box.appendChild(input);
  input.focus();
};
$('pollForm').onsubmit = (e) => {
  e.preventDefault();
  const question = $('pollQuestion').value.trim();
  const options = [...$('pollOptions').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
  if (!question || options.length < 2) return showToast('Add a question and at least two options');
  wsSend({ type: 'poll-create', question, options });
  $('pollQuestion').value = '';
  $('pollOptions').querySelectorAll('input').forEach((i, k) => { if (k > 1) i.remove(); else i.value = ''; });
  $('pollForm').classList.add('hidden');
};

// -------------------- Shared call notes & decisions --------------------
let notesTimer = null;
function setNotesValue(text, by) {
  state.notes = text;
  $('notesArea').value = text;
  $('notesMeta').textContent = by ? `Last edit: ${by}` : '';
  state.pendingRemoteNotes = null;
  $('notesRemoteBar').classList.add('hidden');
}
function applyRemoteNotes(text, by) {
  if (document.activeElement === $('notesArea') && $('notesArea').value !== text) {
    state.pendingRemoteNotes = { text, by };
    $('notesRemoteText').textContent = `${by} updated the notes`;
    $('notesRemoteBar').classList.remove('hidden');
    return;
  }
  setNotesValue(text, by);
}
$('notesLoadBtn').onclick = () => { if (state.pendingRemoteNotes) setNotesValue(state.pendingRemoteNotes.text, state.pendingRemoteNotes.by); };
$('notesArea').addEventListener('input', () => {
  clearTimeout(notesTimer);
  $('notesMeta').textContent = 'Editing…';
  notesTimer = setTimeout(() => {
    state.notes = $('notesArea').value;
    wsSend({ type: 'notes-update', text: state.notes });
    $('notesMeta').textContent = 'Synced';
  }, 400);
});

function renderDecisions() {
  const list = $('decisionList');
  list.innerHTML = '';
  for (const d of state.decisions) {
    const row = document.createElement('div');
    row.className = 'decision-row';
    const text = document.createElement('div');
    text.className = 'decision-text';
    text.textContent = d.text;
    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    meta.textContent = `${d.by} ${stamp(d.ts)}`;
    const left = document.createElement('div');
    left.style.minWidth = '0';
    left.append(text, meta);
    row.appendChild(left);
    if (isMod() || d.by === state.displayName) row.appendChild(btn('×', 'btn-ghost btn-xs', () => wsSend({ type: 'decision-remove', id: d.id })));
    list.appendChild(row);
  }
}
$('decisionForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('decisionInput').value.trim();
  if (!text) return;
  wsSend({ type: 'decision-add', text });
  $('decisionInput').value = '';
};
$('exportNotesBtn').onclick = () => {
  const now = new Date();
  const lines = [`# WaveRoom notes: room ${state.roomCode || ''}`, '', `_Exported ${now.toLocaleString()}_`, '', '## Notes', '', $('notesArea').value || '_No notes_', '', '## Decisions', ''];
  if (!state.decisions.length) lines.push('_No decisions recorded_');
  for (const d of state.decisions) lines.push(`- ${d.text} (${d.by}, ${stamp(d.ts)})`);
  saveBlob(`WaveRoom-notes-${state.roomCode || 'room'}-${fileStamp(now)}.md`, new Blob([lines.join('\n') + '\n'], { type: 'text/markdown' }));
};

// -------------------- Local recording & clips --------------------
const fileStamp = (d = new Date()) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;

async function saveBlob(name, blob) {
  const T = window.__TAURI__;
  if (T && T.fs && T.path && typeof T.fs.writeFile === 'function') {
    try {
      const dir = await T.path.join(await T.path.downloadDir(), 'WaveRoom');
      await T.fs.mkdir(dir, { recursive: true });
      const full = await T.path.join(dir, name);
      await T.fs.writeFile(full, new Uint8Array(await blob.arrayBuffer()));
      showToast(`Saved to ${full}`);
      return;
    } catch (err) {
      console.warn('[WaveRoom] desktop save failed, using a browser download', err);
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

function drawCover(ctx, video, x, y, w, h) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return false;
  const scale = Math.max(w / vw, h / vh);
  const sw = w / scale;
  const sh = h / scale;
  ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
  return true;
}
function drawContain(ctx, video, w, h) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;
  const scale = Math.min(w / vw, h / vh);
  ctx.drawImage(video, (w - vw * scale) / 2, (h - vh * scale) / 2, vw * scale, vh * scale);
}

// Composites what is on screen (stage media, or the call grid / spotlight tiles) into one canvas frame.
function drawRecordingFrame(ctx, w, h) {
  ctx.fillStyle = '#050507';
  ctx.fillRect(0, 0, w, h);
  const grid = $('callGrid');
  const stage = ['remoteVideo', 'hostPreviewVideo', 'cloudMediaPlayer'].map($).find((el) => !el.classList.contains('hidden') && el.videoWidth);
  let tiles = [];
  if (!grid.classList.contains('hidden')) tiles = [...grid.querySelectorAll('.meet-tile')];
  else if (!stage) tiles = [...$('meetStrip').querySelectorAll('.meet-tile')];
  if (stage && !tiles.length) {
    drawContain(ctx, stage, w, h);
  } else if (tiles.length) {
    const cols = Math.ceil(Math.sqrt(tiles.length));
    const rows = Math.ceil(tiles.length / cols);
    const gap = 8;
    const cw = (w - gap * (cols + 1)) / cols;
    const ch = (h - gap * (rows + 1)) / rows;
    tiles.forEach((el, i) => {
      const x = gap + (i % cols) * (cw + gap);
      const y = gap + Math.floor(i / cols) * (ch + gap);
      const t = state.tiles.get(el.dataset.peerId);
      ctx.fillStyle = '#101217';
      ctx.fillRect(x, y, cw, ch);
      const drewVideo = t && !t.video.classList.contains('hidden') && drawCover(ctx, t.video, x, y, cw, ch);
      if (!drewVideo) {
        ctx.fillStyle = '#1f232d';
        ctx.beginPath();
        ctx.arc(x + cw / 2, y + ch / 2, Math.min(cw, ch) * 0.16, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f4f4f5';
        ctx.font = `600 ${Math.round(Math.min(cw, ch) * 0.14)}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(t ? t.av.textContent : '?', x + cw / 2, y + ch / 2);
      }
      if (el.classList.contains('speaking')) {
        ctx.strokeStyle = '#F2A93B';
        ctx.lineWidth = 4;
        ctx.strokeRect(x + 2, y + 2, cw - 4, ch - 4);
      }
      ctx.fillStyle = '#ffffff';
      ctx.font = '500 18px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(t ? t.label.textContent : '', x + 10, y + ch - 8);
    });
  } else {
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '600 28px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`WaveRoom · Room ${state.roomCode || ''}`, w / 2, h / 2);
  }
}

// -------------------- Share Room pill (LAN + tunnel URL) --------------------
let serverPublicBase = '';
function publicBase() {
  const own = (localStorage.getItem('waveroom.publicUrl') || '').trim();
  return (own || serverPublicBase).replace(/\/+$/, '');
}
function publicRoomUrl() {
  const base = publicBase();
  return base ? `${base}/?room=${encodeURIComponent(state.roomCode || '')}` : '';
}
function applyShareInfo(info) {
  serverPublicBase = (info.publicUrl || '').replace(/\/?\?room=.*$/, '');
  if (document.activeElement !== $('publicUrlInput')) $('publicUrlInput').value = publicBase();
  net.primaryIp = info.primaryIp || '';
  applyTunnelInfo(info.tunnel);
  $('copyPublicLinkBtn').disabled = !publicBase();
}
$('publicUrlInput').addEventListener('change', (e) => {
  const v = e.target.value.trim();
  if (v && !/^https?:\/\//i.test(v)) { showToast('Use a full https:// address'); return; }
  try { if (v) localStorage.setItem('waveroom.publicUrl', v); else localStorage.removeItem('waveroom.publicUrl'); } catch {}
  renderHealth();
  $('copyPublicLinkBtn').disabled = !publicBase();
});
$('sharePillBtn').onclick = () => togglePopover('sharePopover');
$('healthPillBtn').onclick = () => togglePopover('healthPopover');
$('shareMenuBtn').onclick = () => togglePopover('shareMenu');
$('reactMenuBtn').onclick = () => togglePopover('reactMenu');
$('appsMenuBtn').onclick = () => $('hostAppStrip').classList.toggle('hidden');
$('moreMenuBtn').onclick = () => togglePopover('moreMenu');
$('clipMenuBtn').onclick = () => togglePopover('clipMenu');
$('mixBtn').onclick = () => togglePopover('mixPopover');
$('moreMenu').addEventListener('click', (e) => { if (e.target.closest('.menu-item:not(#appsMenuBtn):not(#pttBtn)')) closePopovers(); });

// -------------------- Desktop app (Tauri): updates + native links --------------------
const winApi = (() => { try { return window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow(); } catch { return null; } })();
const RELEASES_URL = 'https://github.com/MehulK-techie/Waveroom/releases';
const TAURI = window.__TAURI__;
let pendingUpdate = null;

function setUpdateStatus(text) { $('updateStatus').textContent = text || ''; }
async function openExternal(url) {
  if (desktop) return desktop.invoke('app:openExternal', url);
  try {
    if (TAURI && TAURI.opener) return await TAURI.opener.openUrl(url);
  } catch {}
  window.open(url, '_blank', 'noopener');
}

async function checkForUpdates(manual) {
  if (!TAURI || !TAURI.updater) {
    if (manual) openExternal(`${RELEASES_URL}/latest`);
    return;
  }
  setUpdateStatus('Checking…');
  try {
    const update = await TAURI.updater.check({ timeout: 15000 });
    if (!update) {
      setUpdateStatus(manual ? "You're up to date" : '');
      return;
    }
    const version = String(update.version || '').replace(/^v/, '');
    // The release workflow marks latest.json "signed": false when no signing key was configured.
    const signed = !(update.rawJson && update.rawJson.signed === false);
    pendingUpdate = { update, version, signed };
    $('updateBtn').textContent = signed ? `Update available (v${version}) — Restart to apply` : `Update available (v${version}) — Download`;
    $('updateBtn').classList.add('has-update');
    setUpdateStatus('');
  } catch (err) {
    console.warn('[WaveRoom] update check failed', err);
    setUpdateStatus(manual ? "Couldn't check here — opening GitHub Releases" : '');
    if (manual) openExternal(`${RELEASES_URL}/latest`);
  }
}

async function applyUpdate() {
  const u = pendingUpdate;
  if (!u) return checkForUpdates(true);
  if (!u.signed) return openExternal(`${RELEASES_URL}/tag/v${u.version}`);
  $('updateBtn').disabled = true;
  try {
    let total = 0;
    let done = 0;
    setUpdateStatus('Downloading…');
    await u.update.downloadAndInstall((ev) => {
      if (ev.event === 'Started') total = ev.data.contentLength || 0;
      else if (ev.event === 'Progress') {
        done += ev.data.chunkLength;
        if (total) setUpdateStatus(`Downloading ${Math.round((done / total) * 100)}%`);
      } else if (ev.event === 'Finished') setUpdateStatus('Installing…');
    });
    leaveRoom();
    await TAURI.process.relaunch();
  } catch (err) {
    console.warn('[WaveRoom] update install failed', err);
    $('updateBtn').disabled = false;
    setUpdateStatus('Update failed — opening the download page');
    openExternal(`${RELEASES_URL}/tag/v${u.version}`);
  }
}

if (TAURI) {
  document.body.classList.add('is-desktop');
  $('appFooter').classList.remove('hidden');
  $('titlebar').classList.remove('hidden');
  if (/Mac/i.test(navigator.platform)) document.body.classList.add('os-mac');
  if (winApi) {
    const syncMax = () => winApi.isMaximized().then((m) => document.body.classList.toggle('is-maximized', m)).catch(() => {});
    $('wcMinBtn').onclick = () => winApi.minimize();
    $('wcMaxBtn').onclick = () => winApi.toggleMaximize().then(syncMax);
    $('wcCloseBtn').onclick = () => winApi.close();
    winApi.onResized && winApi.onResized(syncMax);
    syncMax();
  }
  [$('installAppBtnLanding'), $('installAppBtnTop')].forEach((b) => b && b.remove());
  if (TAURI.app && TAURI.app.getVersion) TAURI.app.getVersion().then((v) => { $('appVersionText').textContent = `WaveRoom v${v}`; }).catch(() => {});
  $('updateBtn').onclick = () => (pendingUpdate ? applyUpdate() : checkForUpdates(true));
  // Links in chat open in the system browser instead of replacing the app window.
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[target="_blank"]');
    if (a && /^https?:/i.test(a.href)) {
      e.preventDefault();
      openExternal(a.href);
    }
  });
  const native = ['app', 'updater', 'process', 'opener', 'fs', 'path'].filter((k) => TAURI[k]).join(',');
  fetch(`/api/desktop-hello?native=${encodeURIComponent(native)}`).catch(() => {});
  // Lazy check: well after launch so it never slows startup.
  setTimeout(() => checkForUpdates(false), 8000);
}

const urlParams = new URLSearchParams(window.location.search);
const presetRoom = urlParams.get('room');
const resumable = readSession();
if (resumable && resumable.code && Date.now() - (resumable.at || 0) < 6 * 60 * 60 * 1000 &&
    (!presetRoom || presetRoom.toUpperCase() === resumable.code)) {
  // Refresh survival: rejoin the same room as the same role.
  $('nameInput').value = resumable.name || '';
  if (resumable.server && desktop) useServer(resumable.server);
  $('roomCodeInput').value = resumable.code;
  state.roomCode = resumable.code;
  setLinkBanner('Rejoining room ' + resumable.code + '…');
  connectAndEnter(resumable.mode === 'host' ? 'host' : 'guest', resumable.code);
} else if (presetRoom) {
  $('roomCodeInput').value = presetRoom.toUpperCase();
  $('nameInput').focus();
}

// -------------------- Remote origin, ICE, tunnel, tooltips, menus --------------------
if (net.ownOriginRemote) setConnectMode('remote');
loadIceConfig();
pollTunnel();
setInterval(() => { if (!document.hidden && !visual.hidden) pollTunnel(); }, 6000);
renderHealth();

// Plain-HTTP visit over the LAN: camera, mic and screen share need a secure context, so offer one click to HTTPS.
(async function httpsBanner() {
  // IP-literal hosts (LAN or direct) can use the server's own HTTPS port; named hosts sit behind a proxy that owns TLS.
  if (location.protocol !== 'http:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(location.hostname)) return;
  try {
    const info = await (await fetch('/api/server-info', { cache: 'no-store' })).json();
    if (!info.httpsAvailable || !info.httpsPort) return;
    const target = `https://${location.hostname}:${info.httpsPort}${location.pathname}${location.search}`;
    const bar = document.createElement('div');
    bar.id = 'httpsBanner';
    bar.className = 'https-banner';
    bar.innerHTML = '<span>Camera, mic and screen share need a secure connection.</span>';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-brand btn-xs';
    btn.textContent = `Switch to HTTPS (Port ${info.httpsPort})`;
    btn.onclick = () => { location.href = target; };
    bar.appendChild(btn);
    document.body.appendChild(bar);
  } catch {}
})();

// Custom tooltips: move native titles to data-tip so the browser tooltip doesn't double up.
function tipify(root = document) {
  root.querySelectorAll('.dock [title], .topbar [title], .lobby-preview-bar [title], .drawer-head [title]').forEach((el) => {
    el.dataset.tip = el.getAttribute('title');
    el.removeAttribute('title');
  });
}
tipify();

// Share menu: close after picking an action; the Share button hides when nothing can be shared.
$('shareMenu').addEventListener('click', (e) => {
  if (e.target.closest('#localMovieLabel')) return;
  if (e.target.closest('.menu-item')) closePopovers();
});
$('movieFileInput').addEventListener('change', () => closePopovers());
$('hostAppStrip').addEventListener('click', (e) => { if (e.target.closest('.app-chip')) closePopovers(); });
$('reactMenu').addEventListener('click', (e) => { if (e.target.closest('.react-btn')) closePopovers(); });
const shareMenuObserver = new MutationObserver(() => {
  const items = [...$('shareMenu').querySelectorAll('.menu-item')];
  $('shareMenuBtn').classList.toggle('hidden', items.every((el) => el.classList.contains('hidden')));
  $('shareMenuBtn').classList.toggle('sharing', !$('stopStreamBtn').classList.contains('hidden'));
});
shareMenuObserver.observe($('shareMenu'), { attributes: true, subtree: true, attributeFilter: ['class'] });

// Zero counters stay hidden on the dock.
document.querySelectorAll('.dock .tab-count').forEach((el) => {
  const sync = () => el.classList.toggle('is-zero', el.textContent.trim() === '0');
  new MutationObserver(sync).observe(el, { childList: true, characterData: true, subtree: true });
  sync();
});

// -------------------- PWA Install --------------------
if ('serviceWorker' in navigator && !desktop) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

let deferredInstallPrompt = null;
const installBtns = [$('installAppBtnLanding'), $('installAppBtnTop')].filter(Boolean);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  if (desktop) return;
  deferredInstallPrompt = e;
  installBtns.forEach((b) => b.classList.remove('hidden'));
});

installBtns.forEach((btn) => {
  btn.onclick = async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    if (choice.outcome === 'accepted') installBtns.forEach((b) => b.classList.add('hidden'));
    deferredInstallPrompt = null;
  };
});

export {
  $, state, prefs, savePrefs, desktop, platform, on, emit, wsSend, showToast, api, server, net, visual, isMod, canControl, sync,
  btn, saveBlob, fileStamp, drawRecordingFrame, pickRecorderMime, personVolume, mediaGain, liveAnalyser, playerStream, playerPosition, seekPlayer, mediaSrc, motionOk, wakeVisualizer, exitTasks,
  showView, openInvite, openLobby, openDrawer, closeDrawer, closePopovers, drawerOpen, toggleMeetMedia, startScreenShare, queueLocalFile, placeFixed, clock, applySpeaker, copyInvite,
  loadIceConfig, samplePaths, repairAll, scheduleProfile, populateDeviceSelects, shortcutLabel, inviteUrl, serverOrigin, checkForUpdates
};
