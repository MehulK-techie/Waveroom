// The Music Jam turntable: record, label, tonearm and progress ring. It only shows what the room's player is doing.
// Movement runs as Web Animations on transform and opacity, so the compositor draws it and this file sleeps in between.
import { $, state, on, visual, motionOk, canControl, playerPosition, seekPlayer, mediaSrc } from '/app.js';
import { ARM_REST, DECK, FULL_SPEED, TURN_MS, armAngle, clamp01, dragFraction, rampAt, ringFraction, seekTarget, speedRamp } from '/lib/turntable.js';

const EASE_OUT_CUBIC = 'cubic-bezier(0.215, 0.61, 0.355, 1)';
const SWING_MS = 320;
const LIFT_MS = 140;
const SWAP_MS = 180;
const deck = $('audioOnlyStage');
const table = $('turntable');
const disc = $('vinylDisc');
const arm = $('tonearm');
const label = $('vinylLabel');
const ring = $('seekRing');
const player = $('cloudMediaPlayer');

const shown = () => table.offsetWidth > 0;
const awake = () => !document.hidden && !visual.hidden;
function playing() {
  if (state.streamMode === 'cloud-media') return !player.paused && !player.ended;
  if (state.streamMode === 'youtube') return Boolean(state.playback && !state.playback.paused);
  return state.streamMode !== 'idle'; // a live stream has no pause
}

// -------------------- Record --------------------
let spin = { ramp: speedRamp(0, 0, 0), anims: [] };
const spinNow = () => rampAt(spin.ramp, spin.anims.length ? Number(spin.anims.at(-1).currentTime) || 0 : spin.ramp.ms);
const turn = (deg) => ({ transform: `rotate(${deg}deg)` });
/** Speeds up or slows down from whatever the record is doing now. */
function spinTo(speed) {
  if (spin.ramp.v1 === speed && (spin.anims.length || !speed)) return;
  const old = spin.anims;
  const now = spinNow();
  const ramp = speedRamp(now.angle % 360, now.speed, speed);
  const end = ramp.angle + ramp.sweep;
  disc.style.transform = `rotate(${end}deg)`;
  const anims = [];
  if (ramp.ms) anims.push(disc.animate([turn(ramp.angle), turn(end)], { duration: ramp.ms, easing: ramp.easing }));
  if (speed) anims.push(disc.animate([turn(end), turn(end + 360)], { delay: ramp.ms, duration: TURN_MS, iterations: Infinity }));
  for (const a of old) a.cancel();
  spin = { ramp, anims };
}
/** No animation at all: reduced motion, or the deck is not on screen. The record keeps its angle. */
function spinOff() {
  if (!spin.anims.length) return;
  const { angle } = spinNow();
  for (const a of spin.anims) a.cancel();
  spin = { ramp: speedRamp(angle % 360, 0, 0), anims: [] };
  disc.style.transform = `rotate(${angle % 360}deg)`;
}

// -------------------- Tonearm --------------------
let armAt = ARM_REST;
let armMove = null;
let armSwinging = false;
function armNow() {
  if (!armMove) return armAt;
  const m = new DOMMatrixReadOnly(getComputedStyle(arm).transform);
  return Math.atan2(m.b, m.a) * 180 / Math.PI;
}
function moveArm(to, { ms = SWING_MS, delay = 0, easing = EASE_OUT_CUBIC } = {}) {
  if (Math.abs(to - armAt) < 0.01) return;
  const from = armNow();
  armMove?.cancel();
  armMove = null;
  armAt = to;
  arm.style.transform = `rotate(${to}deg)`;
  armSwinging = false;
  // ms 0 is the slow creep across the record: a fraction of a degree, so it just steps without an animation.
  if (!ms || !motionOk() || !shown()) return;
  armSwinging = ms === SWING_MS;
  const move = armMove = arm.animate([turn(from), turn(to)], { duration: ms, delay, easing, fill: 'backwards' });
  move.onfinish = () => { if (armMove === move) { armMove = null; armSwinging = false; } };
}

