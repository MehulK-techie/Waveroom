// Turns RTCPeerConnection.getStats() into the numbers the Network panel shows.

const HARDWARE = /videotoolbox|nvenc|nvidia|quicksync|\bqsv\b|\bamf\b|vaapi|va-api|v4l2|mediafoundation|d3d1[12]|mediacodec|externalencoder|encodeaccelerator/i;
const SOFTWARE = /openh264|libvpx|libaom|svt-?av1|ffmpeg|dav1d|x264|software/i;

/** Hardware or software? Chromium's own `powerEfficientEncoder` flag decides when the name doesn't. */
export function classifyEncoder(implementation, powerEfficient) {
  const name = String(implementation || '').trim();
  if (!name || name === 'unknown') {
    if (powerEfficient === true) return { kind: 'hardware', name: '' };
    return { kind: 'unknown', name: '' };
  }
  if (SOFTWARE.test(name)) return { kind: 'software', name }; // also catches wrappers such as "SimulcastEncoderAdapter (libvpx)"
  if (HARDWARE.test(name)) return { kind: 'hardware', name };
  if (powerEfficient === true) return { kind: 'hardware', name };
  if (powerEfficient === false) return { kind: 'software', name };
  return { kind: 'unknown', name };
}

/**
 * @param {Iterable<any>} reports values of an RTCStatsReport
 * @param {Map<string, any>} [prev] reports from the previous sample, used for rates and recent loss
 */
export function parsePeerStats(reports, prev = new Map()) {
  const byId = new Map();
  for (const r of reports) byId.set(r.id, r);
  const out = {
    path: null, protocol: '', rttMs: null, lossPct: null, videoKbps: 0, audioKbps: 0, fps: null, width: 0, height: 0,
    codec: '', encoder: null, limitedBy: '', byId
  };

  let pair = null;
  for (const r of byId.values()) if (r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId) || pair;
  if (!pair) for (const r of byId.values()) if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
  if (pair) {
    const local = byId.get(pair.localCandidateId);
    const remote = byId.get(pair.remoteCandidateId);
    out.path = (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay') ? 'relay' : 'direct';
    out.protocol = String((local && (local.relayProtocol || local.protocol)) || '').toUpperCase();
    if (typeof pair.currentRoundTripTime === 'number') out.rttMs = Math.round(pair.currentRoundTripTime * 1000);
  }

  let lost = 0;
  let total = 0;
  for (const r of byId.values()) {
    const before = prev.get(r.id);
    if (r.type === 'outbound-rtp' || r.type === 'inbound-rtp') {
      const bytes = r.type === 'outbound-rtp' ? r.bytesSent : r.bytesReceived;
      const was = before && (r.type === 'outbound-rtp' ? before.bytesSent : before.bytesReceived);
      if (before && r.timestamp > before.timestamp && bytes >= was) {
        const kbps = ((bytes - was) * 8) / (r.timestamp - before.timestamp);
        if (r.kind === 'video') out.videoKbps += kbps; else out.audioKbps += kbps;
      }
    }
    if (r.type === 'inbound-rtp') {
      const l = Math.max(0, (r.packetsLost || 0) - ((before && before.packetsLost) || 0));
      const got = Math.max(0, (r.packetsReceived || 0) - ((before && before.packetsReceived) || 0));
      lost += l;
      total += l + got;
    }
    if (r.type === 'remote-inbound-rtp' && typeof r.fractionLost === 'number') {
      lost += r.fractionLost * 100;
      total += 100;
    }
    if (r.kind === 'video' && (r.type === 'outbound-rtp' || r.type === 'inbound-rtp')) {
      if (typeof r.framesPerSecond === 'number') out.fps = Math.max(out.fps || 0, Math.round(r.framesPerSecond));
      if ((r.frameHeight || 0) > out.height) { out.height = r.frameHeight; out.width = r.frameWidth; }
      const codec = byId.get(r.codecId);
      if (codec && codec.mimeType) out.codec = codec.mimeType.replace(/^video\//i, '');
      if (r.type === 'outbound-rtp') {
        if (r.encoderImplementation) out.encoder = classifyEncoder(r.encoderImplementation, r.powerEfficientEncoder);
        if (r.qualityLimitationReason && r.qualityLimitationReason !== 'none') out.limitedBy = r.qualityLimitationReason;
      }
    }
  }
  if (total > 0) out.lossPct = Math.round((lost / total) * 1000) / 10;
  return out;
}
