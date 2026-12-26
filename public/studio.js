// The desktop-grade layer on top of the room client: Lounge, Vault, settings, share picker, update screen, dock behaviour.
// app.js owns the call itself. This file only listens to it and calls what it exports.
import {
  $, state, prefs, savePrefs, desktop, platform, on, showToast, api, net, visual, isMod, btn, saveBlob, wakeVisualizer,
  showView, openInvite, closePopovers, toggleMeetMedia, queueLocalFile, loadIceConfig, samplePaths, repairAll,
  scheduleProfile, populateDeviceSelects, shortcutLabel, clock
} from '/app.js';
import { listMedia, onLibraryChange, removeMedia, renameMedia, mediaBlob, trimMedia } from '/library.js';
import { clipState, clipsSupported, pauseRecording, recording, saveClip, setClipBuffer, setClipWindow, toggleRecording } from '/recorder.js';
import { refresh as turntable } from '/turntable.js';
import { CLIP_WINDOWS } from '/lib/clip-buffer.js';
import { DEFAULT_SHORTCUTS, matchesShortcut, shortcutFromEvent } from '/lib/keycaps.js';
import { parseInvite } from '/lib/invite.js';

const pad = (n) => String(Math.floor(n)).padStart(2, '0');
const clockText = (ms) => { const s = Math.floor(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}:${pad((s / 60) % 60)}:${pad(s % 60)}` : `${pad(s / 60)}:${pad(s % 60)}`; };
const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const inRoom = () => Boolean(state.roomCode) && !$('roomView').classList.contains('hidden');

/** h('div', { class: 'x', onclick }, 'text', node) */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el[k] = v;
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k === 'className' ? 'class' : k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

// -------------------- Dialogs --------------------
function sheet({ title, cls = '', body, onClose }) {
  const close = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close' }, '✕');
  const el = h('dialog', { class: `sheet ${cls}`, 'aria-label': title }, h('div', { class: 'sheet-head' }, h('h2', {}, title), close), h('div', { class: 'sheet-body' }, body));
  close.onclick = () => el.close();
  el.addEventListener('pointerdown', (e) => { if (e.target === el) el.close(); });
  el.addEventListener('close', () => { onClose?.(); el.remove(); });
  $('sheetRoot').append(el);
  el.showModal();
  return el;
}

// -------------------- App info (desktop only) --------------------
let app = null;
let update = { status: 'unsupported', version: '', reason: 'The web version is always current.' };
const setting = async (patch) => { app = await desktop.invoke('settings:set', patch); return app; };
const shortcuts = () => app?.settings.shortcuts || DEFAULT_SHORTCUTS;

// -------------------- Lounge --------------------
const initials = (name) => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase() || '?';
const showInitials = () => { $('nameAvatar').textContent = initials($('nameInput').value); };
$('nameInput').addEventListener('input', showInitials);
on('view', showInitials);
showInitials();
$('vaultBtn').onclick = $('vaultAllBtn').onclick = () => openVault();
$('settingsBtn').onclick = $('roomSettingsBtn').onclick = () => openSettings('audio');

function mediaCard(item, compact = false) {
  const thumb = h('button', { class: 'media-thumb', type: 'button', 'aria-label': `Play ${item.title}`, onclick: () => openPlayer(item) },
    item.thumbnail ? h('img', { src: item.thumbnail, alt: '', loading: 'lazy' }) : h('span', { class: 'media-blank' }),
    h('span', { class: 'media-time' }, clockText(item.durationMs)), h('span', { class: `media-kind ${item.kind}` }, item.kind === 'clip' ? 'Clip' : 'Recording'));
  const when = new Date(item.createdAt).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const card = h('article', { class: 'media-card' }, thumb, h('div', { class: 'media-text' }, h('strong', { title: item.title }, item.title), h('small', {}, `${when} · ${sizeText(item.size)}`)));
  if (!compact) {
    card.append(h('div', { class: 'media-actions' },
      btn('Trim', 'btn-secondary btn-sm media-trim', () => openPlayer(item, true)),
      overflowMenu(item.title, [
        ['Rename', () => renameDialog(item)],
        desktop ? ['Show in folder', () => desktop.invoke('library:reveal', item.id)] : ['Download', () => download(item)],
        inRoom() ? ['Share to room', () => shareToRoom(item)] : null,
        ['Delete', () => deleteDialog(item), 'danger']
      ])
    ));
  }
  return card;
}
/** The ⋮ button and its menu. Closes on a choice, Escape, or a click anywhere else. */
function overflowMenu(name, entries) {
  const more = h('button', { class: 'icon-btn media-more', type: 'button', 'aria-label': `More actions for ${name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: 'More' }, '⋮');
  const menu = h('div', { class: 'card-menu hidden', role: 'menu' }, entries.filter(Boolean).map(([label, run, cls]) =>
    h('button', { class: `menu-item ${cls || ''}`, type: 'button', role: 'menuitem', onclick: () => { close(); run(); } }, label)));
  const box = h('div', { class: 'media-overflow' }, more, menu);
  const outside = (e) => { if (!box.contains(e.target)) close(); };
  function close() {
    menu.classList.add('hidden');
    more.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
  }
  more.onclick = () => {
    if (!menu.classList.contains('hidden')) { close(); return; }
    menu.classList.remove('hidden');
    more.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    menu.querySelector('button').focus();
  };
  box.onkeydown = (e) => {
    if (menu.classList.contains('hidden')) return;
    const items = [...menu.children];
    if (e.key === 'Escape') { close(); more.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') items[(items.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  box.addEventListener('focusout', (e) => { if (e.relatedTarget && !box.contains(e.relatedTarget)) close(); });
  return box;
}
const download = async (item) => saveBlob(`${item.title}.${/mp4/.test(item.mime) ? 'mp4' : 'webm'}`, await mediaBlob(item));

let vaultFilter = 'all';
async function refreshLibrary() {
  const items = await listMedia();
  $('recentStrip').replaceChildren(...items.slice(0, 6).map((i) => mediaCard(i, true)));
  $('recentEmpty').classList.toggle('hidden', items.length > 0);
  const shown = items.filter((i) => vaultFilter === 'all' || i.kind === vaultFilter);
  $('vaultGrid').replaceChildren(...(shown.length ? shown.map((i) => mediaCard(i)) : [h('p', { class: 'empty-line' }, items.length ? 'Nothing of this kind yet.' : 'Nothing saved yet. Record a room or save a clip and it shows up here.')]));
  const here = items.filter((i) => i.room === state.roomCode).slice(0, 20);
  $('clipList').replaceChildren(...here.map((i) => mediaCard(i)));
  $('clipCount').textContent = String(here.length);
  $('clipCount').classList.toggle('hidden', !here.length);
}
onLibraryChange(refreshLibrary);
document.querySelectorAll('#vaultFilter [data-filter]').forEach((b) => {
  b.onclick = () => {
    vaultFilter = b.dataset.filter;
    document.querySelectorAll('#vaultFilter [data-filter]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    refreshLibrary();
  };
});
function openVault() {
  $('vaultWhere').textContent = app ? `Saved in ${app.settings.libraryDir}` : 'Saved in this browser, on this device only.';
  $('vaultFolderBtn').classList.toggle('hidden', !desktop);
  showView('vaultView');
  refreshLibrary();
}
$('vaultBackBtn').onclick = () => showView('landingView');
$('vaultFolderBtn').onclick = async () => { app = await desktop.invoke('settings:chooseFolder'); openVault(); };

function renameDialog(item) {
  const input = h('input', { class: 'input', type: 'text', maxlength: '120', value: item.title });
  const form = h('form', { onsubmit: async (e) => { e.preventDefault(); await renameMedia(item, input.value); dlg.close(); } }, input, h('div', { class: 'sheet-actions' }, h('button', { class: 'btn btn-brand btn-sm', type: 'submit' }, 'Rename')));
  const dlg = sheet({ title: 'Rename', cls: 'small', body: form });
  input.select();
}
function deleteDialog(item) {
  const dlg = sheet({
    title: 'Delete this file?', cls: 'small',
    body: [h('p', { class: 'sheet-text' }, desktop ? `“${item.title}” moves to the trash.` : `“${item.title}” is removed from this browser for good.`),
      h('div', { class: 'sheet-actions' }, btn('Keep it', 'btn-ghost btn-sm', () => dlg.close()), btn('Delete', 'btn-danger btn-sm', async () => { await removeMedia(item); dlg.close(); }))]
  });
}

async function shareToRoom(item) {
  if (!inRoom()) return;
  if (item.size > 250 * 1024 * 1024) { showToast('That file is too big to share here. Trim it first.'); return; }
  showToast('Sharing to the room…');
  try {
    const ext = /mp4/.test(item.mime) ? 'mp4' : 'webm';
    const res = await fetch(api(`/api/rooms/${encodeURIComponent(state.roomCode)}/upload`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(`${item.title}.${ext}`), 'X-Sender-Name': encodeURIComponent(state.displayName || 'Guest') },
      body: await mediaBlob(item)
    });
    const data = await res.json();
    showToast(data.ok ? 'Added to the room’s queue' : data.error || 'Sharing failed');
  } catch { showToast('Sharing failed'); }
}

// -------------------- Player with trim handles --------------------
async function peaksOf(item, count) {
  if (item.size > 120e6) return null; // decoding hours of audio just for a picture isn't worth the memory
  const ctx = new OfflineAudioContext(1, 1, 8000);
  const audio = await ctx.decodeAudioData(await (await mediaBlob(item)).arrayBuffer());
  const data = audio.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / count));
  return Array.from({ length: count }, (_, i) => { let max = 0; for (let j = i * step; j < (i + 1) * step; j += 4) max = Math.max(max, Math.abs(data[j] || 0)); return max; });
}
function openPlayer(item, trimming = false) {
  const video = h('video', { src: item.url, playsinline: true, class: 'player-video', crossorigin: desktop ? 'anonymous' : null });
  const wave = h('canvas', { width: 880, height: 72 });
  const range = h('div', { class: 'trim-range' });
  const head = h('div', { class: 'trim-head' });
  const handle = (label) => h('div', { class: 'trim-handle', role: 'slider', tabindex: '0', 'aria-label': label });
  const [left, right] = [handle('Start'), handle('End')];
  const line = h('div', { class: `timeline${trimming ? ' trimming' : ''}` }, wave, range, head, left, right);
  const time = h('span', { class: 'player-time' }, '00:00');
  const play = btn('Play', 'btn-primary btn-sm', () => { if (video.paused) video.play(); else video.pause(); });
  const mute = btn('Mute', 'btn-secondary btn-sm player-mute', () => { video.muted = !video.muted; });
  mute.setAttribute('aria-pressed', 'false');
  const save = btn('Save as new clip', 'btn-brand btn-sm', async () => {
    save.disabled = true;
    video.pause();
    try {
      const made = await trimMedia(item, from, to, (p) => { save.textContent = `Saving ${Math.round(p * 100)} %`; });
      dlg.close();
      savedToast(made);
    } catch (err) { showToast(err.message); save.disabled = false; save.textContent = 'Save as new clip'; }
  });
  let length = item.durationMs / 1000;
  let from = 0;
  let to = length;
  let peaks = null;
  let raf = 0;
  const layout = () => {
    const pct = (t) => `${(t / (length || 1)) * 100}%`;
    left.style.left = range.style.left = pct(from);
    right.style.left = pct(to);
    range.style.width = pct(to - from);
    left.setAttribute('aria-valuetext', clockText(from * 1000));
    right.setAttribute('aria-valuetext', clockText(to * 1000));
    head.style.left = pct(video.currentTime);
    time.textContent = line.classList.contains('trimming') ? `${clockText(from * 1000)} to ${clockText(to * 1000)} · ${(to - from).toFixed(1)} s` : `${clockText(video.currentTime * 1000)} / ${clockText(length * 1000)}`;
  };
  const drawWave = () => {
    const ctx = wave.getContext('2d');
    ctx.clearRect(0, 0, wave.width, wave.height);
    ctx.fillStyle = 'rgba(241, 242, 245, 0.3)';
    const n = peaks ? peaks.length : 220;
    for (let i = 0; i < n; i++) {
      const bar = Math.max(2, (peaks ? peaks[i] : 0) * (wave.height - 12));
      ctx.fillRect(i * (wave.width / n), (wave.height - bar) / 2, 2, bar);
    }
  };
  const follow = () => {
    if (line.classList.contains('trimming') && video.currentTime >= to) { video.pause(); video.currentTime = from; }
    layout();
    raf = video.paused ? 0 : requestAnimationFrame(follow);
  };
  video.onloadedmetadata = () => { if (Number.isFinite(video.duration)) { if (to === length) to = video.duration; length = video.duration; } layout(); };
  video.onplay = () => { play.textContent = 'Pause'; if (!raf) follow(); };
  video.onpause = () => { play.textContent = 'Play'; };
  video.onvolumechange = () => { mute.textContent = video.muted ? 'Unmute' : 'Mute'; mute.setAttribute('aria-pressed', String(video.muted)); };
  video.onseeked = layout;
  video.onclick = () => play.click();
  const timeAt = (e) => { const r = line.getBoundingClientRect(); return Math.max(0, Math.min(length, ((e.clientX - r.left) / r.width) * length)); };
  const move = (which, t) => {
    if (which === left) from = Math.max(0, Math.min(t, to - 0.5)); else to = Math.min(length, Math.max(t, from + 0.5));
    video.currentTime = which === left ? from : to;
    layout();
  };
  line.onpointerdown = (e) => {
    const which = e.target === left || e.target === right ? e.target : null;
    line.setPointerCapture(e.pointerId);
    line.onpointermove = (ev) => { if (which) move(which, timeAt(ev)); else video.currentTime = timeAt(ev); };
    line.onpointermove(e);
  };
  line.onpointerup = line.onpointercancel = () => { line.onpointermove = null; };
  for (const el of [left, right]) {
    el.onkeydown = (e) => {
      const d = { ArrowLeft: -0.1, ArrowRight: 0.1 }[e.key];
      if (d) { e.preventDefault(); move(el, (el === left ? from : to) + d * (e.shiftKey ? 10 : 1)); }
    };
  }
  const trimBtn = btn('Trim', 'btn-secondary btn-sm', () => { line.classList.toggle('trimming'); sync(); });
  const sync = () => { const t = line.classList.contains('trimming'); save.classList.toggle('hidden', !t); trimBtn.textContent = t ? 'Cancel trim' : 'Trim'; layout(); };
  const dlg = sheet({
    title: item.title, cls: 'player',
    body: [video, line, h('div', { class: 'player-bar' }, play, mute, time, h('span', { class: 'grow' }), inRoom() ? btn('Share to room', 'btn-ghost btn-sm', () => shareToRoom(item)) : null, trimBtn, save)],
    onClose: () => { cancelAnimationFrame(raf); video.pause(); video.removeAttribute('src'); video.load(); }
  });
  play.title = 'Play or pause (Space)';
  trimBtn.title = 'I sets the start, O sets the end';
  dlg.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey || e.altKey || !['escape', ' ', 'i', 'o'].includes(key)) return;
    e.stopPropagation(); // the room's shortcuts (hold Space to talk) must not fire underneath
    if (key === 'escape') return; // the dialog closes itself
    e.preventDefault();
    if (e.repeat) return;
    if (key === ' ') { play.click(); return; }
    const at = video.currentTime;
    if (!line.classList.contains('trimming')) { line.classList.add('trimming'); sync(); }
    move(key === 'i' ? left : right, at);
  });
  dlg.addEventListener('keyup', (e) => { if (e.key === ' ') { e.preventDefault(); e.stopPropagation(); } });
  drawWave();
  sync();
  play.focus();
  peaksOf(item, 220).then((p) => { peaks = p; if (dlg.open) drawWave(); }).catch(() => {});
}

