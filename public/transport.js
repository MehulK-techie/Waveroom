export function getRtcConfig(isLan = true) {
  return {
    // On LAN/Hotspot, empty iceServers connects in <30ms without stalling on STUN timeouts when offline
    iceServers: isLan
      ? []
      : [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ],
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

  const out = lines.map((line) => {
    if (line.startsWith(`a=fmtp:${opusPayload} `)) {
      updated = true;
      const cleaned = line.replace(/;?\s*(stereo|sprop-stereo|maxaveragebitrate|cbr|useinbandfec|minptime)=\d+/gi, '');
      return `${cleaned};${targetParams}`;
    }
    return line;
  });

  if (!updated) {
    const idx = out.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
    if (idx !== -1) out.splice(idx + 1, 0, `a=fmtp:${opusPayload} ${targetParams}`);
  }
  return out.join('\r\n');
}

export async function tuneVideoSender(pc, { maxBitrateMbps = 12, contentHint = 'motion' } = {}) {
  for (const sender of pc.getSenders()) {
    if (!sender.track || sender.track.kind !== 'video') continue;
    try {
      if ('contentHint' in sender.track) sender.track.contentHint = contentHint;
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = Math.round(maxBitrateMbps * 1000 * 1000);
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
