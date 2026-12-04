import {
  getRtcConfig,
  enhanceAudioSDP,
  tuneVideoSender,
  createSilentLoopAudioUrl
} from '/transport.js';

const $ = (id) => document.getElementById(id);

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
  suppressSyncEvents: false
};

// -------------------- Subtle Spectrum Visualizer --------------------
function startVisualizerLoop() {
  const canvas = $('visualizerCanvas');
  const ctx = canvas.getContext('2d');
  const freqData = new Uint8Array(64);

  const render = () => {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.clearRect(0, 0, w, h);

    if (state.analyser && state.streamMode !== 'idle') {
      state.analyser.getByteFrequencyData(freqData);
      const bars = 40;
      const gap = 5;
      const totalW = Math.min(w * 0.72, 560);
      const startX = (w - totalW) / 2;
      const barW = Math.max(3, (totalW - gap * (bars - 1)) / bars);

      ctx.fillStyle = 'rgba(59, 130, 246, 0.25)';
      for (let i = 0; i < bars; i++) {
        const val = freqData[i] / 255;
        const barH = Math.max(3, val * h * 0.44);
        const x = startX + i * (barW + gap);
        const y = h - barH - 18;
        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, 2);
        ctx.fill();
      }
    }
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}
startVisualizerLoop();