function savedToast(item) {
  if (!item) return;
  const card = h('div', { class: 'saved-card', role: 'status' },
    item.thumbnail ? h('img', { src: item.thumbnail, alt: '' }) : null,
    h('div', {}, h('strong', {}, item.kind === 'clip' ? `Clip saved, ${Math.round(item.durationMs / 1000)} s` : `Recording saved, ${clockText(item.durationMs)}`),
      h('div', { class: 'saved-actions' },
        btn('Preview', 'btn-secondary btn-xs', () => openPlayer(item)), btn('Trim', 'btn-ghost btn-xs', () => openPlayer(item, true)),
        btn('Rename', 'btn-ghost btn-xs', () => renameDialog(item)), inRoom() ? btn('Share to room', 'btn-ghost btn-xs', () => shareToRoom(item)) : null)));
  document.querySelectorAll('.saved-card').forEach((c) => c.remove());
  document.body.append(card);
  let timer = setTimeout(() => card.remove(), 9000);
  card.onpointerenter = () => clearTimeout(timer);
  card.onpointerleave = () => { timer = setTimeout(() => card.remove(), 3000); };
  desktop?.invoke('app:notify', { title: item.kind === 'clip' ? 'Clip saved' : 'Recording saved', body: item.title });
}
on('saved', (item) => { refreshLibrary(); savedToast(item); });

