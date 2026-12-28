'use strict';

// Optional .env next to the server (or in WAVEROOM_DATA_DIR): KEY=value lines. Real environment variables win.
(function loadDotEnv() {
  for (const dir of [process.env.WAVEROOM_DATA_DIR, process.cwd(), __dirname]) {
    if (!dir) continue;
    try {
      const text = require('fs').readFileSync(require('path').join(dir, '.env'), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
        if (!m || line.trim().startsWith('#')) continue;
        let v = m[2];
        if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = v;
      }
      return;
    } catch {}
  }
})();

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');
const mediaBridge = require('./media-bridge');

const HTTPS_PORT = Number(process.env.PORT || 3443);
const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const CLOUD_MODE = String(process.env.CLOUD_MODE || 'false').toLowerCase() === 'true';

// Desktop builds run the server from a read-only install folder, so certificates go to a
// writable per-user data directory when WAVEROOM_DATA_DIR is set.
const DATA_DIR = process.env.WAVEROOM_DATA_DIR || __dirname;
const CERTS_DIR = path.join(DATA_DIR, 'certs');
// Optional public relay / tunnel URL (e.g. a Cloudflare Tunnel) shown in the Share Room pill.
const tunnel = require('./tunnel');
const { getIceConfig, issueRoomToken, verifyRoomToken } = require('./ice');
const APP_VERSION = (() => {
  if (process.env.WAVEROOM_VERSION) return process.env.WAVEROOM_VERSION; // the desktop app's version comes from its release tag
  try { return require('./package.json').version; } catch { return 'dev'; }
})();
const KEY_PATH = path.join(CERTS_DIR, 'key.pem');
const CERT_PATH = path.join(CERTS_DIR, 'cert.pem');
const UPLOADS_ROOT = path.join(os.tmpdir(), 'waveroom-uploads');

if (fs.existsSync(UPLOADS_ROOT)) {
  try { fs.rmSync(UPLOADS_ROOT, { recursive: true, force: true }); } catch {}
}
fs.mkdirSync(UPLOADS_ROOT, { recursive: true });

const BIN_HOST_PCM = 1;
const BIN_PTT_VOICE = 2;

function getLanIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    const lower = name.toLowerCase();
    const isVirtual = /vethernet|wsl|vmware|virtualbox|vbox|docker|loopback|tailscale|nordlynx|zerotier/.test(lower);
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push({ iface: name, address: net.address, isVirtual });
      }
    }
  }
  ips.sort((a, b) => {
    if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
    const score = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
    return score(a.address) - score(b.address);
  });
  return ips;
}

// A cached cert is reused only if it is still valid for 30+ days, covers localhost, 127.0.0.1 and every current LAN IPv4,
// and matches the key on disk. Anything else is regenerated, so a changed Wi-Fi/IP or an expired cert never
// leaves https://<LAN-IP>:3443 failing. Generated in pure JS (no openssl needed, same result on Windows/macOS/Linux).
function certIsUsable(ipList) {
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(CERT_PATH));
    const key = crypto.createPrivateKey(fs.readFileSync(KEY_PATH));
    if (!cert.checkPrivateKey(key)) return false;
    if (new Date(cert.validTo).getTime() - Date.now() < 30 * 24 * 3600 * 1000) return false;
    if (new Date(cert.validFrom).getTime() > Date.now()) return false;
    const san = String(cert.subjectAltName || '');
    return ['DNS:localhost', 'IP Address:127.0.0.1', ...ipList.map((ip) => `IP Address:${ip}`)].every((e) => san.includes(e));
  } catch {
    return false;
  }
}

function ensureCerts(lanIps) {
  const ipList = lanIps.map((x) => x.address);
  try {
    if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });
    if (fs.existsSync(KEY_PATH) && fs.existsSync(CERT_PATH) && certIsUsable(ipList)) {
      return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) };
    }
    const altNames = [
      { type: 2, value: 'localhost' },
      { type: 7, ip: '127.0.0.1' },
      ...ipList.map((ip) => ({ type: 7, ip }))
    ];
    const pems = selfsigned.generate(
      [{ name: 'commonName', value: 'WaveRoom Local' }, { name: 'organizationName', value: 'WaveRoom' }],
      {
        days: 365,
        keySize: 2048,
        algorithm: 'sha256',
        extensions: [
          { name: 'basicConstraints', cA: false },
          { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
          { name: 'extKeyUsage', serverAuth: true },
          { name: 'subjectAltName', altNames }
        ]
      }
    );
    fs.writeFileSync(KEY_PATH, pems.private);
    fs.writeFileSync(CERT_PATH, pems.cert);
    fs.writeFileSync(path.join(CERTS_DIR, 'ips.txt'), ipList.join(','));
    console.log(`[tls] generated certificate for localhost, 127.0.0.1${ipList.length ? ', ' + ipList.join(', ') : ''}`);
    return { key: pems.private, cert: pems.cert };
  } catch (err) {
    console.error(`[tls] could not create a certificate (${err.message}); HTTPS is disabled, HTTP still works.`);
    return null;
  }
}

function extractYouTubeId(input) {
  if (!input) return null;
  const str = input.trim();
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/|music\.youtube\.com\/watch\?v=)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/
  ];
  for (const rx of patterns) {
    const m = str.match(rx);
    if (m) return m[1];
  }
  return null;
}