// -------------------- UI Helpers --------------------
function showToast(text) {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

function spawnReaction(emoji) {
  const box = $('reactionCorner');
  const el = document.createElement('span');
  el.className = 'floating-react';
  el.textContent = emoji;
  el.style.right = `${10 + Math.random() * 70}px`;
  box.appendChild(el);
  setTimeout(() => el.remove(), 2000);
}

function appendChat(name, text, isHost) {
  const box = $('chatMessages');
  const div = document.createElement('div');
  div.className = 'chat-item';
  const strong = document.createElement('strong');
  strong.textContent = isHost ? `${name} (Host)` : name;
  const span = document.createElement('span');
  span.textContent = text;
  div.appendChild(strong);
  div.appendChild(span);
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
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

// -------------------- Connection Mode & LAN Room Discovery --------------------
function setConnectMode(mode) {
  state.connectMode = mode;
  $('modeLanBtn').classList.toggle('active', mode === 'lan');
  $('modeNetBtn').classList.toggle('active', mode === 'remote');
  $('remoteServerField').classList.toggle('hidden', mode === 'lan');

  if (mode === 'lan') {
    $('wifiHintBanner').querySelector('span').textContent =
      'For the best quality and lowest delay, keep everyone on the same Wi-Fi or mobile hotspot.';
  } else {
    $('wifiHintBanner').querySelector('span').textContent =
      'Paste a friend’s remote room URL to connect across networks, or run Go-Online.bat on your PC.';
  }
}

$('modeLanBtn').onclick = () => setConnectMode('lan');
$('modeNetBtn').onclick = () => setConnectMode('remote');

async function loadLiveLanRooms() {
  try {
    const res = await fetch('/api/rooms');
    const data = await res.json();
    const card = $('liveRoomsCard');
    const list = $('liveRoomsList');
    if (!data.rooms || data.rooms.length === 0) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    list.innerHTML = '';
    for (const r of data.rooms) {
      const row = document.createElement('div');
      row.className = 'live-room-row';

      const info = document.createElement('div');
      info.style.minWidth = '0';
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.style.fontSize = '13px';
      title.textContent = `${r.title} (${r.code})`;

      const sub = document.createElement('div');
      sub.style.fontSize = '11.5px';
      sub.style.color = 'var(--text-3)';
      sub.textContent = `${r.count} online · ${r.nowPlaying}`;

      info.appendChild(title);
      info.appendChild(sub);

      const joinBtn = document.createElement('button');
      joinBtn.className = 'btn btn-brand btn-xs';
      joinBtn.textContent = 'Join';
      joinBtn.onclick = () => connectAndEnter('guest', r.code);

      row.appendChild(info);
      row.appendChild(joinBtn);
      list.appendChild(row);
    }
  } catch {}
}

$('refreshRoomsBtn').onclick = () => loadLiveLanRooms();
loadLiveLanRooms();

async function fetchServerInfo(roomCode, chosenIp = '') {
  try {
    const q = new URLSearchParams({ room: roomCode || '' });
    if (chosenIp) q.set('ip', chosenIp);
    const res = await fetch(`/api/server-info?${q.toString()}`);
    const info = await res.json();
    state.lanUrl = info.lanUrl;
    state.lanHttpUrl = info.lanHttpUrl || '';
    $('qrImg').src = info.qrDataUrl;
    $('lanUrlText').textContent = info.lanUrl;
    $('httpFallbackText').textContent = info.lanHttpUrl ? `Phone alt: ${info.lanHttpUrl}` : '';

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
  $('nowPlayingTitle').textContent = nowPlaying.title || 'Audio stream active';
  $('nowPlayingArtist').textContent = nowPlaying.artist || '48 kHz PCM';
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

function updateEffectiveVolume() {
  const effective = state.ducking ? state.volume * 0.35 : state.volume;
  $('remoteVideo').volume = Math.min(1, effective);
  $('cloudMediaPlayer').volume = Math.min(1, effective);
  if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
    try { state.ytPlayer.setVolume(Math.round(Math.min(1, effective) * 100)); } catch {}
  }
  if (state.playerNode) {
    state.playerNode.port.postMessage({ type: 'config', gain: effective });
  }
}

// -------------------- Google Meet–Style Camera & Mic Mesh --------------------
async function toggleMeetMedia(kind) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Camera/Mic requires HTTPS (open the https:// link on port 3443)');
    return;
  }

  const nextCam = kind === 'cam' ? !state.camOn : state.camOn;
  const nextMic = kind === 'mic' ? !state.micOn : state.micOn;

  if (!nextCam && !nextMic) {
    if (state.localCallStream) {
      state.localCallStream.getTracks().forEach((t) => t.stop());
      state.localCallStream = null;
    }
    state.camOn = false;
    state.micOn = false;
  } else {
    try {
      if (!state.localCallStream) {
        state.localCallStream = await navigator.mediaDevices.getUserMedia({
          video: nextCam ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } } : false,
          audio: nextMic ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false
        });
      } else {
        // Add missing track if turning on cam while mic was already on, or vice versa
        if (nextCam && !state.localCallStream.getVideoTracks().length) {
          const vs = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 360 } } });
          state.localCallStream.addTrack(vs.getVideoTracks()[0]);
        }
        if (nextMic && !state.localCallStream.getAudioTracks().length) {
          const as = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
          state.localCallStream.addTrack(as.getAudioTracks()[0]);
        }
        state.localCallStream.getVideoTracks().forEach((t) => { t.enabled = nextCam; });
        state.localCallStream.getAudioTracks().forEach((t) => { t.enabled = nextMic; });
      }
      state.camOn = nextCam;
      state.micOn = nextMic;
    } catch (err) {
      showToast(`Media access error: ${err.message}`);
      return;
    }
  }

  $('toggleMicBtn').classList.toggle('btn-active', state.micOn);
  $('toggleCamBtn').classList.toggle('btn-active', state.camOn);
  wsSend({ type: 'media-presence', camOn: state.camOn, micOn: state.micOn });

  // Renegotiate call connections with all peers
  for (const p of state.peersSnapshot) {
    if (p.id !== state.peerId) {
      await initiateCallPeer(p.id);
    }
  }
  renderMeetStrip();
}