// -------------------- Recording and clip controls --------------------
$('recordBtn').onclick = $('recordBtn2').onclick = () => toggleRecording();
$('clipBtn2').onclick = () => toggleRecording(30000);
$('clipBtn').onclick = () => saveClip();
$('clipToggle').onchange = async (e) => { await setClipBuffer(e.target.checked); savePrefs({ clipBuffer: clipState().on }); e.target.checked = clipState().on; };
$('clipChoices').append(...CLIP_WINDOWS.map((sec) => btn(`${sec} s`, 'btn-secondary btn-sm', () => { closePopovers(); if (sec > prefs.clipWindow) setClipWindow(sec); saveClip(sec); })));
$('duckToggle').checked = prefs.duck;
$('duckToggle').onchange = (e) => savePrefs({ duck: e.target.checked });
$('clipsNote').textContent = desktop
  ? 'Saved as files on this computer. Everyone in the room can see when you record.'
  : 'Saved in this browser on this device. Everyone in the room can see when you record. YouTube can only be recorded in the desktop app.';
const pauseBtn = h('button', { class: 'rec-pause', type: 'button', onclick: pauseRecording }, 'Pause');

function renderCapture() {
  const mine = recording();
  const clip = clipState();
  $('recordBtn').classList.toggle('btn-danger', Boolean(mine));
  $('recordBtn').dataset.tip = mine ? 'Stop recording' : `Record this room (${shortcutLabel(shortcuts().record, platform)})`;
  $('recTime').textContent = mine ? clockText(mine.elapsedMs) : '';
  $('recTime').classList.toggle('hidden', !mine);
  $('recordBtn2').textContent = mine ? 'Stop recording' : 'Start recording';
  $('clipBtn2').textContent = 'Record next 30 s';
  $('clipBtn2').disabled = Boolean(mine);
  $('clipBtn').classList.toggle('btn-active', clip.on);
  $('clipBtn').dataset.tip = clip.on ? `Save the last ${prefs.clipWindow} s (${shortcutLabel(shortcuts().clip, platform)})` : 'Turn on instant clips';
  $('clipToggle').checked = clip.on;
  const names = (key) => state.peersSnapshot.filter((p) => p[key]).map((p) => (p.id === state.peerId ? 'You' : p.name));
  const recorders = names('recording');
  $('recBadge').classList.toggle('hidden', !recorders.length && !mine);
  $('recBadgeText').textContent = mine ? `${mine.paused ? 'PAUSED' : 'REC'} ${clockText(mine.elapsedMs)} · ${sizeText(mine.bytes)}` : 'REC';
  $('recBadge').title = `Recording: ${recorders.join(', ') || 'You'}`;
  $('recBadge').classList.toggle('paused', Boolean(mine?.paused));
  pauseBtn.textContent = mine?.paused ? 'Resume' : 'Pause';
  if (mine && !pauseBtn.isConnected) $('recBadge').append(pauseBtn);
  if (!mine) pauseBtn.remove();
  const clippers = names('clipReady');
  $('clipBadge').classList.toggle('hidden', !clippers.length);
  $('clipBadge').title = `Can save the last moments: ${clippers.join(', ')}`;
}
for (const e of ['recording', 'clip-buffer', 'room-state', 'prefs']) on(e, renderCapture);

