const FALLBACK_STUN = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];

// `iceServers` comes from GET /api/ice-servers (STUN + optional TURN, credentials stay on the server).
export function getRtcConfig(isLan = true, iceServers = []) {
  return {
    // On LAN/Hotspot, empty iceServers connects in <30ms without stalling on STUN timeouts when offline
    iceServers: isLan ? [] : (iceServers && iceServers.length ? iceServers : FALLBACK_STUN),
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require'
  };
}

export function enhanceAudioSDP(sdp, bitrateBps = 510000) {
  if (!sdp) return sdp;
  const lines = sdp.split('\r\n');
  let opusPayload = null;
  for (const line of lines) {
    const match = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
    if (match) { opusPayload = match[1]; break; }
  }
  if (!opusPayload) return sdp;

  const targetParams = `stereo=1;sprop-stereo=1;maxaveragebitrate=${bitrateBps};cbr=1;useinbandfec=1;minptime=10`;
  let updated = false;

  const managed = /^(stereo|sprop-stereo|maxaveragebitrate|cbr|useinbandfec|minptime)$/i;
  const out = lines.map((line) => {
    if (line.startsWith(`a=fmtp:${opusPayload} `)) {
      updated = true;
      // Keep whatever else the browser offered, replace only the parameters we manage.
      const kept = line.slice(`a=fmtp:${opusPayload} `.length).split(';').map((p) => p.trim()).filter((p) => p && !managed.test(p.split('=')[0]));
      return `a=fmtp:${opusPayload} ${[...kept, targetParams].join(';')}`;
    }
    return line;
  });

  if (!updated) {
    const idx = out.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
    if (idx !== -1) out.splice(idx + 1, 0, `a=fmtp:${opusPayload} ${targetParams}`);
  }
  return out.join('\r\n');
}

/** Chromium reads this hint from the answer. Congestion control still lowers the rate right away on a slow line. */
export function withStartBitrate(sdp, kbps) {
  const video = new Set();
  for (const m of sdp.matchAll(/^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\/90000/gim)) video.add(m[1]);
  const seen = new Set();
  const lines = sdp.split('\r\n').map((line) => {
    const m = /^a=fmtp:(\d+) /.exec(line);
    if (!m || !video.has(m[1])) return line;
    seen.add(m[1]);
    return `${line};x-google-start-bitrate=${kbps}`;
  });
  return lines.flatMap((line) => {
    const m = /^a=rtpmap:(\d+) /.exec(line);
    return m && video.has(m[1]) && !seen.has(m[1]) ? [line, `a=fmtp:${m[1]} x-google-start-bitrate=${kbps}`] : [line];
  }).join('\r\n');
}

export async function tuneVideoSender(pc, { maxBitrateMbps = 12, contentHint = 'detail', maxFramerate = 0, scaleDown = 1, audioBitrateKbps = 0 } = {}) {
  for (const sender of pc.getSenders()) {
    if (sender.track && sender.track.kind === 'audio' && audioBitrateKbps) {
      try {
        const ap = sender.getParameters();
        if (!ap.encodings || !ap.encodings.length) ap.encodings = [{}];
        ap.encodings[0].maxBitrate = Math.round(audioBitrateKbps * 1000);
        await sender.setParameters(ap);
      } catch {}
      continue;
    }
    if (!sender.track || sender.track.kind !== 'video') continue;
    try {
      if ('contentHint' in sender.track) sender.track.contentHint = contentHint;
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = Math.round(maxBitrateMbps * 1000 * 1000);
      params.encodings[0].scaleResolutionDownBy = Math.max(1, scaleDown);
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      if (maxFramerate) params.encodings[0].maxFramerate = maxFramerate;
      params.degradationPreference = contentHint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
      await sender.setParameters(params);
    } catch {}
  }
}

export function createSilentLoopAudioUrl() {
  const sampleRate = 8000;
  const numSamples = sampleRate * 2;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  for (let i = 0; i < numSamples; i++) {
    view.setInt16(44 + i * 2, (i % 2 === 0 ? 1 : -1), true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}