async function initiateCallPeer(targetId) {
  if (state.callPeers.has(targetId)) {
    try { state.callPeers.get(targetId).close(); } catch {}
    state.callPeers.delete(targetId);
  }
  if (!state.localCallStream) return;

  const pc = new RTCPeerConnection(getRtcConfig(state.connectMode === 'lan'));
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

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ type: 'signal', targetId, channel: 'call', signal: { sdp: pc.localDescription } });
}

async function handleCallSignal(fromId, signal) {
  if (signal.sdp && signal.sdp.type === 'offer') {
    if (state.callPeers.has(fromId)) {
      try { state.callPeers.get(fromId).close(); } catch {}
      state.callPeers.delete(fromId);
    }
  }

  let pc = state.callPeers.get(fromId);
  if (!pc) {
    pc = new RTCPeerConnection(getRtcConfig(state.connectMode === 'lan'));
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
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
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

function renderMeetStrip() {
  const strip = $('meetStrip');
  const activePeers = state.peersSnapshot.filter((p) => p.camOn || p.micOn || p.handRaised);
  if (activePeers.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }

  strip.classList.remove('hidden');
  strip.innerHTML = '';
  for (const p of activePeers) {
    const tile = document.createElement('div');
    tile.className = 'meet-tile';

    const stream = p.id === state.peerId ? state.localCallStream : state.remoteCallStreams.get(p.id);
    if (p.camOn && stream && stream.getVideoTracks().length) {
      const v = document.createElement('video');
      v.srcObject = stream;
      v.autoplay = true;
      v.playsInline = true;
      v.muted = (p.id === state.peerId);
      v.play().catch(() => {});
      tile.appendChild(v);
    } else {
      const av = document.createElement('div');
      av.className = 'meet-avatar';
      av.textContent = (p.name || 'U').slice(0, 1).toUpperCase();
      tile.appendChild(av);

      if (stream && p.id !== state.peerId) {
        const a = document.createElement('audio');
        a.srcObject = stream;
        a.autoplay = true;
        a.play().catch(() => {});
        tile.appendChild(a);
      }
    }

    const lbl = document.createElement('div');
    lbl.className = 'meet-label';
    const status = [p.name];
    if (p.handRaised) status.push('[Hand]');
    if (!p.micOn) status.push('[Muted]');
    lbl.textContent = status.join(' ');
    tile.appendChild(lbl);
    strip.appendChild(tile);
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
  $('youtubeStageWrap').classList.add('hidden');
  const cm = $('cloudMediaPlayer');
  cm.pause();
  cm.removeAttribute('src');
  cm.classList.add('hidden');
}

async function playQueueItemOnStage(item, playback) {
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
            if (state.suppressSyncEvents) return;
            if (ev.data === window.YT.PlayerState.PLAYING) {
              wsSend({ type: 'queue-sync', paused: false, positionSec: state.ytPlayer.getCurrentTime() });
            } else if (ev.data === window.YT.PlayerState.PAUSED) {
              wsSend({ type: 'queue-sync', paused: true, positionSec: state.ytPlayer.getCurrentTime() });
            }
          }
        }
      });
    } else if (state.ytReady) {
      state.suppressSyncEvents = true;
      state.ytPlayer.loadVideoById({ videoId: item.videoId, startSeconds: playback?.positionSec || 0 });
      if (playback?.paused) state.ytPlayer.pauseVideo();
      setTimeout(() => { state.suppressSyncEvents = false; }, 600);
    }
  } else if (item.kind === 'upload-audio' || item.kind === 'upload-video') {
    const cm = $('cloudMediaPlayer');
    cm.src = item.mediaUrl;
    if (item.kind === 'upload-audio' || (state.pocketMode && !state.isHost)) {
      $('audioOnlyStage').classList.remove('hidden');
      $('audioStageSpec').textContent = 'Shared Track · Synced';
      cm.classList.add('hidden');
    } else {
      cm.classList.remove('hidden');
    }
    if (playback?.positionSec > 0.5) cm.currentTime = playback.positionSec;
    if (!playback?.paused) {
      cm.play().catch(() => {
        if (!state.isHost) $('enableAudioBtn').classList.remove('hidden');
      });
    }
  }
}