// -------------------- Room modes and the dock --------------------
const room = $('roomView');
function placePtt() {
  const music = state.roomMode === 'music';
  if (music) $('recordBtn').before($('pttBtn')); else $('pttMenuSlot').append($('pttBtn'));
}
on('mode', () => { placePtt(); wakeDock(); });
let idleTimer = 0;
let byKeyboard = false; // a dialog hands focus back to the dock, which must not keep it on screen for mouse users
window.addEventListener('keydown', () => { byKeyboard = true; }, true);
window.addEventListener('pointerdown', () => { byKeyboard = false; }, true);
const onStage = () => state.streamMode !== 'idle';
function wakeDock() {
  room.classList.remove('dock-idle');
  clearTimeout(idleTimer);
  if (state.roomMode !== 'movie' || !inRoom()) return;
  idleTimer = setTimeout(() => {
    const busy = !onStage() || room.querySelector('.popover:not(.hidden)') || room.querySelector('.dock:hover') || (byKeyboard && room.querySelector('.dock :focus')) || document.querySelector('dialog[open]');
    if (busy) wakeDock(); else room.classList.add('dock-idle');
  }, 3000);
}
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'focusin']) window.addEventListener(ev, wakeDock, { passive: true });

function syncStage() {
  room.classList.toggle('on-air', onStage());
  $('syncFileLabel').classList.toggle('hidden', !isMod() && !state.room.allowGuestQueue);
  if (state.streamMode === 'idle') {
    const [title, text] = {
      movie: ['Pick something to watch', 'Share your screen, paste a link in the Queue, or choose Play in sync so everyone opens their own copy.'],
      music: ['Put something on', 'Paste a YouTube link or drop a song in the Queue, or share the sound of this computer.'],
      call: ['You’re in', 'Turn on your mic or camera, share your screen, or copy the invite link from the room code.']
    }[state.roomMode];
    $('placeholderTitle').textContent = title;
    $('placeholderDesc').textContent = text;
  }
}
let wasOnStage = false;
on('room-state', () => {
  syncStage();
  reportActivity();
  if (onStage() !== wasOnStage) { wasOnStage = onStage(); wakeDock(); }
});
$('cloudMediaPlayer').addEventListener('play', wakeVisualizer);
$('syncFileInput').onchange = (e) => { const f = e.target.files?.[0]; e.target.value = ''; closePopovers(); if (f) queueLocalFile(f); };
$('shareQualitySelect').value = prefs.shareQuality;
$('shareQualitySelect').onchange = (e) => { savePrefs({ shareQuality: e.target.value }); scheduleProfile(); };
on('entered', () => { placePtt(); renderCapture(); syncStage(); });