// -------------------- Label and cover art --------------------
const covers = new Map(); // queue item id -> Promise<canvas | null>
/** Draws a cover once at label size, so a 3000 px picture does not stay in memory. */
function toLabel(image, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const side = Math.min(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 256, 256);
  return canvas;
}
async function readCover(item) {
  if (item.kind === 'youtube') {
    const img = new Image();
    img.src = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`;
    await img.decode();
    return toLabel(img, img.naturalWidth, img.naturalHeight);
  }
  const file = state.localFiles.get(item.id) || state.localFiles.get(item.clientRef);
  if (!file && !item.mediaUrl) return null;
  const M = await import('/vendor/media.js');
  const input = new M.Input({ formats: M.ALL_FORMATS, source: file ? new M.BlobSource(file) : new M.UrlSource(new URL(mediaSrc(item.mediaUrl), location.href)) });
  try {
    const { images = [] } = await input.getMetadataTags();
    const art = images.find((i) => i.kind === 'coverFront') || images[0];
    if (!art) return null;
    const bitmap = await createImageBitmap(new Blob([art.data], { type: art.mimeType }));
    const canvas = toLabel(bitmap, bitmap.width, bitmap.height);
    bitmap.close();
    return canvas;
  } finally { input.dispose(); }
}
function coverFor(item) {
  if (!item) return Promise.resolve(null);
  if (!covers.has(item.id)) {
    covers.set(item.id, readCover(item).catch(() => null)); // unreadable or blocked: the amber label is fine
    if (covers.size > 6) covers.delete(covers.keys().next().value);
  }
  return covers.get(item.id);
}
function setFace(cover) {
  const old = [...label.children];
  if (cover ? old.at(-1)?.contains(cover) : old.at(-1)?.classList.contains('plain')) return;
  const face = cover ? document.createElement('span') : $('plainLabel').content.firstElementChild.cloneNode(true);
  if (cover) { face.className = 'label-face'; face.append(cover); }
  label.append(face);
  const clear = () => { for (const el of old) el.remove(); };
  if (!motionOk() || !shown()) { clear(); return; }
  face.animate([{ opacity: 0, transform: 'scale(0.86)' }, { opacity: 1, transform: 'none' }], { duration: SWAP_MS, easing: EASE_OUT_CUBIC }).finished.then(clear, clear);
}

// -------------------- Track changes --------------------
let trackKey = '';
let changingUntil = 0;
let changeTimer = 0;
const changing = () => performance.now() < changingUntil;
function showTrack(item) {
  const key = item?.id || '';
  if (key === trackKey) return;
  const hadTrack = Boolean(trackKey);
  trackKey = key;
  cancelDrag();
  let settled = false;
  const cover = coverFor(item).then((c) => { settled = true; if (trackKey === key) setFace(c); });
  // Most covers arrive within a moment. Waiting for them avoids a flash of the plain label in between.
  Promise.race([cover, new Promise((r) => { setTimeout(r, 400); })]).then(() => { if (!settled && trackKey === key) setFace(null); });
  if (!hadTrack || !key || !shown()) return;
  // The player goes quiet while it loads the next song. Keep turning meanwhile, and carry the lifted arm to its start.
  changingUntil = performance.now() + LIFT_MS + SWING_MS + 200;
  table.classList.add('lifted');
  moveArm(armAngle(0), { delay: motionOk() ? LIFT_MS : 0 });
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => { table.classList.remove('lifted'); setTimeout(refresh, 210); }, LIFT_MS + SWING_MS);
}
/** Called just before the text changes: the old line slides out over the new one, in the same space. */
on('now-playing', ({ title, artist }) => {
  for (const [el, text] of [[$('nowPlayingTitle'), title], [$('nowPlayingArtist'), artist]]) {
    if (el.textContent === text || !motionOk() || !shown()) continue;
    el.parentElement.querySelector('.ghost')?.remove();
    const ghost = el.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.className = 'ghost';
    ghost.setAttribute('aria-hidden', 'true');
    el.after(ghost);
    const gone = () => ghost.remove();
    ghost.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-8px)' }], { duration: SWAP_MS, easing: EASE_OUT_CUBIC, fill: 'forwards' }).finished.then(gone, gone);
    el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: SWAP_MS, easing: EASE_OUT_CUBIC });
  }
});

// -------------------- Progress ring --------------------
const timeText = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
let drag = null; // { fraction } while someone moves the handle
let keyTimer = 0;
function drawRing() {
  const pos = playerPosition();
  const known = Boolean(pos && pos.duration > 0 && Number.isFinite(pos.duration));
  table.classList.toggle('has-progress', known);
  const allowed = known && canControl();
  table.classList.toggle('can-seek', allowed);
  ring.tabIndex = allowed ? 0 : -1;
  ring.setAttribute('aria-disabled', String(!allowed));
  if (!known) return 0;
  const fraction = drag ? drag.fraction : clamp01(pos.current / pos.duration);
  $('ringValue').style.strokeDashoffset = String(1 - fraction);
  $('ringHandle').setAttribute('transform', `rotate(${(fraction * 360).toFixed(2)} ${DECK.cx} ${DECK.cy})`);
  const text = `${timeText(fraction * pos.duration)} / ${timeText(pos.duration)}`;
  if ($('ringTime').textContent !== text) $('ringTime').textContent = text;
  ring.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
  ring.setAttribute('aria-valuetext', text);
  return fraction;
}
function cancelDrag() {
  clearTimeout(keyTimer);
  drag = null;
  table.classList.remove('dragging');
}
function commitDrag() {
  const pos = playerPosition();
  const target = drag;
  cancelDrag();
  if (target && pos && canControl()) seekPlayer(seekTarget(target.fraction, pos.duration));
  refresh();
}
const pointerFraction = (e) => {
  const box = table.getBoundingClientRect();
  return ringFraction(e.clientX - box.left - box.width * DECK.cx / DECK.w, e.clientY - box.top - box.height * DECK.cy / DECK.h);
};
ring.addEventListener('pointerdown', (e) => {
  if (e.button || !table.classList.contains('can-seek')) return;
  e.preventDefault();
  clearTimeout(keyTimer);
  ring.setPointerCapture(e.pointerId);
  drag = { fraction: pointerFraction(e) };
  table.classList.add('dragging');
  refresh();
});
ring.addEventListener('pointermove', (e) => {
  if (!drag || !ring.hasPointerCapture(e.pointerId)) return;
  drag.fraction = dragFraction(drag.fraction, pointerFraction(e));
  refresh();
});
ring.addEventListener('pointerup', (e) => { if (drag && ring.hasPointerCapture(e.pointerId)) commitDrag(); });
ring.addEventListener('pointercancel', () => { cancelDrag(); refresh(); });
ring.addEventListener('keydown', (e) => {
  const step = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 30, PageDown: -30 }[e.key];
  const pos = playerPosition();
  if ((!step && e.key !== 'Home' && e.key !== 'End') || e.ctrlKey || e.altKey || e.metaKey || !pos || !table.classList.contains('can-seek')) return;
  e.preventDefault();
  e.stopPropagation();
  const from = drag ? drag.fraction : pos.current / pos.duration;
  drag = { fraction: step ? clamp01(from + step / pos.duration) : Number(e.key === 'End') };
  refresh();
  clearTimeout(keyTimer);
  keyTimer = setTimeout(commitDrag, 250); // a held key becomes one seek for the room
});

// -------------------- Keeping it in step with the player --------------------
let ticker = 0;
export function refresh() {
  const visible = shown();
  const run = playing() || (changing() && state.streamMode !== 'idle');
  if (!visible || !motionOk()) spinOff();
  else if (awake()) {
    for (const a of spin.anims) if (a.playState === 'paused') a.play();
    spinTo(run ? FULL_SPEED : 0);
  } else for (const a of spin.anims) if (a.playState === 'running') a.pause();

  if (visible && awake()) {
    const fraction = drawRing();
    if (!run) moveArm(ARM_REST);
    else if (!changing()) {
      const to = armAngle(fraction);
      // From the rest or after a seek the arm swings. In between it creeps inward once a second.
      if (Math.abs(to - armAt) > 1) moveArm(to);
      else if (!armSwinging) moveArm(to, { ms: 0 });
    }
  }
  const tick = visible && awake() && run;
  if (tick && !ticker) ticker = setInterval(refresh, 1000);
  if (!tick && ticker) { clearInterval(ticker); ticker = 0; }
}

// When the queue runs out in Music Jam the deck stays, with its arm parked, instead of vanishing mid-song.
let played = false;
function showIdleDeck() {
  if (state.streamMode !== 'idle') { if (!deck.classList.contains('hidden')) played = true; return; }
  const keep = played && state.roomMode === 'music';
  if (!keep && !played) return;
  deck.classList.toggle('hidden', !keep);
  $('stagePlaceholder').classList.toggle('hidden', keep);
  if (!keep) played = false;
}
on('room-state', () => { showIdleDeck(); showTrack(state.streamMode === 'idle' ? null : state.activeQueueItem); refresh(); });
on('mode', () => { showIdleDeck(); refresh(); });
on('playback', refresh);
on('release', () => { played = false; showTrack(null); cancelDrag(); covers.clear(); refresh(); });
for (const ev of ['play', 'pause', 'ended', 'seeked', 'loadedmetadata']) player.addEventListener(ev, refresh);
document.addEventListener('visibilitychange', refresh);
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', refresh);
new ResizeObserver(refresh).observe(table);
setFace(null);
