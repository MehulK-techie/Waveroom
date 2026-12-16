'use strict';
// ICE server configuration served to the browser from /api/ice-servers, so TURN credentials live in
// the server environment and never in public/.
//
//   STUN_URLS                       comma separated, default Google STUN
//   TURN_URLS                       comma separated, e.g. turn:turn.example.com:443?transport=tcp,turns:turn.example.com:443
//   TURN_USERNAME + TURN_CREDENTIAL static long-term credentials, or
//   TURN_SECRET                     coturn `static-auth-secret`: short-lived credentials are minted per request
//   CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN   Cloudflare Realtime TURN (credentials minted per request)
//   TURN_TTL                        credential lifetime in seconds (default 86400)
const crypto = require('crypto');

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const TTL = Math.max(300, Number(process.env.TURN_TTL) || 86400);

function stunServers() {
  const urls = list(process.env.STUN_URLS);
  return [{ urls: urls.length ? urls : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
}

function turnConfigured() {
  return Boolean(
    (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) ||
    list(process.env.TURN_URLS).length
  );
}

let cfCache = null; // { at, servers }
async function cloudflareServers() {
  if (cfCache && Date.now() - cfCache.at < (TTL * 1000) / 2) return cfCache.servers;
  const id = process.env.CLOUDFLARE_TURN_KEY_ID;
  const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: TTL }),
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) throw new Error(`Cloudflare TURN answered ${res.status}`);
  const data = await res.json();
  const servers = (data.iceServers || []).filter((s) => s && s.urls);
  cfCache = { at: Date.now(), servers };
  return servers;
}

function staticTurn() {
  const urls = list(process.env.TURN_URLS);
  if (!urls.length) return [];
  if (process.env.TURN_SECRET) {
    // coturn use-auth-secret: username = expiry timestamp, credential = base64(HMAC-SHA1(secret, username)).
    const username = String(Math.floor(Date.now() / 1000) + TTL);
    const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
    return [{ urls, username, credential }];
  }
  if (process.env.TURN_USERNAME) {
    return [{ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL || '' }];
  }
  return [{ urls }];
}

async function getIceConfig() {
  const iceServers = stunServers();
  let relay = false;
  let provider = 'none';
  try {
    if (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) {
      // Cloudflare returns its own STUN entry too; keep ours and add the relay entries.
      for (const s of await cloudflareServers()) if (s.username) iceServers.push(s);
      relay = true;
      provider = 'cloudflare';
    }
  } catch (err) {
    console.warn(`[ice] ${err.message}`);
  }
  if (!relay) {
    const turn = staticTurn();
    if (turn.length) { iceServers.push(...turn); relay = true; provider = process.env.TURN_SECRET ? 'coturn' : 'turn'; }
  }
  return { iceServers, relay, provider, ttl: TTL };
}

module.exports = { getIceConfig, turnConfigured };