// -------------------- Network: Test connection --------------------
/** Opens a connection from this computer to itself, once directly and once only through the relay. */
async function loopback(config, timeoutMs = 9000) {
  const a = new RTCPeerConnection(config);
  const b = new RTCPeerConnection(config);
  const types = new Set();
  let codes = '';
  const started = performance.now();
  try {
    a.onicecandidate = (e) => { if (e.candidate) { types.add(e.candidate.type); b.addIceCandidate(e.candidate).catch(() => {}); } };
    b.onicecandidate = (e) => { if (e.candidate) a.addIceCandidate(e.candidate).catch(() => {}); };
    a.onicecandidateerror = (e) => { if (e.errorCode === 401) codes = 'the relay refused the login'; };
    const channel = a.createDataChannel('test');
    const opened = new Promise((resolve) => { channel.onopen = () => resolve(true); });
    await a.setLocalDescription();
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription();
    await a.setRemoteDescription(b.localDescription);
    const gathered = new Promise((resolve) => { a.onicegatheringstatechange = () => { if (a.iceGatheringState === 'complete') resolve(); }; });
    const wait = new Promise((resolve) => { setTimeout(resolve, timeoutMs, false); });
    const ok = await Promise.race([opened, wait]);
    const ms = Math.round(performance.now() - started);
    await Promise.race([gathered, new Promise((r) => { setTimeout(r, 3000); })]);
    return { ok, ms, types, codes };
  } finally { a.close(); b.close(); }
}
$('testConnectionBtn').onclick = async () => {
  const list = $('testResults');
  const line = (name) => { const v = h('span', {}, 'Testing…'); list.append(h('li', {}, h('span', {}, name), v)); return (ok, text) => { v.className = ok ? 'ok' : 'no'; v.textContent = text; }; };
  $('testConnectionBtn').disabled = true;
  list.replaceChildren();
  list.classList.remove('hidden');
  const [srv, stun, turn] = [line('Room server'), line('Direct connection'), line('Relay (TURN)')];
  try {
    const t0 = performance.now();
    try { await fetch(api('/api/rooms'), { cache: 'no-store', signal: AbortSignal.timeout(6000) }); srv(true, `${Math.round(performance.now() - t0)} ms`); } catch { srv(false, 'Not reachable'); }
    await loadIceConfig();
    const direct = await loopback({ iceServers: net.ice.iceServers }, 5000);
    stun(direct.types.has('srflx'), direct.types.has('srflx') ? 'Your public address was found' : 'Only the local network works, friends elsewhere need the relay');
    if (!net.ice.relay) turn(false, net.ice.available ? 'Join a room to test it' : 'Not set up on this server');
    else { const r = await loopback({ iceServers: net.ice.iceServers, iceTransportPolicy: 'relay' }); turn(r.ok, r.ok ? `Works, connected in ${r.ms} ms` : `Failed${r.codes ? `: ${r.codes}` : ''}`); }
  } finally { $('testConnectionBtn').disabled = false; samplePaths(); }
};

// -------------------- Settings --------------------
const row = (label, note, control) => h('label', { class: 'set-row' }, h('span', {}, h('strong', {}, label), note ? h('small', {}, note) : null), control);
const toggle = (value, change) => { const i = h('input', { type: 'checkbox', class: 'switch' }); i.checked = value; i.onchange = () => change(i.checked, i); return i; };
const choose = (value, options, change) => { const s = h('select', { class: 'select' }, options.map(([v, t]) => h('option', { value: v }, t))); s.value = value; s.onchange = () => change(s.value); return s; };
const deviceSelect = (kind) => {
  const twin = document.querySelector(`#lobbyView select[data-device-kind="${kind}"]`);
  const s = h('select', { class: 'select', 'data-device-kind': kind });
  s.onchange = () => { twin.value = s.value; twin.dispatchEvent(new Event('change')); };
  return s;
};