function fetchYouTubeMeta(videoId) {
  return new Promise((resolve) => {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const req = https.get(url, { timeout: 3000 }, (res) => {
      if (res.statusCode !== 200) return resolve(null);
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve({
            title: data.title || `YouTube (${videoId})`,
            artist: data.author_name || 'YouTube'
          });
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

const initialIps = getLanIPs();
const tlsOptions = CLOUD_MODE ? null : ensureCerts(initialIps);

const app = express();
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
// The desktop app serves its own UI from a loopback address and talks to a friend's server from there. Only loopback
// pages get cross-origin access, so an ordinary website can't use a visitor's browser to read rooms or upload files.
app.use((req, res, next) => {
  const origin = String(req.headers.origin || '');
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-File-Name, X-Sender-Name, Range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
app.get('/health', (_req, res) => {
  res.json({ ok: true, app: 'waveroom', version: APP_VERSION, rooms: rooms.size, cloudMode: CLOUD_MODE });
});
// The desktop app's UI reports once which native features it found (goes to server.log for support).
app.get('/api/desktop-hello', (req, res) => {
  if (process.env.WAVEROOM_DESKTOP === '1') {
    console.log(`[desktop] UI loaded: native=${String(req.query.native || '').slice(0, 200)}`);
  }
  res.json({ ok: true });
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/media', express.static(UPLOADS_ROOT));

const rooms = new Map();

// Sprint 8D: a refreshing or briefly-offline host gets HOST_GRACE ms to come back (with the
// secret hostKey handed out at create-room) before the room is torn down for everyone.
const HOST_GRACE = Number(process.env.HOST_GRACE) || 15000;
// WebSocket heartbeat: a socket that misses a pong between two pings is cut (< 2 × PING_EVERY).
const PING_EVERY = Number(process.env.PING_EVERY) || 4000;

function destroyRoom(room, message) {
  if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
  broadcastToRoom(room, { type: 'host-left', message });
  const roomDir = path.join(UPLOADS_ROOT, room.code);
  try { fs.rmSync(roomDir, { recursive: true, force: true }); } catch {}
  rooms.delete(room.code);
}

app.get('/api/rooms', (_req, res) => {
  const list = [];
  for (const room of rooms.values()) {
    const host = room.peers.get(room.hostId);
    list.push({
      code: room.code,
      title: room.roomTitle || `${host ? host.name : 'Host'}'s Room`,
      hostName: host ? host.name : 'Host',
      count: room.peers.size,
      streamMode: room.streamMode,
      mode: room.mode,
      locked: room.locked || room.waitingRoom,
      // Initials only: this list is readable before joining.
      avatars: [...room.peers.values()].slice(0, 5).map((p) => (p.name || '?').slice(0, 1).toUpperCase()),
      nowPlaying: room.nowPlaying?.title || 'Standby'
    });
  }
  res.json({ rooms: list });
});

// Without a token: STUN only. With `Authorization: Bearer <room token>`: STUN plus short-lived TURN credentials.
// The token must be valid and its owner must still be in the room.
app.get('/api/ice-servers', async (req, res) => {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  let authorized = false;
  if (bearer) {
    const t = verifyRoomToken(bearer[1]);
    if (!t.ok) return res.status(401).json({ error: `Room token is not valid (${t.error}). Rejoin the room.` });
    const room = rooms.get(t.room);
    if (!room || !room.peers.has(t.peerId)) return res.status(403).json({ error: 'You are not in that room.' });
    authorized = true;
  }
  res.json(await getIceConfig({ authorized }));
});

app.get('/api/tunnel', (_req, res) => res.json(tunnel.info()));
// Go-Online.bat (or any local helper) can register the public URL of a tunnel it started.
app.post('/api/tunnel', express.json(), (req, res) => {
  const ip = req.socket.remoteAddress || '';
  if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) || req.headers['x-forwarded-for']) {
    return res.status(403).json({ ok: false });
  }
  res.json({ ok: tunnel.setUrl(req.body && req.body.url, 'registered'), ...tunnel.info() });
});

app.get('/api/server-info', async (req, res) => {
  const liveIps = getLanIPs();
  const primaryIp = liveIps[0]?.address || '127.0.0.1';
  const roomCode = (req.query.room || '').toString().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const selectedIp = (req.query.ip || primaryIp).toString();
  const validIp = liveIps.some((x) => x.address === selectedIp) ? selectedIp : primaryIp;

  const forwardedHost = req.headers['x-forwarded-host'];
  const lanHttpsUrl = forwardedHost
    ? `https://${forwardedHost}${roomCode ? `/?room=${roomCode}` : ''}`
    : `https://${validIp}:${HTTPS_PORT}${roomCode ? `/?room=${roomCode}` : ''}`;
  const lanHttpUrl = `http://${validIp}:${HTTP_PORT}${roomCode ? `/?room=${roomCode}` : ''}`;

  let qrDataUrl;
  try {
    qrDataUrl = await QRCode.toDataURL(lanHttpsUrl, {
      margin: 1,
      width: 220,
      color: { dark: '#f4f4f5', light: '#101217' }
    });
  } catch {
    qrDataUrl = '';
  }

  res.json({
    primaryIp: validIp,
    allIps: liveIps.map((x) => ({ iface: x.iface, address: x.address })),
    httpsPort: HTTPS_PORT,
    httpsAvailable: httpsUp,
    httpPort: HTTP_PORT,
    lanUrl: lanHttpsUrl,
    lanHttpUrl,
    qrDataUrl,
    publicUrl: tunnel.info().url ? `${tunnel.info().url}${roomCode ? `/?room=${roomCode}` : ''}` : '',
    tunnel: tunnel.info(),
    desktop: process.env.WAVEROOM_DESKTOP === '1',
    version: APP_VERSION,
    platform: mediaBridge.PLATFORM,
    cloudMode: CLOUD_MODE
  });
});

app.post('/api/rooms/:code/upload', express.raw({ type: '*/*', limit: '150mb' }), (req, res) => {
  const code = (req.params.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ ok: false, error: 'Room not found' });

  const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'track.mp3'));
  const addedBy = decodeURIComponent(String(req.headers['x-sender-name'] || 'Guest')).slice(0, 24);
  const ext = path.extname(rawName).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp3';
  const baseTitle = path.basename(rawName, path.extname(rawName)).slice(0, 80) || 'Uploaded Track';
  const isVideo = ['.mp4', '.webm', '.mkv', '.mov'].includes(ext);

  const roomDir = path.join(UPLOADS_ROOT, code);
  fs.mkdirSync(roomDir, { recursive: true });
  const fileId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`;
  const diskPath = path.join(roomDir, fileId);

  try {
    fs.writeFileSync(diskPath, req.body);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }

  const item = {
    id: crypto.randomBytes(5).toString('hex'),
    kind: isVideo ? 'upload-video' : 'upload-audio',
    title: baseTitle,
    artist: `Shared by ${addedBy}`,
    mediaUrl: `/media/${code}/${fileId}`,
    addedBy,
    votes: [addedBy]
  };

  room.queue.push(item);
  broadcastRoomState(room);
  broadcastToRoom(room, { type: 'toast', text: `${addedBy} added "${item.title}"` });

  if (room.streamMode === 'idle' && !room.activeQueueItem) {
    startQueueItem(room, item.id);
  }

  res.json({ ok: true, item });
});

// Serve the full app on BOTH HTTP (3000) and HTTPS (3443) so phones with strict self-signed cert blocks can still connect seamlessly!
let httpsServer = null;
let httpsUp = false;
const httpServer = http.createServer(app);
const wssHttp = new WebSocketServer({ server: httpServer, maxPayload: 4 * 1024 * 1024 });

let wssHttps = null;
if (!CLOUD_MODE && tlsOptions) {
  httpsServer = https.createServer(tlsOptions, app);
  wssHttps = new WebSocketServer({ server: httpsServer, maxPayload: 4 * 1024 * 1024 });
}

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[crypto.randomInt(0, chars.length)];
  return rooms.has(code) ? makeRoomCode() : code;
}

function sendJSON(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

const ROOM_MODES = ['call', 'movie', 'music'];
const CHAT_LIMIT = 300;
const CHAT_REACTIONS = ['+1', 'bug', 'ship', 'fire'];
const newId = () => crypto.randomBytes(5).toString('hex');

// Host = room creator. Co-hosts are promoted by the host and share every moderation power except
// promoting/demoting co-hosts, and they can't act on the host or on each other.
const isMod = (peer) => Boolean(peer && (peer.isHost || peer.isCoHost));
function canModerate(actor, target) {
  if (!actor || !target || actor.id === target.id) return false;
  if (actor.isHost) return true;
  return Boolean(actor.isCoHost && !target.isHost && !target.isCoHost);
}

// A peer counts as remote when it did not connect from this machine or a private network, or came in through
// a tunnel / reverse proxy (which adds forwarding headers). Drives TURN use and the adaptive remote bitrate.
function isPrivateAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '::1' || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || /^f[cd]/i.test(a) || /^fe80/i.test(a);
}
function isRemoteRequest(req) {
  const h = (req && req.headers) || {};
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['x-real-ip']) return true;
  return !isPrivateAddress(req && req.socket && req.socket.remoteAddress);
}

function makePeer(id, name, ws, isHost = false) {
  return {
    id, name, ws, isHost, remote: Boolean(ws && ws._remote), isCoHost: false, isDj: isHost,
    camOn: false, micOn: false, handRaised: false, handRaisedAt: 0, recording: false, clipReady: false,
    pingMs: 0, pocketMode: false, lipSyncMs: 0
  };
}

// Stops whatever the given peer is presenting (screen, local file, lossless audio). Queue playback
// (YouTube / uploaded tracks) belongs to the room, so it is left alone.
function endPresentation(room, peerId) {
  if (room.presenterId !== peerId) return false;
  if (room.streamMode === 'idle' || room.streamMode === 'youtube' || room.streamMode === 'cloud-media') return false;
  room.streamMode = 'idle';
  room.pcmActive = false;
  room.presenterId = room.hostId;
  broadcastToRoom(room, { type: 'stream-stopped' });
  return true;
}

function publicPolls(room) {
  return room.polls.map((p) => ({ ...p, options: p.options.map((o) => ({ text: o.text, votes: [...o.votes] })) }));
}

function sendRoomExtras(ws, room) {
  sendJSON(ws, {
    type: 'room-extras',
    chat: room.chat,
    polls: publicPolls(room),
    notes: room.notes,
    notesBy: room.notesBy,
    decisions: room.decisions
  });
}

function broadcastRoomState(room) {
  const peersList = [];
  for (const peer of room.peers.values()) {
    peersList.push({
      id: peer.id,
      name: peer.name,
      isHost: peer.isHost,
      isCoHost: peer.isCoHost,
      remote: Boolean(peer.remote),
      isDj: peer.isDj,
      isPresenter: peer.id === room.presenterId,
      camOn: peer.camOn,
      micOn: peer.micOn,
      handRaised: peer.handRaised,
      handRaisedAt: peer.handRaisedAt,
      recording: Boolean(peer.recording),
      clipReady: Boolean(peer.clipReady),
      pingMs: peer.pingMs,
      pocketMode: peer.pocketMode,
      lipSyncMs: peer.lipSyncMs
    });
  }
  const payload = {
    type: 'room-state',
    roomCode: room.code,
    roomTitle: room.roomTitle,
    hostId: room.hostId,
    presenterId: room.presenterId,
    createdAt: room.createdAt,
    allowAllDj: room.allowAllDj,
    allowGuestQueue: room.allowGuestQueue,
    allowGuestShare: room.allowGuestShare,
    locked: room.locked,
    waitingRoom: room.waitingRoom,
    allowUnmute: room.allowUnmute,
    allowChat: room.allowChat,
    allowRecording: room.allowRecording,
    allowClipping: room.allowClipping,
    mode: room.mode,
    serverTime: Date.now(),
    spotlightId: room.spotlightId,
    streamMode: room.streamMode,
    pcmActive: room.pcmActive,
    sampleRate: room.sampleRate,
    nowPlaying: room.nowPlaying,
    activeQueueItem: room.activeQueueItem,
    queuePlayback: room.queuePlayback,
    queue: room.queue,
    peers: peersList
  };
  // Only hosts and co-hosts see who is knocking in the waiting room.
  const waiting = [...room.waiting.values()].map((w) => ({ id: w.id, name: w.name, since: w.since }));
  const modPayload = { ...payload, waiting };
  for (const peer of room.peers.values()) sendJSON(peer.ws, isMod(peer) ? modPayload : payload);
}

function broadcastToRoom(room, obj, excludeId = null) {
  for (const peer of room.peers.values()) {
    if (peer.id !== excludeId) sendJSON(peer.ws, obj);
  }
}

function startQueueItem(room, itemId) {
  const idx = room.queue.findIndex((q) => q.id === itemId);
  if (idx === -1) return false;
  const [item] = room.queue.splice(idx, 1);

  room.activeQueueItem = item;
  room.presenterId = room.hostId;
  room.queuePlayback = {
    paused: false,
    positionSec: 0,
    updatedAt: Date.now()
  };
  room.nowPlaying = {
    title: item.title,
    artist: item.artist,
    status: 'Playing'
  };

  if (item.kind === 'youtube') {
    room.streamMode = 'youtube';
    room.pcmActive = false;
  } else if (item.kind === 'upload-audio' || item.kind === 'upload-video' || item.kind === 'local-file') {
    room.streamMode = 'cloud-media';
    room.pcmActive = false;
  } else if (item.kind === 'request') {
    const host = room.peers.get(room.hostId);
    if (host) sendJSON(host.ws, { type: 'host-open-request', item });
  }

  broadcastToRoom(room, {
    type: 'queue-play',
    item,
    playback: room.queuePlayback
  });
  broadcastRoomState(room);
  return true;
}

function playNextInQueue(room) {
  if (room.queue.length > 0) {
    room.queue.sort((a, b) => (b.votes?.length || 0) - (a.votes?.length || 0));
    startQueueItem(room, room.queue[0].id);
  } else {
    room.activeQueueItem = null;
    if (room.streamMode === 'youtube' || room.streamMode === 'cloud-media') {
      room.streamMode = 'idle';
      room.nowPlaying = { title: 'Queue finished', artist: 'Add another song anytime', status: 'Paused' };
      broadcastToRoom(room, { type: 'stream-stopped' });
    }
    broadcastRoomState(room);
  }
}

setInterval(async () => {
  if (rooms.size === 0) return;
  const info = await mediaBridge.getNowPlaying();
  if (!info) return;
  for (const room of rooms.values()) {
    if (['file', 'youtube', 'cloud-media'].includes(room.streamMode)) continue;
    const prev = room.nowPlaying;
    if (!prev || prev.title !== info.title || prev.artist !== info.artist || prev.status !== info.status) {
      room.nowPlaying = info;
      broadcastToRoom(room, { type: 'now-playing', nowPlaying: info });
    }
  }
}, 4500);

function attachSocketHandlers(wssInstance) {
  wssInstance.on('connection', (ws, req) => {
    ws._remote = isRemoteRequest(req);
    const peerId = crypto.randomBytes(6).toString('hex');
    let activeRoom = null;
    let selfPeer = null;
    let waitingIn = null; // room whose waiting room this socket is sitting in

    // Joins `room` as a regular participant (directly, or once a host admits us from the waiting room).
    function enterRoom(room, name) {
      waitingIn = null;
      selfPeer = makePeer(peerId, name, ws, false);
      room.peers.set(peerId, selfPeer);
      activeRoom = room;
      const code = room.code;

      sendJSON(ws, { type: 'room-joined', roomCode: code, peerId, hostId: room.hostId, token: issueRoomToken(code, peerId) });
      sendRoomExtras(ws, room);
      broadcastRoomState(room);

      if (room.activeQueueItem && (room.streamMode === 'youtube' || room.streamMode === 'cloud-media')) {
        const elapsed = room.queuePlayback.paused
          ? room.queuePlayback.positionSec
          : room.queuePlayback.positionSec + (Date.now() - room.queuePlayback.updatedAt) / 1000;
        sendJSON(ws, {
          type: 'queue-play',
          item: room.activeQueueItem,
          playback: { paused: room.queuePlayback.paused, positionSec: elapsed, updatedAt: Date.now() }
        });
      }

      // Notify all existing peers so both Presenter (for screen stream) and Call peers connect cleanly
      broadcastToRoom(room, { type: 'peer-joined', peerId, name: selfPeer.name, remote: Boolean(selfPeer.remote) }, peerId);
    }

    sendJSON(ws, { type: 'welcome', peerId, platform: mediaBridge.PLATFORM });
    ws.waveAlive = true;
    ws.on('pong', () => { ws.waveAlive = true; });
    ws.on('error', () => { try { ws.terminate(); } catch {} });

    ws.on('message', async (data, isBinary) => {
      ws.waveAlive = true;
      if (isBinary) {
        if (!activeRoom || !selfPeer || data.length < 4) return;
        const packetType = data.readUInt16LE(0);

        if (packetType === BIN_HOST_PCM) {
          if (peerId !== activeRoom.presenterId && !selfPeer.isHost) return;
          for (const peer of activeRoom.peers.values()) {
            if (peer.id !== peerId && peer.ws.readyState === WebSocket.OPEN && peer.ws.bufferedAmount < 256 * 1024) {
              peer.ws.send(data, { binary: true });
            }
          }
        } else if (packetType === BIN_PTT_VOICE) {
          for (const peer of activeRoom.peers.values()) {
            if (peer.id !== peerId && peer.ws.readyState === WebSocket.OPEN && peer.ws.bufferedAmount < 128 * 1024) {
              peer.ws.send(data, { binary: true });
            }
          }
        }
        return;
      }

      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }

      switch (msg.type) {
        case 'leave': {
          // Deliberate leave (Leave button / tab closed): no grace period for the host.
          if (activeRoom && selfPeer && selfPeer.isHost) destroyRoom(activeRoom, 'Host ended the session.');
          activeRoom = null;
          selfPeer = null;
          try { ws.close(1000, 'left'); } catch {}
          return;
        }
        case 'create-room': {
          const requested = (msg.roomCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
          const existing = requested ? rooms.get(requested) : null;
          if (existing && typeof msg.resumeKey === 'string' && msg.resumeKey.length === 32 &&
              existing.hostKey && crypto.timingSafeEqual(Buffer.from(msg.resumeKey), Buffer.from(existing.hostKey))) {
            // The host is back (refresh / network blip): re-attach to the same room.
            if (existing.hostGraceTimer) { clearTimeout(existing.hostGraceTimer); existing.hostGraceTimer = null; }
            const old = existing.peers.get(existing.hostId);
            if (old && old.ws !== ws) { try { old.ws.terminate(); } catch {} }
            // Tell everyone the host's old connection id is gone, then announce the new one, so media reconnects.
            const goneId = existing.hostId;
            existing.peers.delete(goneId);
            broadcastToRoom(existing, { type: 'peer-left', peerId: goneId });
            if (existing.presenterId === existing.hostId) {
              existing.presenterId = peerId;
              if (existing.streamMode === 'screen' || existing.streamMode === 'file' || existing.streamMode === 'pcm') {
                existing.streamMode = 'idle';
                existing.pcmActive = false;
                broadcastToRoom(existing, { type: 'stream-stopped' });
              }
            }
            existing.hostId = peerId;
            selfPeer = makePeer(peerId, (msg.name || (old && old.name) || 'Host').slice(0, 24), ws, true);
            if (existing.spotlightId === goneId) existing.spotlightId = peerId;
            existing.peers.set(peerId, selfPeer);
            activeRoom = existing;
            sendJSON(ws, { type: 'room-created', roomCode: existing.code, peerId, hostKey: existing.hostKey, resumed: true, token: issueRoomToken(existing.code, peerId) });
            sendRoomExtras(ws, existing);
            broadcastToRoom(existing, { type: 'toast', text: 'Host reconnected' }, peerId);
            broadcastRoomState(existing);
            broadcastToRoom(existing, { type: 'peer-joined', peerId, name: selfPeer.name, remote: Boolean(selfPeer.remote), resumed: true }, peerId);
            break;
          }
          const code = (requested && !rooms.has(requested)) ? requested : makeRoomCode();
          const hostName = (msg.name || 'Host').slice(0, 24);
          const roomTitle = (msg.roomTitle || `${hostName}'s Room`).slice(0, 36);

          const room = {
            code,
            roomTitle,
            hostId: peerId,
            hostKey: crypto.randomBytes(16).toString('hex'),
            hostGraceTimer: null,
            presenterId: peerId,
            createdAt: Date.now(),
            allowAllDj: false,
            allowGuestQueue: true,
            allowGuestShare: true,
            locked: false,
            waitingRoom: false,
            allowUnmute: true,
            allowChat: true,
            allowRecording: true,
            allowClipping: true,
            mode: ROOM_MODES.includes(msg.mode) ? msg.mode : 'call',
            spotlightId: null,
            waiting: new Map(),
            chat: [],
            polls: [],
            notes: '',
            notesBy: '',
            decisions: [],
            streamMode: 'idle',
            pcmActive: false,
            sampleRate: 48000,
            nowPlaying: { title: 'Ready', artist: 'Share screen, audio, or queue a track', status: 'Paused' },
            activeQueueItem: null,
            queuePlayback: { paused: true, positionSec: 0, updatedAt: Date.now() },
            queue: [],
            peers: new Map()
          };
          selfPeer = makePeer(peerId, hostName, ws, true);
          room.peers.set(peerId, selfPeer);
          rooms.set(code, room);
          activeRoom = room;

          sendJSON(ws, { type: 'room-created', roomCode: code, peerId, hostKey: room.hostKey, token: issueRoomToken(code, peerId) });
          broadcastRoomState(room);
          break;
        }

        case 'join-room': {
          if (activeRoom || waitingIn) return;
          const code = (msg.roomCode || '').toUpperCase().trim();
          const room = rooms.get(code);
          if (!room) {
            sendJSON(ws, { type: 'error', message: `Room ${code} was not found.` });
            return;
          }
          const name = (String(msg.name || '').trim() || `Guest-${peerId.slice(0, 3).toUpperCase()}`).slice(0, 24);
          if (room.locked) {
            sendJSON(ws, { type: 'error', message: 'This room is locked by the host.' });
            return;
          }
          if (room.waitingRoom) {
            waitingIn = room;
            room.waiting.set(peerId, { id: peerId, name, ws, since: Date.now(), admit: () => enterRoom(room, name) });
            sendJSON(ws, { type: 'waiting', roomCode: code, roomTitle: room.roomTitle });
            for (const p of room.peers.values()) {
              if (isMod(p)) sendJSON(p.ws, { type: 'knock', peerId, name });
            }
            broadcastRoomState(room);
            return;
          }
          enterRoom(room, name);
          break;
        }

        case 'signal': {
          if (!activeRoom || !msg.targetId) return;
          const target = activeRoom.peers.get(msg.targetId);
          if (target) {
            sendJSON(target.ws, {
              type: 'signal',
              fromId: peerId,
              channel: msg.channel || 'broadcast',
              signal: msg.signal
            });
          }
          break;
        }

        case 'request-stream-offer': {
          if (!activeRoom || !selfPeer) return;
          const presenter = activeRoom.peers.get(activeRoom.presenterId);
          if (presenter && presenter.id !== peerId) {
            sendJSON(presenter.ws, { type: 'peer-needs-stream', peerId, name: selfPeer.name });
          }
          break;
        }

        case 'stream-status': {
          if (!activeRoom || !selfPeer) return;
          const canPresent = isMod(selfPeer) || activeRoom.allowGuestShare || selfPeer.isDj;
          if (!canPresent) {
            if (msg.streamMode && msg.streamMode !== 'idle') sendJSON(ws, { type: 'force-stop-share', reason: 'The host has turned off screen sharing for participants.' });
            return;
          }

          const wasActive = activeRoom.streamMode !== 'idle';
          if (typeof msg.streamMode === 'string') {
            activeRoom.streamMode = msg.streamMode;
            if (msg.streamMode !== 'idle') {
              activeRoom.presenterId = peerId;
            }
          }
          if (typeof msg.pcmActive === 'boolean') activeRoom.pcmActive = msg.pcmActive;
          if (typeof msg.sampleRate === 'number') activeRoom.sampleRate = msg.sampleRate;
          if (msg.nowPlaying) activeRoom.nowPlaying = msg.nowPlaying;

          if (wasActive && activeRoom.streamMode === 'idle') {
            activeRoom.activeQueueItem = null;
            activeRoom.presenterId = activeRoom.hostId;
            broadcastToRoom(activeRoom, { type: 'stream-stopped' }, peerId);
          }
          broadcastRoomState(activeRoom);
          break;
        }

        // -------------------- Google Meet–Inspired Call & Room Controls --------------------
        case 'media-presence': {
          if (!activeRoom || !selfPeer) return;
          if (typeof msg.camOn === 'boolean') selfPeer.camOn = msg.camOn;
          if (typeof msg.micOn === 'boolean') {
            if (msg.micOn && !selfPeer.micOn && !activeRoom.allowUnmute && !isMod(selfPeer)) {
              // "Allow participants to unmute" is off: a muted participant stays muted.
              sendJSON(ws, { type: 'force-mute', reason: 'The host has turned off unmuting for participants.' });
            } else {
              selfPeer.micOn = msg.micOn;
            }
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'raise-hand': {
          if (!activeRoom || !selfPeer) return;
          const raised = Boolean(msg.raised);
          if (raised && !selfPeer.handRaised) selfPeer.handRaisedAt = Date.now();
          if (!raised) selfPeer.handRaisedAt = 0;
          selfPeer.handRaised = raised;
          if (selfPeer.handRaised) {
            broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} raised hand` });
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'mute-all': {
          if (!activeRoom || !isMod(selfPeer)) return;
          for (const peer of activeRoom.peers.values()) {
            if (peer.id !== peerId && !peer.isHost) {
              peer.micOn = false;
              sendJSON(peer.ws, { type: 'force-mute', by: selfPeer.name });
            }
          }
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} muted everyone` });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'reaction': {
          if (!activeRoom || !selfPeer) return;
          const emoji = String(msg.emoji || '👍').slice(0, 4);
          broadcastToRoom(activeRoom, { type: 'reaction', emoji, fromName: selfPeer.name });
          break;
        }

        case 'toggle-guest-share': {
          if (!activeRoom || !isMod(selfPeer)) return;
          activeRoom.allowGuestShare = Boolean(msg.enabled);
          broadcastToRoom(activeRoom, {
            type: 'toast',
            text: activeRoom.allowGuestShare ? 'Guests can share screen' : 'Screen sharing restricted to host'
          });
          broadcastRoomState(activeRoom);
          break;
        }

        // -------------------- Collaborative Queue Actions --------------------
        case 'queue-add': {
          if (!activeRoom || !selfPeer) return;
          if (!isMod(selfPeer) && !activeRoom.allowGuestQueue) {
            sendJSON(ws, { type: 'toast', text: 'The host has turned off Music Jam for participants' });
            return;
          }
          const raw = String(msg.query || '').trim().slice(0, 300);
          if (!raw) return;

          const ytId = extractYouTubeId(raw);
          let item;

          if (ytId) {
            const meta = await fetchYouTubeMeta(ytId);
            item = {
              id: crypto.randomBytes(5).toString('hex'),
              kind: 'youtube',
              videoId: ytId,
              title: meta?.title || `YouTube (${ytId})`,
              artist: meta?.artist || 'YouTube',
              addedBy: selfPeer.name,
              votes: [selfPeer.name]
            };
          } else if (/^https?:\/\/.+\.(mp3|wav|ogg|m4a|flac|mp4|webm)(\?.*)?$/i.test(raw)) {
            const isVid = /\.(mp4|webm)(\?.*)?$/i.test(raw);
            const cleanName = decodeURIComponent(raw.split('/').pop().split('?')[0] || 'Stream');
            item = {
              id: crypto.randomBytes(5).toString('hex'),
              kind: isVid ? 'upload-video' : 'upload-audio',
              title: cleanName,
              artist: `Link by ${selfPeer.name}`,
              mediaUrl: raw,
              addedBy: selfPeer.name,
              votes: [selfPeer.name]
            };
          } else {
            item = {
              id: crypto.randomBytes(5).toString('hex'),
              kind: 'request',
              title: raw,
              artist: `Requested by ${selfPeer.name}`,
              searchUrl: `https://www.youtube.com/results?search_query=${encodeURIComponent(raw)}`,
              addedBy: selfPeer.name,
              votes: [selfPeer.name]
            };
          }

          activeRoom.queue.push(item);
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} queued "${item.title}"` });

          if (activeRoom.streamMode === 'idle' && !activeRoom.activeQueueItem && item.kind !== 'request') {
            startQueueItem(activeRoom, item.id);
          } else {
            broadcastRoomState(activeRoom);
          }
          break;
        }

        case 'queue-add-local': {
          // Everyone plays their own copy of the same file. Only its name and size are shared, never the file.
          if (!activeRoom || !selfPeer) return;
          if (!isMod(selfPeer) && !activeRoom.allowGuestQueue) {
            sendJSON(ws, { type: 'toast', text: 'The host has turned off Music Jam for participants' });
            return;
          }
          const title = String(msg.name || '').trim().slice(0, 120);
          if (!title) return;
          const item = {
            id: crypto.randomBytes(5).toString('hex'),
            kind: 'local-file',
            clientRef: String(msg.clientRef || '').slice(0, 40),
            title,
            artist: 'Everyone plays their own copy',
            size: Math.max(0, Number(msg.size) || 0),
            audioOnly: Boolean(msg.audioOnly),
            addedBy: selfPeer.name,
            votes: [selfPeer.name]
          };
          activeRoom.queue.push(item);
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} queued "${item.title}"` });
          if (activeRoom.streamMode === 'idle' && !activeRoom.activeQueueItem) startQueueItem(activeRoom, item.id);
          else broadcastRoomState(activeRoom);
          break;
        }

        case 'queue-vote': {
          if (!activeRoom || !selfPeer) return;
          const item = activeRoom.queue.find((q) => q.id === msg.itemId);
          if (!item) return;
          item.votes = item.votes || [];
          const idx = item.votes.indexOf(selfPeer.name);
          if (idx === -1) item.votes.push(selfPeer.name);
          else item.votes.splice(idx, 1);

          activeRoom.queue.sort((a, b) => (b.votes?.length || 0) - (a.votes?.length || 0));
          broadcastRoomState(activeRoom);
          break;
        }

        case 'queue-play-now': {
          if (!activeRoom || !selfPeer) return;
          const allowed = isMod(selfPeer) || selfPeer.isDj || activeRoom.allowAllDj;
          if (!allowed) {
            sendJSON(ws, { type: 'toast', text: 'Ask host for playback control' });
            return;
          }
          startQueueItem(activeRoom, msg.itemId);
          break;
        }

        case 'queue-remove': {
          if (!activeRoom || !selfPeer) return;
          const idx = activeRoom.queue.findIndex((q) => q.id === msg.itemId);
          if (idx === -1) return;
          const item = activeRoom.queue[idx];
          if (!isMod(selfPeer) && item.addedBy !== selfPeer.name) return;
          activeRoom.queue.splice(idx, 1);
          broadcastRoomState(activeRoom);
          break;
        }

        case 'queue-ended': {
          if (!activeRoom || !selfPeer?.isHost) return;
          playNextInQueue(activeRoom);
          break;
        }

        case 'queue-sync': {
          if (!activeRoom || !selfPeer) return;
          const allowed = selfPeer.isHost || selfPeer.isDj || activeRoom.allowAllDj;
          if (!allowed) {
            // Not a controller: put this player back on the room's clock.
            sendJSON(ws, { type: 'queue-sync', playback: activeRoom.queuePlayback });
            return;
          }
          activeRoom.queuePlayback = {
            paused: Boolean(msg.paused),
            positionSec: Number(msg.positionSec) || 0,
            updatedAt: Date.now()
          };
          broadcastToRoom(activeRoom, {
            type: 'queue-sync',
            playback: activeRoom.queuePlayback
          }, peerId);
          break;
        }

        case 'toggle-guest-queue': {
          if (!activeRoom || !isMod(selfPeer)) return;
          activeRoom.allowGuestQueue = Boolean(msg.enabled);
          broadcastToRoom(activeRoom, {
            type: 'toast',
            text: activeRoom.allowGuestQueue ? 'Open queue enabled' : 'Queue locked to host'
          });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'toggle-dj': {
          if (!activeRoom || !isMod(selfPeer)) return;
          if (msg.targetId === 'ALL') {
            activeRoom.allowAllDj = Boolean(msg.enabled);
            broadcastToRoom(activeRoom, {
              type: 'toast',
              text: activeRoom.allowAllDj ? 'Headset controls enabled for all' : 'Headset controls restricted'
            });
          } else {
            const target = activeRoom.peers.get(msg.targetId);
            if (target && !target.isHost && canModerate(selfPeer, target)) {
              target.isDj = Boolean(msg.enabled);
              broadcastToRoom(activeRoom, {
                type: 'toast',
                text: target.isDj ? `${target.name} granted playback control` : `Removed control from ${target.name}`
              });
            }
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'media-control': {
          if (!activeRoom || !selfPeer) return;
          const allowed = selfPeer.isHost || selfPeer.isDj || activeRoom.allowAllDj;
          if (!allowed) {
            sendJSON(ws, { type: 'toast', text: 'Ask host to grant playback control' });
            return;
          }
          const action = msg.action;
          const via = msg.source === 'earbuds' ? 'headset' : 'remote';

          if (activeRoom.streamMode === 'youtube' || activeRoom.streamMode === 'cloud-media') {
            if (action === 'next') {
              playNextInQueue(activeRoom);
              broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} skipped track (${via})` });
              return;
            }
            if (action === 'play-pause' || action === 'play' || action === 'pause') {
              const nextPaused = action === 'pause' ? true : (action === 'play' ? false : !activeRoom.queuePlayback.paused);
              const elapsed = activeRoom.queuePlayback.paused
                ? activeRoom.queuePlayback.positionSec
                : activeRoom.queuePlayback.positionSec + (Date.now() - activeRoom.queuePlayback.updatedAt) / 1000;
              activeRoom.queuePlayback = { paused: nextPaused, positionSec: elapsed, updatedAt: Date.now() };
              broadcastToRoom(activeRoom, { type: 'queue-sync', playback: activeRoom.queuePlayback });
              broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} · ${nextPaused ? 'Paused' : 'Playing'} (${via})` });
              return;
            }
          }

          const host = activeRoom.peers.get(activeRoom.hostId);
          if (host) sendJSON(host.ws, { type: 'remote-playback-command', action, fromName: selfPeer.name });

          if (activeRoom.streamMode !== 'file') {
            const result = await mediaBridge.triggerMediaAction(action);
            if (!result.ok && host) sendJSON(host.ws, { type: 'toast', text: `Media bridge: ${result.error}` });
          }

          const labels = { 'play-pause': 'Play/Pause', 'play': 'Play', 'pause': 'Pause', 'next': 'Next', 'previous': 'Previous' };
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} · ${labels[action] || action} (${via})` });
          break;
        }

        case 'launch-host-app': {
          if (!activeRoom || !selfPeer?.isHost) return;
          const res = await mediaBridge.launchHostApp(msg.appKey, msg.customUrl);
          if (res.ok) {
            const host = activeRoom.peers.get(activeRoom.hostId);
            if (host) sendJSON(host.ws, { type: 'toast', text: `Opened ${res.label}` });
          }
          break;
        }

        case 'pocket-mode': {
          if (!activeRoom || !selfPeer) return;
          selfPeer.pocketMode = Boolean(msg.enabled);
          const presenter = activeRoom.peers.get(activeRoom.presenterId);
          if (presenter) sendJSON(presenter.ws, { type: 'peer-pocket-mode', peerId, enabled: selfPeer.pocketMode });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'lip-sync': {
          if (!activeRoom || !selfPeer) return;
          selfPeer.lipSyncMs = Number(msg.ms) || 0;
          broadcastRoomState(activeRoom);
          break;
        }

        case 'chat': {
          if (!activeRoom || !selfPeer) return;
          if (!activeRoom.allowChat && !isMod(selfPeer)) {
            sendJSON(ws, { type: 'toast', text: 'The host has turned off chat' });
            return;
          }
          const text = String(msg.text || '').replace(/\r\n?/g, '\n').trim().slice(0, 2000);
          if (!text) return;
          const replyTo = msg.replyTo && activeRoom.chat.some((m) => m.id === msg.replyTo) ? msg.replyTo : null;
          const entry = {
            id: newId(),
            fromId: peerId,
            fromName: selfPeer.name,
            isHost: selfPeer.isHost,
            isCoHost: selfPeer.isCoHost,
            text,
            ts: Date.now(),
            replyTo,
            reactions: {}
          };
          activeRoom.chat.push(entry);
          if (activeRoom.chat.length > CHAT_LIMIT) activeRoom.chat.splice(0, activeRoom.chat.length - CHAT_LIMIT);
          broadcastToRoom(activeRoom, { type: 'chat', message: entry });
          break;
        }

        case 'chat-react': {
          if (!activeRoom || !selfPeer) return;
          const entry = activeRoom.chat.find((m) => m.id === msg.messageId);
          const reaction = String(msg.reaction || '');
          if (!entry || !CHAT_REACTIONS.includes(reaction)) return;
          const list = entry.reactions[reaction] || (entry.reactions[reaction] = []);
          const idx = list.indexOf(selfPeer.name);
          if (idx === -1) list.push(selfPeer.name); else list.splice(idx, 1);
          if (!list.length) delete entry.reactions[reaction];
          broadcastToRoom(activeRoom, { type: 'chat-update', message: entry });
          break;
        }

        // -------------------- Live quick polls --------------------
        case 'poll-create': {
          if (!activeRoom || !selfPeer) return;
          if (!activeRoom.allowChat && !isMod(selfPeer)) return;
          const question = String(msg.question || '').trim().slice(0, 140);
          const options = (Array.isArray(msg.options) ? msg.options : [])
            .map((o) => String(o || '').trim().slice(0, 60)).filter(Boolean).slice(0, 6);
          if (!question || options.length < 2) {
            sendJSON(ws, { type: 'toast', text: 'A poll needs a question and at least two options' });
            return;
          }
          activeRoom.polls.push({
            id: newId(), question, by: selfPeer.name, byId: peerId, ts: Date.now(), closed: false,
            options: options.map((text) => ({ text, votes: [] }))
          });
          if (activeRoom.polls.length > 20) activeRoom.polls.shift();
          broadcastToRoom(activeRoom, { type: 'polls', polls: publicPolls(activeRoom) });
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} started a poll` }, peerId);
          break;
        }

        case 'poll-vote': {
          if (!activeRoom || !selfPeer) return;
          const poll = activeRoom.polls.find((p) => p.id === msg.pollId);
          const choice = Number(msg.option);
          if (!poll || poll.closed || !Number.isInteger(choice) || !poll.options[choice]) return;
          const already = poll.options[choice].votes.includes(selfPeer.name);
          for (const o of poll.options) o.votes = o.votes.filter((n) => n !== selfPeer.name);
          if (!already) poll.options[choice].votes.push(selfPeer.name);
          broadcastToRoom(activeRoom, { type: 'polls', polls: publicPolls(activeRoom) });
          break;
        }

        case 'poll-close': {
          if (!activeRoom || !selfPeer) return;
          const poll = activeRoom.polls.find((p) => p.id === msg.pollId);
          if (!poll || (!isMod(selfPeer) && poll.by !== selfPeer.name)) return;
          poll.closed = true;
          broadcastToRoom(activeRoom, { type: 'polls', polls: publicPolls(activeRoom) });
          break;
        }

        // -------------------- Shared call notes & decisions --------------------
        case 'notes-update': {
          if (!activeRoom || !selfPeer) return;
          if (!activeRoom.allowChat && !isMod(selfPeer)) return;
          activeRoom.notes = String(msg.text || '').slice(0, 20000);
          activeRoom.notesBy = selfPeer.name;
          broadcastToRoom(activeRoom, { type: 'notes', notes: activeRoom.notes, by: selfPeer.name }, peerId);
          break;
        }

        case 'decision-add': {
          if (!activeRoom || !selfPeer) return;
          if (!activeRoom.allowChat && !isMod(selfPeer)) return;
          const text = String(msg.text || '').trim().slice(0, 280);
          if (!text) return;
          activeRoom.decisions.push({ id: newId(), text, by: selfPeer.name, ts: Date.now() });
          if (activeRoom.decisions.length > 100) activeRoom.decisions.shift();
          broadcastToRoom(activeRoom, { type: 'decisions', decisions: activeRoom.decisions });
          break;
        }

        case 'decision-remove': {
          if (!activeRoom || !selfPeer) return;
          const idx = activeRoom.decisions.findIndex((d) => d.id === msg.id);
          if (idx === -1) return;
          if (!isMod(selfPeer) && activeRoom.decisions[idx].by !== selfPeer.name) return;
          activeRoom.decisions.splice(idx, 1);
          broadcastToRoom(activeRoom, { type: 'decisions', decisions: activeRoom.decisions });
          break;
        }

        // -------------------- Host & co-host controls (server-enforced) --------------------
        case 'room-setting': {
          if (!activeRoom || !isMod(selfPeer)) return;
          const keys = {
            locked: ['locked', 'Room locked', 'Room unlocked'],
            waitingRoom: ['waitingRoom', 'Waiting room on', 'Waiting room off'],
            allowUnmute: ['allowUnmute', 'Participants can unmute', 'Participants can no longer unmute'],
            allowChat: ['allowChat', 'Chat enabled', 'Chat turned off for participants'],
            allowScreenShare: ['allowGuestShare', 'Participants can share screen', 'Screen sharing restricted to hosts'],
            allowMusicJam: ['allowGuestQueue', 'Music Jam open to everyone', 'Music Jam restricted to hosts'],
            allowRecording: ['allowRecording', 'Participants can record', 'Recording is off for participants'],
            allowClipping: ['allowClipping', 'Participants can save clips', 'Clipping is off for participants']
          };
          const def = keys[msg.key];
          if (!def) return;
          const value = Boolean(msg.value);
          activeRoom[def[0]] = value;
          if (msg.key === 'waitingRoom' && !value) {
            // Turning the waiting room off lets everyone who is waiting in.
            for (const w of [...activeRoom.waiting.values()]) { activeRoom.waiting.delete(w.id); w.admit(); }
          }
          if (!value && (msg.key === 'allowRecording' || msg.key === 'allowClipping')) {
            const flag = msg.key === 'allowRecording' ? 'recording' : 'clipReady';
            for (const p of activeRoom.peers.values()) {
              if (isMod(p) || !p[flag]) continue;
              p[flag] = false;
              sendJSON(p.ws, { type: 'force-stop-capture', what: flag, reason: `${selfPeer.name} turned off ${flag === 'recording' ? 'recording' : 'clipping'} for participants.` });
            }
          }
          broadcastToRoom(activeRoom, { type: 'toast', text: value ? def[1] : def[2] });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'admit':
        case 'deny':
        case 'admit-all': {
          if (!activeRoom || !isMod(selfPeer)) return;
          const ids = msg.type === 'admit-all' ? [...activeRoom.waiting.keys()] : [msg.peerId];
          for (const id of ids) {
            const w = activeRoom.waiting.get(id);
            if (!w) continue;
            activeRoom.waiting.delete(id);
            if (msg.type === 'deny') {
              sendJSON(w.ws, { type: 'denied', message: 'The host did not let you in.' });
              setTimeout(() => { try { w.ws.close(4003, 'denied'); } catch {} }, 100);
            } else {
              w.admit();
            }
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'mod-action': {
          if (!activeRoom || !selfPeer) return;
          const target = activeRoom.peers.get(msg.targetId);
          if (!canModerate(selfPeer, target)) return;
          const by = selfPeer.name;
          switch (msg.action) {
            case 'mute':
              target.micOn = false;
              sendJSON(target.ws, { type: 'force-mute', by });
              break;
            case 'cam-off':
              target.camOn = false;
              sendJSON(target.ws, { type: 'force-cam-off', by });
              break;
            case 'stop-share':
              endPresentation(activeRoom, target.id);
              sendJSON(target.ws, { type: 'force-stop-share', by });
              break;
            case 'lower-hand':
              target.handRaised = false;
              target.handRaisedAt = 0;
              sendJSON(target.ws, { type: 'hand-lowered', by });
              break;
            case 'cohost':
              if (!selfPeer.isHost) return;
              target.isCoHost = Boolean(msg.enabled);
              broadcastToRoom(activeRoom, { type: 'toast', text: target.isCoHost ? `${target.name} is now a co-host` : `${target.name} is no longer a co-host` });
              break;
            case 'remove':
              sendJSON(target.ws, { type: 'removed', message: `${by} removed you from the room.` });
              setTimeout(() => { try { target.ws.close(4001, 'removed'); } catch {} }, 100);
              broadcastToRoom(activeRoom, { type: 'toast', text: `${target.name} was removed` }, target.id);
              break;
            default:
              return;
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'spotlight': {
          if (!activeRoom || !isMod(selfPeer)) return;
          const target = msg.targetId ? activeRoom.peers.get(msg.targetId) : null;
          if (msg.targetId && !target) return;
          activeRoom.spotlightId = target ? target.id : null;
          broadcastToRoom(activeRoom, { type: 'toast', text: target ? `Spotlight: ${target.name}` : 'Spotlight cleared' });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'recording': {
          // Recordings stay on the recorder's device. Everyone in the room is told while one is running.
          if (!activeRoom || !selfPeer) return;
          const active = Boolean(msg.active);
          if (active && !activeRoom.allowRecording && !isMod(selfPeer)) {
            sendJSON(ws, { type: 'force-stop-capture', what: 'recording', reason: 'The host has turned off recording for participants.' });
            return;
          }
          if (active === Boolean(selfPeer.recording)) return;
          selfPeer.recording = active;
          broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} ${active ? 'started' : 'stopped'} recording` }, peerId);
          broadcastRoomState(activeRoom);
          break;
        }

        case 'clip-ready': {
          // Someone keeps a rolling replay buffer, which is a kind of recording, so it is announced the same way.
          if (!activeRoom || !selfPeer) return;
          const active = Boolean(msg.active);
          if (active && !activeRoom.allowClipping && !isMod(selfPeer)) {
            sendJSON(ws, { type: 'force-stop-capture', what: 'clipReady', reason: 'The host has turned off clipping for participants.' });
            return;
          }
          if (active === Boolean(selfPeer.clipReady)) return;
          selfPeer.clipReady = active;
          if (active) broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} turned on instant clips` }, peerId);
          broadcastRoomState(activeRoom);
          break;
        }

        case 'set-mode': {
          if (!activeRoom || !isMod(selfPeer) || !ROOM_MODES.includes(msg.mode) || msg.mode === activeRoom.mode) return;
          activeRoom.mode = msg.mode;
          broadcastToRoom(activeRoom, { type: 'toast', text: { call: 'Call mode', movie: 'Movie Night', music: 'Music Jam' }[msg.mode] });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'lower-all-hands': {
          if (!activeRoom || !isMod(selfPeer)) return;
          for (const p of activeRoom.peers.values()) {
            if (p.handRaised) { p.handRaised = false; p.handRaisedAt = 0; sendJSON(p.ws, { type: 'hand-lowered', by: selfPeer.name }); }
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'resync-request': {
          if (!activeRoom || !selfPeer?.isHost) return;
          broadcastToRoom(activeRoom, {
            type: 'resync-now',
            serverTime: Date.now(),
            playback: activeRoom.queuePlayback
          }, peerId);
          broadcastToRoom(activeRoom, { type: 'toast', text: 'Playback resynced' });
          break;
        }

        case 'ptt-state': {
          if (!activeRoom || !selfPeer) return;
          broadcastToRoom(activeRoom, {
            type: 'ptt-state',
            peerId,
            name: selfPeer.name,
            speaking: Boolean(msg.speaking)
          }, peerId);
          break;
        }

        case 'ping': {
          if (selfPeer && typeof msg.lastRtt === 'number') {
            selfPeer.pingMs = Math.round(msg.lastRtt);
          }
          sendJSON(ws, { type: 'pong', t: msg.t, serverTime: Date.now() });
          break;
        }
      }
    });

    ws.on('close', () => {
      if (waitingIn && waitingIn.waiting.has(peerId)) {
        waitingIn.waiting.delete(peerId);
        if (rooms.get(waitingIn.code) === waitingIn) broadcastRoomState(waitingIn);
        waitingIn = null;
      }
      if (!activeRoom || !selfPeer) return;
      if (activeRoom.spotlightId === peerId && !selfPeer.isHost) activeRoom.spotlightId = null;
      if (selfPeer.isHost && activeRoom.hostId !== peerId) return; // superseded by a resumed host
      activeRoom.peers.delete(peerId);
      if (selfPeer.isHost) {
        // Give the host a short grace period to come back (refresh, Wi-Fi blip) before ending the room.
        const room = activeRoom;
        if (room.presenterId === peerId && room.streamMode !== 'idle' && !['youtube', 'cloud-media'].includes(room.streamMode)) {
          room.streamMode = 'idle';
          room.pcmActive = false;
          broadcastToRoom(room, { type: 'stream-stopped' });
        }
        broadcastToRoom(room, { type: 'toast', text: 'Host disconnected — waiting for them to come back…' });
        broadcastRoomState(room);
        if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = setTimeout(() => {
          room.hostGraceTimer = null;
          if (rooms.get(room.code) === room && !room.peers.has(room.hostId)) destroyRoom(room, 'Host ended the session.');
        }, HOST_GRACE);
      } else {
        if (activeRoom.presenterId === peerId) {
          activeRoom.presenterId = activeRoom.hostId;
          activeRoom.streamMode = 'idle';
          broadcastToRoom(activeRoom, { type: 'stream-stopped' });
        }
        broadcastToRoom(activeRoom, { type: 'peer-left', peerId });
        broadcastRoomState(activeRoom);
      }
    });
  });
}

