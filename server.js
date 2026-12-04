'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');
const mediaBridge = require('./media-bridge');

const HTTPS_PORT = Number(process.env.PORT || 3443);
const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const CLOUD_MODE = String(process.env.CLOUD_MODE || 'false').toLowerCase() === 'true';

const CERTS_DIR = path.join(__dirname, 'certs');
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

function ensureCerts(lanIps) {
  if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });
  const ipList = lanIps.map((x) => x.address);
  const stampPath = path.join(CERTS_DIR, 'ips.txt');
  const currentStamp = ipList.join(',');
  const savedStamp = fs.existsSync(stampPath) ? fs.readFileSync(stampPath, 'utf8').trim() : '';

  if (fs.existsSync(KEY_PATH) && fs.existsSync(CERT_PATH) && savedStamp === currentStamp) {
    return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) };
  }

  try {
    const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', ...ipList.map((ip) => `IP:${ip}`)].join(',');
    execSync(
      `openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 ` +
      `-keyout "${KEY_PATH}" -out "${CERT_PATH}" ` +
      `-subj "/CN=WaveRoom Local" -addext "subjectAltName=${sanEntries}"`,
      { stdio: 'ignore' }
    );
    fs.writeFileSync(stampPath, currentStamp);
    return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) };
  } catch {
    const altNames = [
      { type: 2, value: 'localhost' },
      { type: 7, ip: '127.0.0.1' },
      ...ipList.map((ip) => ({ type: 7, ip }))
    ];
    const pems = selfsigned.generate(
      [{ name: 'commonName', value: 'WaveRoom Local' }],
      { days: 365, keySize: 2048, algorithm: 'sha256', extensions: [{ name: 'subjectAltName', altNames }] }
    );
    fs.writeFileSync(KEY_PATH, pems.private);
    fs.writeFileSync(CERT_PATH, pems.cert);
    fs.writeFileSync(stampPath, currentStamp);
    return { key: pems.private, cert: pems.cert };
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
      nowPlaying: room.nowPlaying?.title || 'Standby'
    });
  }
  res.json({ rooms: list });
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

  let qrDataUrl = '';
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
    httpPort: HTTP_PORT,
    lanUrl: lanHttpsUrl,
    lanHttpUrl,
    qrDataUrl,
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
const httpServer = http.createServer(app);
const wssHttp = new WebSocketServer({ server: httpServer, maxPayload: 4 * 1024 * 1024 });