let stopMeter = () => {};
const SETTINGS = {
  audio: ['Audio', () => {
    const fill = h('div', { class: 'mic-meter-fill' });
    const test = btn('Test microphone', 'btn-secondary btn-sm', async () => {
      if (test.dataset.on) { stopMeter(); return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: state.devices.audioIn ? { exact: state.devices.audioIn } : undefined } });
        const ctx = new AudioContext();
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(an);
        const data = new Uint8Array(an.fftSize);
        let raf = 0;
        const draw = () => { an.getByteTimeDomainData(data); let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v - 128)); fill.style.transform = `scaleX(${Math.min(1, peak / 70)})`; raf = requestAnimationFrame(draw); };
        draw();
        test.dataset.on = '1';
        test.textContent = 'Stop test';
        populateDeviceSelects();
        stopMeter = () => { cancelAnimationFrame(raf); stream.getTracks().forEach((t) => t.stop()); ctx.close(); fill.style.transform = 'scaleX(0)'; delete test.dataset.on; test.textContent = 'Test microphone'; stopMeter = () => {}; };
      } catch { showToast('The microphone is blocked or in use'); if (platform === 'darwin' && desktop) permissionSheet(); }
    });
    const music = h('input', { type: 'range', min: '0', max: '200', step: '5', value: String(Math.round(state.volume * 100)), 'aria-label': 'Movie and music volume' });
    music.oninput = () => { $('mixVolume').value = music.value; $('mixVolume').dispatchEvent(new Event('input')); };
    setTimeout(populateDeviceSelects);
    // Linux shares the sound of the whole computer, this app included.
    const echoTip = desktop && platform === 'linux'
      ? h('p', { class: 'sheet-text set-tip' }, 'Sharing system sound on Linux includes WaveRoom itself, so friends may hear their own voices. Use headphones, ask them to mute, or play the file or link in sync instead.')
      : null;
    return [
      row('Microphone', '', deviceSelect('audioinput')),
      h('div', { class: 'set-row' }, h('div', { class: 'mic-meter wide' }, fill), test),
      row('Speaker', '', deviceSelect('audiooutput')),
      h('div', { class: 'set-row' }, h('span', {}, h('small', {}, 'Plays a short chime')), btn('Test speaker', 'btn-secondary btn-sm', () => $('lobbyTestSpeakerBtn').click())),
      row('Movie and music volume', 'Voices have their own sliders in People', music),
      row('Dip the music when someone talks', 'In Music Jam', toggle(prefs.duck, (v) => { $('duckToggle').checked = v; savePrefs({ duck: v }); })),
      desktop && platform === 'darwin' ? h('div', { class: 'set-row' }, h('span', {}, h('strong', {}, 'macOS permissions')), btn('Check', 'btn-secondary btn-sm', permissionSheet)) : null,
      echoTip
    ];
  }],
  recording: ['Recording', () => [
    row('Instant clips', clipsSupported() ? 'Keeps the last moments in memory while you’re in a room. Nothing is written until you press Clip. Others can see it’s on.' : 'Needs the desktop app, Chrome or Edge', toggle(prefs.clipBuffer, async (v) => { savePrefs({ clipBuffer: v }); if (inRoom()) await setClipBuffer(v); })),
    row('Clip length', 'About 0.5 MB of memory per second', choose(String(prefs.clipWindow), CLIP_WINDOWS.map((s) => [String(s), `${s} seconds`]), (v) => setClipWindow(Number(v)))),
    row('Recording size', '1080p looks best, 720p is easier on older laptops', choose(prefs.recordSize || '1080p', [['1080p', '1080p'], ['720p', '720p']], (v) => savePrefs({ recordSize: v }))),
    desktop ? row('Save to', app.settings.libraryDir, btn('Change', 'btn-secondary btn-sm', async () => { app = await desktop.invoke('settings:chooseFolder'); renderSettings('recording'); })) : null
  ]],
  performance: ['Performance', () => {
    const later = (patch) => async (v) => { await setting(patch(v)); renderSettings('performance'); };
    const enc = net.path.encoder;
    const gpu = app?.gpu || {};
    return [
      desktop ? row('Hardware acceleration', 'Turn off if video flickers or shows green', toggle(app.settings.hardwareAcceleration, later((v) => ({ hardwareAcceleration: v })))) : null,
      row('Reduced motion', 'Stops the record, the visualizer and transitions', toggle(prefs.reducedMotion, (v) => savePrefs({ reducedMotion: v }))),
      row('Video codec', 'Automatic picks H.264, which most laptops encode in hardware. Applies to new connections.', choose(prefs.codec, [['auto', 'Automatic'], ['h264', 'H.264'], ['vp9', 'VP9'], ['vp8', 'VP8']], (v) => savePrefs({ codec: v }))),
      desktop && platform === 'win32' ? row('Compatibility mode for screen share', 'For older graphics drivers that share a black screen', toggle(app.settings.shareCompatibility, later((v) => ({ shareCompatibility: v })))) : null,
      desktop && platform === 'linux' ? row('Graphics backend', app.wayland ? 'Running on Wayland' : 'Running on X11', choose(app.settings.linuxBackend, [['auto', 'Automatic'], ['wayland-vaapi', 'Wayland with VA-API video'], ['xwayland', 'XWayland'], ['software', 'Software (most compatible)']], later((v) => ({ linuxBackend: v })))) : null,
      desktop ? row('Keep running in the tray', 'Closing the window during a call hides it instead', toggle(app.settings.minimizeToTray, (v) => setting({ minimizeToTray: v }))) : null,
      desktop && platform !== 'linux' ? row('Start when I log in', '', toggle(app.settings.startOnLogin, (v) => setting({ startOnLogin: v }))) : null,
      app?.restartNeeded ? h('div', { class: 'set-note' }, 'Restart WaveRoom to use the new graphics setting.', btn('Restart now', 'btn-brand btn-sm', restart)) : null,
      h('dl', { class: 'diag-list' }, h('dt', {}, 'Encoder in use'), h('dd', {}, enc && enc.kind !== 'unknown' ? `${enc.kind === 'hardware' ? 'Hardware' : 'Software'}${enc.name ? ` (${enc.name})` : ''}` : 'Not sending video'),
        ...(desktop ? [['Compositing', gpu.gpu_compositing], ['Video encode', gpu.video_encode], ['Video decode', gpu.video_decode]].flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v || 'unknown').replaceAll('_', ' '))]) : []))
    ];
  }],
  shortcuts: ['Shortcuts', () => {
    const fixed = [['Hold to talk', ['Space']], ['Camera', [shortcutLabel('CmdOrCtrl+E', platform)]], ['Raise hand', [shortcutLabel('CmdOrCtrl+Alt+H', platform)]], ['Fullscreen', ['F']], ['Side panels', [platform === 'darwin' ? '⌥1 to 6' : 'Alt+1 to 6']]];
    return [
      ...[['mute', 'Mute or unmute'], ['clip', 'Save a clip'], ['record', 'Start or stop recording']].map(([key, label]) => {
        const b = h('button', { class: 'keycap', type: 'button' }, shortcutLabel(shortcuts()[key], platform) || 'None');
        b.disabled = !desktop;
        b.onclick = () => {
          b.textContent = 'Press keys…';
          b.onkeydown = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const next = e.key === 'Escape' ? shortcuts()[key] : shortcutFromEvent(e, platform);
            if (!next) return;
            b.onkeydown = null;
            await setting({ shortcuts: { ...shortcuts(), [key]: next } });
            b.textContent = shortcutLabel(shortcuts()[key], platform);
            renderCapture();
          };
        };
        return h('div', { class: 'set-row' }, h('span', {}, h('strong', {}, label)), b);
      }),
      desktop ? row('Work in other apps too', 'While you’re in a room', toggle(app.settings.globalShortcuts, (v) => setting({ globalShortcuts: v }))) : null,
      ...fixed.map(([label, [key]]) => h('div', { class: 'set-row' }, h('span', {}, label), h('span', { class: 'keycap static' }, key)))
    ];
  }],
  updates: ['Updates', () => {
    const busy = inRoom() || Boolean(recording());
    const s = update.status;
    const text = {
      idle: 'WaveRoom checks when it starts.', checking: 'Checking…', current: 'You have the latest version.', unsupported: update.reason, error: `Could not check: ${update.reason}`,
      available: `Version ${update.next} is ready to download.`, downloading: `Downloading ${update.next}`, ready: `Version ${update.next} is ready.`
    }[s];
    return [
      h('div', { class: 'version-line' }, h('span', { class: 'version-badge' }, `v${update.version || app?.version || 'web'}`), h('span', { 'aria-live': 'polite' }, text)),
      s === 'downloading' ? h('progress', { max: 100, value: update.percent, 'aria-label': 'Download' }) : null,
      update.notes ? h('div', { class: 'release-notes' }, h('strong', {}, 'What’s new'), h('p', {}, update.notes)) : null,
      h('div', { class: 'sheet-actions left' },
        s === 'available' ? btn('Download update', 'btn-brand btn-sm', () => desktop.invoke('update:download')) : null,
        s === 'ready' ? btn('Restart to update', 'btn-brand btn-sm', restartToUpdate) : null,
        desktop && ['idle', 'current', 'error'].includes(s) ? btn('Check now', 'btn-secondary btn-sm', () => desktop.invoke('update:check')) : null,
        btn('All releases', 'btn-ghost btn-sm', () => (desktop ? desktop.invoke('app:openExternal', RELEASES) : window.open(RELEASES, '_blank', 'noopener')))),
      s === 'ready' && busy ? h('p', { class: 'sheet-text' }, 'You are in a room or recording. WaveRoom asks before it restarts.') : null
    ];
  }]
};
async function installUpdate(confirmed) {
  const r = await desktop.invoke('update:install', confirmed);
  if (!r.ok) showToast(r.reason);
}
function restartToUpdate() {
  if (!inRoom() && !recording()) { installUpdate(false); return; }
  const dlg = sheet({
    title: 'Restart to update?', cls: 'small confirm-update',
    body: [h('p', { class: 'sheet-text' }, `${recording() ? 'You are recording. The recording is saved first, then WaveRoom restarts.' : 'You are in a call. Restarting leaves the room.'} If you are hosting, the room ends for everyone.`),
      h('div', { class: 'sheet-actions' }, btn('Not now', 'btn-ghost btn-sm', () => dlg.close()), btn('Restart anyway', 'btn-danger btn-sm', () => { dlg.close(); installUpdate(true); }))]
  });
}
const RELEASES = 'https://github.com/MehulK-techie/Waveroom/releases';
async function restart() { if (inRoom()) { showToast('Leave the room first'); return; } if (!(await desktop.invoke('app:relaunch'))) showToast('Finish the recording first'); }

