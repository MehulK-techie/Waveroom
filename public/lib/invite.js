// Accepts whatever a friend pastes: a bare code, a https:// invite link, or a waveroom:// deep link.
const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

/** @returns {{ code: string, server: string } | null} `server` is an origin, or '' for the current one */
export function parseInvite(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^waveroom:/i.test(raw)) {
    const m = raw.match(/^waveroom:\/{0,2}join\/([^/?#]+)\/?(?:\?([^#]*))?/i);
    if (!m) return null;
    const code = cleanCode(decodeSafe(m[1]));
    const server = originOf(new URLSearchParams(m[2] || '').get('server') || '');
    return code ? { code, server } : null;
  }
  if (/^https?:\/\//i.test(raw)) {
    const server = originOf(raw);
    if (!server) return null;
    return { code: cleanCode(new URL(raw).searchParams.get('room')), server };
  }
  if (/^[a-z0-9]{3,8}$/i.test(raw)) return { code: cleanCode(raw), server: '' };
  return null;
}

function decodeSafe(v) { try { return decodeURIComponent(v); } catch { return ''; } }

function originOf(v) {
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch { return ''; }
}

export function deepLink(code, server = '') {
  return `waveroom://join/${encodeURIComponent(code)}${server ? `?server=${encodeURIComponent(server)}` : ''}`;
}