let wssHttps = null;
if (!CLOUD_MODE) {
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

function broadcastRoomState(room) {
  const peersList = [];
  for (const peer of room.peers.values()) {
    peersList.push({
      id: peer.id,
      name: peer.name,
      isHost: peer.isHost,
      isDj: peer.isDj,
      isPresenter: peer.id === room.presenterId,
      camOn: peer.camOn,
      micOn: peer.micOn,
      handRaised: peer.handRaised,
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
    streamMode: room.streamMode,
    pcmActive: room.pcmActive,
    sampleRate: room.sampleRate,
    nowPlaying: room.nowPlaying,
    activeQueueItem: room.activeQueueItem,
    queuePlayback: room.queuePlayback,
    queue: room.queue,
    peers: peersList
  };
  for (const peer of room.peers.values()) sendJSON(peer.ws, payload);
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
  } else if (item.kind === 'upload-audio' || item.kind === 'upload-video') {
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
  wssInstance.on('connection', (ws) => {
    const peerId = crypto.randomBytes(6).toString('hex');
    let activeRoom = null;
    let selfPeer = null;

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
            existing.peers.delete(existing.hostId);
            if (existing.presenterId === existing.hostId) {
              existing.presenterId = peerId;
              if (existing.streamMode === 'screen' || existing.streamMode === 'file' || existing.streamMode === 'pcm') {
                existing.streamMode = 'idle';
                existing.pcmActive = false;
                broadcastToRoom(existing, { type: 'stream-stopped' });
              }
            }
            existing.hostId = peerId;
            selfPeer = {
              id: peerId, name: (msg.name || (old && old.name) || 'Host').slice(0, 24), isHost: true, isDj: true,
              camOn: false, micOn: false, handRaised: false, pingMs: 0, pocketMode: false, lipSyncMs: 0, ws
            };
            existing.peers.set(peerId, selfPeer);
            activeRoom = existing;
            sendJSON(ws, { type: 'room-created', roomCode: existing.code, peerId, hostKey: existing.hostKey, resumed: true });
            broadcastToRoom(existing, { type: 'toast', text: 'Host reconnected' }, peerId);
            broadcastRoomState(existing);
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
            streamMode: 'idle',
            pcmActive: false,
            sampleRate: 48000,
            nowPlaying: { title: 'Ready', artist: 'Share screen, audio, or queue a track', status: 'Paused' },
            activeQueueItem: null,
            queuePlayback: { paused: true, positionSec: 0, updatedAt: Date.now() },
            queue: [],
            peers: new Map()
          };
          selfPeer = {
            id: peerId,
            name: hostName,
            isHost: true,
            isDj: true,
            camOn: false,
            micOn: false,
            handRaised: false,
            pingMs: 0,
            pocketMode: false,
            lipSyncMs: 0,
            ws
          };
          room.peers.set(peerId, selfPeer);
          rooms.set(code, room);
          activeRoom = room;

          sendJSON(ws, { type: 'room-created', roomCode: code, peerId, hostKey: room.hostKey });
          broadcastRoomState(room);
          break;
        }

        case 'join-room': {
          const code = (msg.roomCode || '').toUpperCase().trim();
          const room = rooms.get(code);
          if (!room) {
            sendJSON(ws, { type: 'error', message: `Room ${code} was not found.` });
            return;
          }
          selfPeer = {
            id: peerId,
            name: (msg.name || `Guest-${peerId.slice(0, 3).toUpperCase()}`).slice(0, 24),
            isHost: false,
            isDj: false,
            camOn: false,
            micOn: false,
            handRaised: false,
            pingMs: 0,
            pocketMode: false,
            lipSyncMs: 0,
            ws
          };
          room.peers.set(peerId, selfPeer);
          activeRoom = room;

          sendJSON(ws, { type: 'room-joined', roomCode: code, peerId, hostId: room.hostId });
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
          broadcastToRoom(room, { type: 'peer-joined', peerId, name: selfPeer.name }, peerId);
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
          const canPresent = selfPeer.isHost || activeRoom.allowGuestShare || selfPeer.isDj;
          if (!canPresent) return;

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
          if (typeof msg.micOn === 'boolean') selfPeer.micOn = msg.micOn;
          broadcastRoomState(activeRoom);
          break;
        }

        case 'raise-hand': {
          if (!activeRoom || !selfPeer) return;
          selfPeer.handRaised = Boolean(msg.raised);
          if (selfPeer.handRaised) {
            broadcastToRoom(activeRoom, { type: 'toast', text: `${selfPeer.name} raised hand` });
          }
          broadcastRoomState(activeRoom);
          break;
        }

        case 'mute-all': {
          if (!activeRoom || !selfPeer?.isHost) return;
          for (const peer of activeRoom.peers.values()) {
            if (!peer.isHost) {
              peer.micOn = false;
              sendJSON(peer.ws, { type: 'force-mute' });
            }
          }
          broadcastToRoom(activeRoom, { type: 'toast', text: 'Host muted all microphones' });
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
          if (!activeRoom || !selfPeer?.isHost) return;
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
          if (!selfPeer.isHost && !activeRoom.allowGuestQueue) {
            sendJSON(ws, { type: 'toast', text: 'Host has locked the queue' });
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
          const allowed = selfPeer.isHost || selfPeer.isDj || activeRoom.allowAllDj;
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
          if (!selfPeer.isHost && item.addedBy !== selfPeer.name) return;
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
          if (!allowed) return;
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
          if (!activeRoom || !selfPeer?.isHost) return;
          activeRoom.allowGuestQueue = Boolean(msg.enabled);
          broadcastToRoom(activeRoom, {
            type: 'toast',
            text: activeRoom.allowGuestQueue ? 'Open queue enabled' : 'Queue locked to host'
          });
          broadcastRoomState(activeRoom);
          break;
        }

        case 'toggle-dj': {
          if (!activeRoom || !selfPeer?.isHost) return;
          if (msg.targetId === 'ALL') {
            activeRoom.allowAllDj = Boolean(msg.enabled);
            broadcastToRoom(activeRoom, {
              type: 'toast',
              text: activeRoom.allowAllDj ? 'Headset controls enabled for all' : 'Headset controls restricted'
            });
          } else {
            const target = activeRoom.peers.get(msg.targetId);
            if (target && !target.isHost) {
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
          const text = String(msg.text || '').trim().slice(0, 240);
          if (!text) return;
          broadcastToRoom(activeRoom, {
            type: 'chat',
            fromId: peerId,
            fromName: selfPeer.name,
            isHost: selfPeer.isHost,
            text,
            ts: Date.now()
          });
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
          sendJSON(ws, { type: 'pong', t: msg.t });
          break;
        }
      }
    });

    ws.on('close', () => {
      if (!activeRoom || !selfPeer) return;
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

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${HTTP_PORT} is already in use. Run Stop-WaveRoom.bat first.`);
    if (CLOUD_MODE) process.exit(1);
  }
});

httpServer.listen(HTTP_PORT, '0.0.0.0', async () => {
  if (CLOUD_MODE) {
    console.log(`WaveRoom Cloud running on http://0.0.0.0:${HTTP_PORT}`);
  }
});

if (httpsServer) {
  httpsServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${HTTPS_PORT} is already in use. Run Stop-WaveRoom.bat first.`);
      process.exit(1);
    }
  });

  httpsServer.listen(HTTPS_PORT, '0.0.0.0', async () => {
    const primaryIp = initialIps[0]?.address || '127.0.0.1';
    const lanHttpsUrl = `https://${primaryIp}:${HTTPS_PORT}`;
    const lanHttpUrl = `http://${primaryIp}:${HTTP_PORT}`;
    console.log('');
    console.log('WaveRoom Studio v6 running');
    console.log(`  Laptop (Host):       https://localhost:${HTTPS_PORT}`);
    console.log(`  Phone / LAN (HTTPS): ${lanHttpsUrl}`);
    console.log(`  Phone Fallback HTTP: ${lanHttpUrl}`);
    console.log('');
    try {
      console.log(await QRCode.toString(lanHttpsUrl, { type: 'terminal', small: true }));
    } catch {}
  });
}