let settingsSheet = null;
let settingsTab = 'audio';
function renderSettings(tab = settingsTab) {
  if (!settingsSheet) return;
  stopMeter();
  settingsTab = tab;
  const tabs = h('div', { class: 'sheet-tabs', role: 'tablist' }, Object.entries(SETTINGS).map(([key, [label]]) => {
    const b = h('button', { class: 'drawer-tab', type: 'button', role: 'tab', 'aria-selected': String(key === tab), onclick: () => renderSettings(key) }, label);
    b.classList.toggle('active', key === tab);
    return b;
  }));
  settingsSheet.querySelector('.sheet-body').replaceChildren(tabs, h('div', { class: 'set-list' }, SETTINGS[tab][1]().filter(Boolean)));
}
async function openSettings(tab) {
  if (desktop) app = await desktop.invoke('app:info');
  closePopovers();
  settingsSheet?.close();
  settingsSheet = sheet({ title: 'Settings', cls: 'drawer-sheet', body: [], onClose: () => { stopMeter(); settingsSheet = null; } });
  renderSettings(tab);
}

const applyMotion = () => { document.body.classList.toggle('reduced-motion', prefs.reducedMotion); wakeVisualizer(); turntable(); };
on('prefs', applyMotion);
applyMotion();

// -------------------- Share picker (Windows, X11, older macOS) --------------------
function sharePicker({ id, sources, audioAvailable }) {
  let answer = { sourceId: null, audio: false };
  const audio = toggle(audioAvailable, () => {});
  audio.disabled = !audioAvailable;
  const grid = h('div', { class: 'pick-grid' });
  const show = (kind) => {
    tabs.forEach((t) => t.setAttribute('aria-checked', String(t.dataset.kind === kind)));
    const list = sources.filter((s) => s.kind === kind);
    grid.replaceChildren(...(list.length ? list.map((s) => h('button', { class: 'pick', type: 'button', onclick: () => { answer = { sourceId: s.id, audio: audio.checked }; dlg.close(); } },
      s.thumbnail ? h('img', { src: s.thumbnail, alt: '' }) : h('span', { class: 'media-blank' }), h('span', {}, s.name))) : [h('p', { class: 'empty-line' }, 'Nothing here to share.')]));
  };
  const tabs = [['screen', 'Screens'], ['window', 'Windows']].map(([kind, label]) => h('button', { class: 'seg-btn', type: 'button', role: 'radio', 'data-kind': kind, onclick: () => show(kind) }, label));
  const dlg = sheet({
    title: 'What do you want to share?', cls: 'wide',
    body: [h('div', { class: 'segmented', role: 'radiogroup' }, tabs), grid,
      h('label', { class: 'toggle-row' }, h('span', {}, audioAvailable ? 'Share this computer’s sound too' : 'Sound can’t be shared on this system'), audio)],
    onClose: () => { grid.replaceChildren(); sources.length = 0; desktop.invoke('capture:answer', id, answer); } // drops the thumbnails
  });
  show(sources.some((s) => s.kind === 'screen') ? 'screen' : 'window');
}

