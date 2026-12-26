'use strict';
// ICE server configuration served to clients from /api/ice-servers. TURN secrets live in the server environment and
// never in public/. A client gets relay credentials only with a room token (see issueRoomToken), and they expire.
//
//   STUN_URLS                       comma separated, default Cloudflare + Google STUN
//   TURN_PROVIDER                   auto (default) | cloudflare | coturn | static | none
//   CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN   Cloudflare Realtime TURN
//   TURN_URLS                       comma separated, e.g. turn:turn.example.com:443?transport=tcp,turns:turn.example.com:443?transport=tcp
//   TURN_SECRET                     coturn `static-auth-secret`: short-lived credentials are minted per request
//   TURN_USERNAME + TURN_CREDENTIAL fixed credentials for a TURN server that has no shared secret
//   TURN_TTL                        credential lifetime in seconds (default 14400, 4 hours; 300 to 172800)
const crypto = require('crypto');

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const TTL = Math.min(172800, Math.max(300, Number(process.env.TURN_TTL) || 14400));

function stunServers() {
  const urls = list(process.env.STUN_URLS);
  return [{ urls: urls.length ? urls : ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
}

// -------------------- Relay adapters: { name, configured(), mint(now) -> RTCIceServer[] } --------------------
let cfCache = null; // { at, servers }
const cloudflare = {
  name: 'cloudflare',
  configured: () => Boolean(process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN),
  async mint(now = Date.now()) {
    if (cfCache && now - cfCache.at < (TTL * 1000) / 4) return cfCache.servers;
    const id = process.env.CLOUDFLARE_TURN_KEY_ID;
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TTL }),
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) throw new Error(`Cloudflare TURN answered ${res.status}`);
    const data = await res.json();
    const servers = (data.iceServers || [])
      .filter((s) => s && s.username)
      // Browsers block port 53, so those URLs only slow the connection down.
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }));
    if (!servers.length) throw new Error('Cloudflare TURN returned no relay servers');
    cfCache = { at: now, servers };
    return servers;
  }
};
const coturn = {
  name: 'coturn',
  configured: () => Boolean(list(process.env.TURN_URLS).length && process.env.TURN_SECRET),
  async mint(now = Date.now()) {
    // coturn use-auth-secret: username = expiry timestamp, credential = base64(HMAC-SHA1(secret, username)).
    const username = String(Math.floor(now / 1000) + TTL);
    const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
    return [{ urls: list(process.env.TURN_URLS), username, credential }];
  }
};
const fixed = {
  name: 'static',
  configured: () => Boolean(list(process.env.TURN_URLS).length),
  async mint() {
    const urls = list(process.env.TURN_URLS);
    return [process.env.TURN_USERNAME ? { urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL || '' } : { urls }];
  }
};
const ADAPTERS = [cloudflare, coturn, fixed];

function relayAdapters() {
  const want = String(process.env.TURN_PROVIDER || 'auto').toLowerCase();
  if (want === 'none') return [];
  return ADAPTERS.filter((a) => (want === 'auto' || a.name === want) && a.configured());
}
const turnConfigured = () => relayAdapters().length > 0;

/** STUN for everyone. Relay servers only when `authorized`; a failing adapter falls through to the next. */
async function getIceConfig({ authorized = false } = {}) {
  const iceServers = stunServers();
  const adapters = relayAdapters();
  const base = { iceServers, relay: false, relayAvailable: adapters.length > 0, provider: 'none', ttl: TTL };
  if (!authorized) return base;
  for (const adapter of adapters) {
    try {
      const servers = await adapter.mint();
      return { ...base, iceServers: [...iceServers, ...servers], relay: true, provider: adapter.name };
    } catch (err) {
      console.warn(`[ice] ${adapter.name}: ${err.message}`);
    }
  }
  return base;
}

// -------------------- Room tokens --------------------
// Handed out over the WebSocket when someone enters a room, so only people a host let in can use the relay.
const TOKEN_KEY = crypto.randomBytes(32);
const TOKEN_TTL_MS = 12 * 3600 * 1000;
const sign = (body) => crypto.createHmac('sha256', TOKEN_KEY).update(body).digest('base64url');

function issueRoomToken(room, peerId, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ r: room, p: peerId, e: now + TOKEN_TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** @returns {{ ok: true, room: string, peerId: string } | { ok: false, error: 'malformed' | 'signature' | 'expired' }} */
function verifyRoomToken(token, now = Date.now()) {
  const [body, mac, extra] = String(token || '').split('.');
  if (!body || !mac || extra !== undefined) return { ok: false, error: 'malformed' };
  const good = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return { ok: false, error: 'signature' };
  const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); // signed by us, so well formed
  if (!(data.e > now)) return { ok: false, error: 'expired' };
  return { ok: true, room: data.r, peerId: data.p };
}

module.exports = { getIceConfig, turnConfigured, issueRoomToken, verifyRoomToken, TOKEN_TTL_MS, TTL };
