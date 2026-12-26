// Capture and encoding profiles per room mode, plus the upload budget for the peer-to-peer mesh.

export const MODES = ['call', 'movie', 'music'];
export const MODE_LABELS = { call: 'Call', movie: 'Movie Night', music: 'Music Jam' };

export const MODE_PROFILES = {
  call: { contentHint: 'detail', audioKbps: 128, duck: false },
  movie: { contentHint: 'motion', audioKbps: 160, duck: false },
  music: { contentHint: 'detail', audioKbps: 192, duck: true }
};

/** Voice always goes through echo cancellation. It is a separate track from the shared music or movie sound. */
export const VOICE_AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
/** Shared sound (system audio, music): untouched stereo. */
export const PROGRAM_AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000 };

export const SHARE_QUALITY = {
  '1080p60': { width: 1920, height: 1080, fps: 60, mbps: 12 },
  '1080p30': { width: 1920, height: 1080, fps: 30, mbps: 8 },
  '720p60': { width: 1280, height: 720, fps: 60, mbps: 6 },
  '720p30': { width: 1280, height: 720, fps: 30, mbps: 4 }
};

export function displayConstraints(qualityKey, audioOnly = false) {
  const q = SHARE_QUALITY[qualityKey] || SHARE_QUALITY['1080p60'];
  return {
    video: audioOnly
      ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 5 } }
      : { width: { ideal: q.width, max: q.width }, height: { ideal: q.height, max: q.height }, frameRate: { ideal: q.fps, max: q.fps } },
    // restrictOwnAudio keeps friends' voices, played by this app, out of the shared system audio.
    audio: { ...PROGRAM_AUDIO, restrictOwnAudio: true }
  };
}

export const MESH_COMFORT = 3; // viewers one laptop can feed at full quality
export const REMOTE_UPLOAD_MBPS = 16;
export const LAN_UPLOAD_MBPS = 60;

/**
 * Every viewer gets their own copy of the stream, so the host's upload is shared between them.
 * Past MESH_COMFORT viewers each copy is capped, and past 6 it also drops to 720p30.
 */
export function meshShare({ viewers, remoteViewers = 0, remote = false, ceilingMbps = 12, fps = 60, sourceHeight = 1080 }) {
  const n = Math.max(1, viewers);
  const budget = remote ? REMOTE_UPLOAD_MBPS / Math.max(1, remoteViewers) : LAN_UPLOAD_MBPS / n;
  const cap = remote ? Math.min(5, ceilingMbps) : ceilingMbps;
  const mbps = Math.max(1, Math.min(cap, Math.floor(budget * 2) / 2));
  const strained = remote ? remoteViewers > MESH_COMFORT : n > MESH_COMFORT * 2;
  const heavy = remote ? remoteViewers > 6 : n > 10;
  return {
    mbps,
    fps: heavy ? Math.min(30, fps) : fps,
    scaleDown: heavy && sourceHeight > 720 ? sourceHeight / 720 : 1,
    strained
  };
}

/** Orders codecs for setCodecPreferences. H.264 comes first because most laptops encode it in hardware. */
export function orderCodecs(codecs, preference = 'auto') {
  const want = { auto: ['H264', 'VP8', 'VP9', 'AV1'], h264: ['H264'], vp8: ['VP8'], vp9: ['VP9'], av1: ['AV1'] }[preference] || ['H264'];
  const name = (c) => c.mimeType.split('/')[1].toUpperCase();
  const rank = (c) => { const i = want.indexOf(name(c)); return i === -1 ? want.length : i; };
  return codecs.map((c, i) => [c, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c);
}