// -------------------- macOS permissions --------------------
async function permissionSheet() {
  const body = h('div', { class: 'set-list' });
  const draw = async () => {
    const access = await desktop.invoke('access:status');
    body.replaceChildren(...[
      ['microphone', 'Microphone', 'So friends can hear you'], ['camera', 'Camera', 'Only when you turn it on'], ['screen', 'Screen and system audio', 'To share a movie or music with its sound. macOS asks you to restart WaveRoom after allowing it.']
    ].map(([kind, label, note]) => h('div', { class: 'set-row' }, h('span', {}, h('strong', {}, label), h('small', {}, note)),
      access[kind] === 'granted' ? h('span', { class: 'diag-tag good' }, 'Allowed')
        : btn(kind !== 'screen' && access[kind] === 'not-determined' ? 'Allow' : 'Open Settings', 'btn-secondary btn-sm', async () => {
          if (kind !== 'screen' && access[kind] === 'not-determined') await desktop.invoke('access:request', kind); else await desktop.invoke('access:open', kind);
          draw();
        }))));
  };
  window.addEventListener('focus', draw);
  sheet({ title: 'Let WaveRoom hear and see', body, onClose: () => window.removeEventListener('focus', draw) });
  await draw();
}

// -------------------- Desktop shell --------------------
let lastActivity = '';
function reportActivity() {
  if (!desktop) return;
  const activity = { inRoom: inRoom(), micOn: state.micOn, watching: inRoom() && onStage(), recording: Boolean(recording()), clipping: clipState().on, room: state.roomCode || '' };
  const key = JSON.stringify(activity);
  if (key !== lastActivity) { lastActivity = key; desktop.send('app:activity', activity); }
}
function renderUpdateBadge() {
  const label = { available: 'Update available', downloading: `Updating ${Math.round(update.percent || 0)} %`, ready: 'Restart to update' }[update.status];
  $('settingsBtn').classList.toggle('has-update', Boolean(label));
  $('settingsBtn').querySelector('span').textContent = label || 'Settings';
  $('settingsBtn').onclick = () => openSettings(label ? 'updates' : 'audio');
}
const commands = {
  mute: () => { if (inRoom()) toggleMeetMedia('mic'); },
  clip: () => { if (inRoom()) saveClip(); },
  record: () => { if (inRoom()) toggleRecording(); },
  leave: () => { if (inRoom()) $('leaveBtn').click(); },
  hidden: () => { visual.hidden = true; document.body.classList.add('app-hidden'); turntable(); },
  visible: () => { visual.hidden = false; document.body.classList.remove('app-hidden'); wakeVisualizer(); turntable(); },
  suspend: () => { visual.hidden = true; turntable(); },
  resume: () => { visual.hidden = false; wakeVisualizer(); turntable(); clock.reset(); loadIceConfig().then(() => setTimeout(repairAll, 1000)); }
};
window.addEventListener('keydown', (e) => {
  if (!inRoom() || e.repeat) return;
  for (const key of ['mute', 'clip', 'record']) {
    if (matchesShortcut(e, shortcuts()[key], platform)) { e.preventDefault(); commands[key](); return; }
  }
});

async function startDesktop() {
  document.body.classList.add('is-desktop', 'is-electron', `os-${platform}`);
  if (platform !== 'linux') $('titlebar').classList.remove('hidden'); // Linux keeps the desktop's own title bar
  desktop.on('app:command', (c) => commands[c]?.());
  desktop.on('capture:pick', sharePicker);
  desktop.on('app:deepLink', (link) => {
    const invite = parseInvite(link);
    if (!invite) { showToast('That invite link is not valid'); return; }
    if (inRoom()) { if (invite.code !== state.roomCode) showToast('Leave this room first, then open the link again'); return; }
    openInvite(invite);
  });
  desktop.on('update:changed', (next) => { update = next; renderUpdateBadge(); if (settingsTab === 'updates') renderSettings(); });
  for (const e of ['view', 'recording', 'clip-buffer', 'reconnected']) on(e, reportActivity);
  setInterval(reportActivity, 2000);
  on('joined', ({ name }) => desktop.invoke('app:notify', { title: 'WaveRoom', body: `${name} joined your room` }));
  on('knock', ({ name }) => desktop.invoke('app:notify', { title: 'Someone is at the door', body: `${name} wants to join` }));
  app = await desktop.invoke('app:info');
  update = await desktop.invoke('update:state');
  renderUpdateBadge();
  renderCapture();
  if (platform === 'darwin' && !prefs.permissionsSeen) { savePrefs({ permissionsSeen: true }); permissionSheet(); }
}
if (desktop) startDesktop();
refreshLibrary();
renderCapture();
on('view', (id) => { if (id === 'landingView') refreshLibrary(); });