attachSocketHandlers(wssHttp);
if (wssHttps) attachSocketHandlers(wssHttps);

// Heartbeat: a sleeping laptop or a phone that lost Wi-Fi leaves a half-open socket that never fires
// 'close'. Ping every PING_EVERY; a socket that did not pong since the last ping is terminated, which
// fires 'close' → the peer is removed (or the host's grace period starts). Background tabs still pong.
setInterval(() => {
  for (const wss of [wssHttp, wssHttps]) {
    if (!wss) continue;
    for (const ws of wss.clients) {
      if (ws.waveAlive === false) { ws.terminate(); continue; }
      ws.waveAlive = false;
      try { ws.ping(); } catch {}
    }
  }
}, PING_EVERY);

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.peers.size > 0) broadcastRoomState(room);
  }
}, 4000);

// Desktop app: the Tauri shell keeps our stdin open. If the shell exits or crashes, the pipe closes
// and the server goes with it, so no orphan Node process is left behind.
if (process.env.WAVEROOM_EXIT_ON_STDIN_CLOSE === '1') {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
}
process.on('exit', () => tunnel.stop());
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${HTTP_PORT} is already in use. Close the other WaveRoom (or run Stop-WaveRoom.bat) and try again.`);
    if (CLOUD_MODE) process.exit(1);
  }
});

httpServer.listen(HTTP_PORT, '0.0.0.0', async () => {
  tunnel.start({ port: HTTP_PORT });
  if (CLOUD_MODE) {
    console.log(`WaveRoom Cloud running on http://0.0.0.0:${HTTP_PORT}`);
  } else if (process.env.WAVEROOM_DESKTOP === '1') {
    console.log(`WaveRoom desktop server listening on http://127.0.0.1:${HTTP_PORT} (LAN https port ${HTTPS_PORT})`);
  }
});