function applyQueueSync(playback) {
  if (!playback) return;
  if (state.streamMode === 'youtube' && state.ytPlayer && state.ytReady) {
    state.suppressSyncEvents = true;
    const cur = state.ytPlayer.getCurrentTime?.() || 0;
    if (Math.abs(cur - playback.positionSec) > 1.5) state.ytPlayer.seekTo(playback.positionSec, true);
    if (playback.paused) state.ytPlayer.pauseVideo();
    else state.ytPlayer.playVideo();
    setTimeout(() => { state.suppressSyncEvents = false; }, 500);
  } else if (state.streamMode === 'cloud-media') {
    const cm = $('cloudMediaPlayer');
    state.suppressSyncEvents = true;
    if (Math.abs(cm.currentTime - playback.positionSec) > 1.2) cm.currentTime = playback.positionSec;
    if (playback.paused) cm.pause();
    else cm.play().catch(() => {});
    setTimeout(() => { state.suppressSyncEvents = false; }, 400);
  }
}

const cmPlayer = $('cloudMediaPlayer');
cmPlayer.onplay = () => { if (!state.suppressSyncEvents && state.streamMode === 'cloud-media') wsSend({ type: 'queue-sync', paused: false, positionSec: cmPlayer.currentTime }); };
cmPlayer.onpause = () => { if (!state.suppressSyncEvents && state.streamMode === 'cloud-media' && !cmPlayer.ended) wsSend({ type: 'queue-sync', paused: true, positionSec: cmPlayer.currentTime }); };
cmPlayer.onseeked = () => { if (!state.suppressSyncEvents && state.streamMode === 'cloud-media') wsSend({ type: 'queue-sync', paused: cmPlayer.paused, positionSec: cmPlayer.currentTime }); };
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
  if (state.broadcastOutPeers.has(viewerId)) {
    try { state.broadcastOutPeers.get(viewerId).close(); } catch {}
    state.broadcastOutPeers.delete(viewerId);
  }
  if (!state.localBroadcastStream) return;

  const pc = new RTCPeerConnection(getRtcConfig(state.connectMode === 'lan'));
  state.broadcastOutPeers.set(viewerId, pc);

  for (const track of state.localBroadcastStream.getTracks()) {
    pc.addTrack(track, state.localBroadcastStream);
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      wsSend({ type: 'signal', targetId: viewerId, channel: 'broadcast', signal: { candidate: e.candidate } });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (state.broadcastOutPeers.get(viewerId) === pc) state.broadcastOutPeers.delete(viewerId);
    }
  };

  const offer = await pc.createOffer();
  offer.sdp = enhanceAudioSDP(offer.sdp, 510000);
  await pc.setLocalDescription(offer);

  await tuneVideoSender(pc, {
    maxBitrateMbps: Number($('qualitySelect')?.value || 12),
    contentHint: $('contentHintSelect')?.value || 'motion'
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

async function startScreenShare(audioOnly = false) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast('Screen sharing requires a desktop browser on https://localhost:3443');
    return;
  }

  stopBroadcastStream(true);
  await ensureAudioPlayerReady().catch(() => {});

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: audioOnly
        ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 5 } }
        : { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48000
      }
    });

    if (audioOnly) {
      stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
      if (!stream.getAudioTracks().length) {
        showToast('Enable "Also share system audio" in the picker');
        return;
      }
    } else if (!stream.getAudioTracks().length) {
      showToast('Sharing video only (system audio was not enabled)');
    }

    state.localBroadcastStream = stream;
    state.streamMode = audioOnly ? 'audio' : 'screen';
    state.presenterId = state.peerId;

    const usePcm = audioOnly || $('pcmBoostToggle').checked;
    let pcmStarted = false;
    if (usePcm && stream.getAudioTracks().length) {
      pcmStarted = await startPcmCapture(stream);
    }

    $('stagePlaceholder').classList.add('hidden');
    $('stopStreamBtn').classList.remove('hidden');

    if (audioOnly) {
      $('audioOnlyStage').classList.remove('hidden');
      $('audioStageSpec').textContent = '48 kHz · 16-bit PCM';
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
        artist: pcmStarted ? '48 kHz PCM' : '510 kbps Opus',
        status: 'Playing'
      }
    });

    if (!audioOnly) await broadcastToAllViewers();
    showToast(audioOnly ? 'Lossless audio live' : 'Screen share live');
  } catch (err) {
    if (err.name !== 'NotAllowedError') showToast(`Share cancelled: ${err.message}`);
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
  if ($('pcmBoostToggle').checked && state.localBroadcastStream.getAudioTracks().length) {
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
  if (signal.sdp && signal.sdp.type === 'offer') {
    teardownBroadcastInPc();
  }

  if (!state.broadcastInPc) {
    const pc = new RTCPeerConnection(getRtcConfig(state.connectMode === 'lan'));
    state.broadcastInPc = pc;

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
    const typeTag = item.kind === 'youtube' ? 'YouTube' : (item.kind === 'request' ? 'Request' : 'Uploaded');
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

function renderRoomState(msg) {
  state.peersSnapshot = msg.peers || [];
  state.queueSnapshot = msg.queue || [];
  state.activeQueueItem = msg.activeQueueItem || null;
  state.presenterId = msg.presenterId || msg.hostId;
  state.allowGuestShare = Boolean(msg.allowGuestShare);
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
      screen: msg.pcmActive ? 'Screen · 48 kHz PCM' : 'Screen · Opus 510k',
      file: msg.pcmActive ? 'File · 48 kHz PCM' : 'File · Opus 510k',
      youtube: 'YouTube Sync',
      'cloud-media': 'Shared Track'
    };
    txt.textContent = labelMap[msg.streamMode] || msg.streamMode;
  }

  const iAmPresenter = state.presenterId === state.peerId;
  if (iAmPresenter && msg.streamMode !== 'idle') {
    $('stopStreamBtn').classList.remove('hidden');
  }

  if (!state.isHost) {
    $('shareScreenBtn').classList.toggle('hidden', !state.allowGuestShare);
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
  $('allowAllDjCheck').checked = Boolean(msg.allowAllDj);
  $('allowGuestShareCheck').checked = Boolean(msg.allowGuestShare);
  $('allowGuestQueueCheck').checked = Boolean(msg.allowGuestQueue);

  // Sort raised hands to top of People list
  const sortedPeers = [...state.peersSnapshot].sort((a, b) => (b.handRaised ? 1 : 0) - (a.handRaised ? 1 : 0));
  const list = $('peerList');
  list.innerHTML = '';
  for (const p of sortedPeers) {
    const row = document.createElement('div');
    row.className = 'peer-row';

    const left = document.createElement('div');
    left.style.minWidth = '0';

    const nameEl = document.createElement('div');
    nameEl.className = 'peer-name';
    nameEl.textContent = `${p.name}${p.id === state.peerId ? ' (You)' : ''}${p.handRaised ? ' · Hand raised' : ''}`;

    const metaEl = document.createElement('div');
    metaEl.className = 'peer-meta';
    const bits = [`${p.pingMs} ms`];
    if (p.isPresenter) bits.push('presenting');
    if (p.pocketMode) bits.push('audio only');
    if (p.lipSyncMs) bits.push(`+${p.lipSyncMs}ms`);
    metaEl.textContent = bits.join(' · ');

    left.appendChild(nameEl);
    left.appendChild(metaEl);
    row.appendChild(left);

    if (state.isHost && !p.isHost) {
      const btn = document.createElement('button');
      const active = p.isDj || msg.allowAllDj;
      btn.className = `btn btn-xs ${active ? 'btn-active' : 'btn-secondary'}`;
      btn.textContent = active ? 'Control on' : 'Allow control';
      btn.onclick = () => wsSend({ type: 'toggle-dj', targetId: p.id, enabled: !p.isDj });
      row.appendChild(btn);
    } else {
      const tag = document.createElement('span');
      tag.className = 'role-tag';
      tag.textContent = p.isHost ? 'Host' : (p.isDj || msg.allowAllDj ? 'Control' : 'Guest');
      row.appendChild(tag);
    }
    list.appendChild(row);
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
}

function leaveRoom() {
  state.intentionalLeave = true;
  clearSession();
  try { if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify({ type: 'leave' })); } catch {}
  releaseMedia();
}

// Page is going away (refresh, close, navigate, iframe removed): release devices. A refresh keeps the
// session in sessionStorage, so the next load rejoins; a deliberate leave cleared it already.
window.addEventListener('pagehide', () => {
  state.intentionalLeave = true;
  releaseMedia();
  try { if (state.ws) state.ws.close(1001, 'pagehide'); } catch {}
});
window.addEventListener('online', () => {
  if (state.reconnectTimer && !state.intentionalLeave) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    connectAndEnter(state.mode, state.roomCode);
  }
});

function connectAndEnter(mode, roomCode = '') {
  if (state.connectMode === 'remote' && mode === 'guest') {
    const remoteRaw = ($('remoteHostInput').value || '').trim();
    if (remoteRaw && /^https?:\/\//i.test(remoteRaw)) {
      try {
        const targetUrl = new URL(remoteRaw);
        if (targetUrl.origin !== window.location.origin) {
          if (roomCode && !targetUrl.searchParams.get('room')) {
            targetUrl.searchParams.set('room', roomCode);
          }
          window.location.href = targetUrl.toString();
          return;
        }
      } catch {}
    }
  }

  state.mode = mode;
  state.intentionalLeave = false;
  state.displayName = ($('nameInput').value || '').trim() || (mode === 'host' ? 'Host' : 'Guest');

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  if (state.ws && state.ws.readyState <= WebSocket.OPEN) { state.ws.onclose = null; try { state.ws.close(); } catch {} }
  const ws = new WebSocket(`${proto}://${location.host}`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.onopen = () => {
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    const saved = readSession();
    const resumeKey = mode === 'host' && saved && saved.code === (state.roomCode || roomCode) ? saved.hostKey : undefined;
    if (mode === 'host') wsSend({ type: 'create-room', name: state.displayName, roomCode: state.roomCode || roomCode, resumeKey });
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
        state.roomCode = msg.roomCode;
        reconnectAttempt = 0;
        writeSession({ mode: 'host', code: msg.roomCode, hostKey: msg.hostKey, name: state.displayName });
        setLinkBanner(null);
        if (msg.resumed && !$('roomView').classList.contains('hidden')) { showToast('Reconnected'); break; }
        enterRoomUI();
        break;
      case 'room-joined':
        state.isHost = false;
        state.roomCode = msg.roomCode;
        state.hostId = msg.hostId;
        reconnectAttempt = 0;
        writeSession({ mode: 'guest', code: msg.roomCode, name: state.displayName });
        setLinkBanner(null);
        if (!$('roomView').classList.contains('hidden')) { showToast('Reconnected'); break; }
        enterRoomUI();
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
        showToast(`${msg.name} joined`);
        if (state.localBroadcastStream && state.streamMode !== 'audio') {
          await createBroadcastPeer(msg.peerId);
        }
        if (state.localCallStream) {
          await initiateCallPeer(msg.peerId);
        }
        break;
      case 'peer-needs-stream':
        if (state.localBroadcastStream && state.streamMode !== 'audio') {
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
            await pc.setRemoteDescription(new RTCSessionDescription(msg.signal.sdp));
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
        if (state.micOn) {
          await toggleMeetMedia('mic');
          showToast('Host muted your microphone');
        }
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
        appendChat(msg.fromName, msg.text, msg.isHost);
        break;
      case 'toast':
        showToast(msg.text);
        break;
      case 'host-left':
        state.intentionalLeave = true;
        clearSession();
        showToast(msg.message);
        releaseMedia();
        setTimeout(() => location.reload(), 1500);
        break;
      case 'error':
        state.intentionalLeave = true;
        clearSession();
        showToast(msg.message);
        setLinkBanner(null);
        ws.close();
        break;
      case 'pong':
        state.lastRtt = Date.now() - msg.t;
        $('pingPill').textContent = `${state.lastRtt} ms`;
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

function enterRoomUI() {
  $('landingView').classList.add('hidden');
  $('roomView').classList.remove('hidden');
  $('roomCodeDisplay').textContent = state.roomCode;
  fetchServerInfo(state.roomCode);

  if (state.isHost) {
    $('hostAppStrip').classList.remove('hidden');
    $('shareLosslessBtn').classList.remove('hidden');
    $('localMovieLabel').classList.remove('hidden');
    $('hostQualityGroup').classList.remove('hidden');
    $('hostPermissionsBox').classList.remove('hidden');
    $('allowGuestQueueWrap').classList.remove('hidden');
  } else {
    $('hostWinTip').classList.add('hidden');
    $('guestAudioGroup').classList.remove('hidden');
    $('pocketModeBtn').classList.remove('hidden');
  }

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
$('createRoomBtn').onclick = () => connectAndEnter('host');
$('joinRoomBtn').onclick = () => {
  const code = ($('roomCodeInput').value || '').trim().toUpperCase();
  if (!code && state.connectMode === 'lan') return showToast('Enter a room code');
  connectAndEnter('guest', code);
};

$('roomCodeInput').onkeydown = (e) => { if (e.key === 'Enter') $('joinRoomBtn').click(); };
$('ipSelect').onchange = (e) => fetchServerInfo(state.roomCode, e.target.value);

document.querySelectorAll('[data-launch-app]').forEach((btn) => {
  btn.onclick = () => wsSend({ type: 'launch-host-app', appKey: btn.dataset.launchApp });
});

$('toggleMicBtn').onclick = () => toggleMeetMedia('mic');
$('toggleCamBtn').onclick = () => toggleMeetMedia('cam');
$('raiseHandBtn').onclick = () => {
  state.handRaised = !state.handRaised;
  $('raiseHandBtn').classList.toggle('btn-active', state.handRaised);
  wsSend({ type: 'raise-hand', raised: state.handRaised });
};
$('muteAllBtn').onclick = () => wsSend({ type: 'mute-all' });

$('shareScreenBtn').onclick = () => startScreenShare(false);
$('shareLosslessBtn').onclick = () => startScreenShare(true);
$('stopStreamBtn').onclick = () => stopBroadcastStream(true);

$('movieFileInput').onchange = (e) => {
  const file = e.target.files?.[0];
  if (file) startLocalMovieFile(file);
  e.target.value = '';
};

$('qualitySelect').onchange = async () => {
  for (const pc of state.broadcastOutPeers.values()) {
    await tuneVideoSender(pc, {
      maxBitrateMbps: Number($('qualitySelect').value),
      contentHint: $('contentHintSelect').value
    });
  }
  showToast(`Bitrate set to ${$('qualitySelect').value} Mbps`);
};

$('contentHintSelect').onchange = async () => {
  for (const pc of state.broadcastOutPeers.values()) {
    await tuneVideoSender(pc, {
      maxBitrateMbps: Number($('qualitySelect').value),
      contentHint: $('contentHintSelect').value
    });
  }
};

$('resyncBtn').onclick = () => wsSend({ type: 'resync-request' });
$('allowAllDjCheck').onchange = (e) => wsSend({ type: 'toggle-dj', targetId: 'ALL', enabled: e.target.checked });
$('allowGuestShareCheck').onchange = (e) => wsSend({ type: 'toggle-guest-share', enabled: e.target.checked });
$('allowGuestQueueCheck').onchange = (e) => wsSend({ type: 'toggle-guest-queue', enabled: e.target.checked });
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
    const res = await fetch(`/api/rooms/${encodeURIComponent(state.roomCode)}/upload`, {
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

$('volumeSlider').oninput = (e) => {
  state.volume = Number(e.target.value) / 100;
  updateEffectiveVolume();
};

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

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (e.code === 'Space' && !state.isHost && state.roomCode && !e.repeat) {
    e.preventDefault();
    startPttVoice();
  } else if ((e.key === 'f' || e.key === 'F') && state.roomCode) {
    $('fullscreenBtn').click();
  } else if ((e.key === 'm' || e.key === 'M') && state.roomCode) {
    $('toggleMicBtn').click();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && state.pttActive) {
    e.preventDefault();
    stopPttVoice();
  }
});

document.querySelectorAll('[data-media]').forEach((btn) => {
  btn.onclick = () => wsSend({ type: 'media-control', action: btn.dataset.media, source: 'remote' });
});

function setSidebarTab(tab) {
  $('tabQueueBtn').classList.toggle('active', tab === 'queue');
  $('tabPeersBtn').classList.toggle('active', tab === 'peers');
  $('tabChatBtn').classList.toggle('active', tab === 'chat');
  $('queuePanel').classList.toggle('hidden', tab !== 'queue');
  $('peersPanel').classList.toggle('hidden', tab !== 'peers');
  $('chatPanel').classList.toggle('hidden', tab !== 'chat');
}
$('tabQueueBtn').onclick = () => setSidebarTab('queue');
$('tabPeersBtn').onclick = () => setSidebarTab('peers');
$('tabChatBtn').onclick = () => setSidebarTab('chat');

$('sidebarToggleBtn').onclick = () => $('workspaceGrid').classList.toggle('sidebar-collapsed');

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  wsSend({ type: 'chat', text });
  input.value = '';
};

const copyJoinLink = async () => {
  const link = state.lanUrl || window.location.href;
  try {
    await navigator.clipboard.writeText(link);
    showToast('Room link copied');
  } catch {
    showToast(link);
  }
};
$('copyLinkBtn').onclick = copyJoinLink;
$('roomCodeChip').onclick = copyJoinLink;

$('fullscreenBtn').onclick = () => {
  const box = $('cinemaBox');
  if (!document.fullscreenElement) box.requestFullscreen?.().catch(() => {});
  else document.exitFullscreen?.().catch(() => {});
};

$('leaveBtn').onclick = () => {
  leaveRoom();
  setTimeout(() => location.reload(), 120); // let the 'leave' frame flush
};

const urlParams = new URLSearchParams(window.location.search);
const presetRoom = urlParams.get('room');
const resumable = readSession();
if (resumable && resumable.code && Date.now() - (resumable.at || 0) < 6 * 60 * 60 * 1000 &&
    (!presetRoom || presetRoom.toUpperCase() === resumable.code)) {
  // Refresh survival: rejoin the same room as the same role.
  $('nameInput').value = resumable.name || '';
  $('roomCodeInput').value = resumable.code;
  state.roomCode = resumable.code;
  setLinkBanner('Rejoining room ' + resumable.code + '…');
  connectAndEnter(resumable.mode === 'host' ? 'host' : 'guest', resumable.code);
} else if (presetRoom) {
  $('roomCodeInput').value = presetRoom.toUpperCase();
  $('nameInput').focus();
}

// -------------------- PWA Install --------------------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

let deferredInstallPrompt = null;
const installBtns = [$('installAppBtnLanding'), $('installAppBtnTop')].filter(Boolean);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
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