if (httpsServer) {
  httpsServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[tls] HTTPS port ${HTTPS_PORT} is already in use (another WaveRoom? run Stop-WaveRoom.bat). HTTP on ${HTTP_PORT} keeps working, but LAN guests need HTTPS for camera, mic and screen share.`);
    } else {
      console.error(`[tls] HTTPS server error: ${err.message}`);
    }
    httpsUp = false;
  });

  httpsServer.listen(HTTPS_PORT, '0.0.0.0', async () => {
    httpsUp = true;
    const primaryIp = initialIps[0]?.address || '127.0.0.1';
    const lanHttpsUrl = `https://${primaryIp}:${HTTPS_PORT}`;
    const lanHttpUrl = `http://${primaryIp}:${HTTP_PORT}`;
    console.log('');
    console.log('WaveRoom Studio v6 running');
    console.log(`  Laptop (Host):       https://localhost:${HTTPS_PORT}`);
    console.log(`  Phone / LAN (HTTPS): ${lanHttpsUrl}`);
    console.log(`  Phone Fallback HTTP: ${lanHttpUrl}`);
    console.log('');
    if (process.env.WAVEROOM_DESKTOP !== '1') {
      try {
        console.log(await QRCode.toString(lanHttpsUrl, { type: 'terminal', small: true }));
      } catch {}
    }
  });
}
