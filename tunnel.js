'use strict';
// Public tunnel support. Detects the live https URL so invites work from other networks.
//
//   WAVEROOM_PUBLIC_URL / PUBLIC_URL   a URL you already have (named tunnel, reverse proxy, VPS); always wins
//   TUNNEL_TOKEN                       Cloudflare named tunnel: run `cloudflared tunnel run --token ...`
//                                      (set PUBLIC_URL to its hostname so invites know the address)
//   WAVEROOM_TUNNEL=quick              start a free Cloudflare Quick Tunnel (needs `cloudflared` on PATH)
//   POST /api/tunnel (localhost only)  lets Go-Online.bat or another process register a URL it started
const { spawn } = require('child_process');

const clean = (v) => String(v || '').trim().replace(/\/+$/, '');
const state = {
  url: clean(process.env.WAVEROOM_PUBLIC_URL || process.env.PUBLIC_URL),
  source: '',
  status: 'off', // off | starting | online | error
  error: ''
};
if (state.url) { state.source = 'env'; state.status = 'online'; }

let child = null;

function setUrl(url, source) {
  const u = clean(url);
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(u)) return false;
  state.url = u;
  state.source = source;
  state.status = 'online';
  state.error = '';
  return true;
}

function start({ port, https, log = console.log } = {}) {
  const wantQuick = String(process.env.WAVEROOM_TUNNEL || '').toLowerCase() === 'quick';
  const token = process.env.TUNNEL_TOKEN;
  if (state.source === 'env' && !token) return;
  if (!wantQuick && !token) return;
  const args = token
    ? ['tunnel', '--no-autoupdate', 'run', '--token', token]
    : ['tunnel', '--no-autoupdate', '--url', https ? `https://localhost:${https}` : `http://localhost:${port}`, ...(https ? ['--no-tls-verify'] : [])];
  state.status = 'starting';
  try {
    child = spawn('cloudflared', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    state.status = 'error';
    state.error = err.message;
    return;
  }
  const onData = (buf) => {
    const text = String(buf);
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (m && setUrl(m[0], 'quick')) log(`[tunnel] online: ${state.url}`);
    if (token && /Registered tunnel connection/i.test(text) && state.status !== 'online') {
      state.status = state.url ? 'online' : 'starting';
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => {
    state.status = 'error';
    state.error = err.code === 'ENOENT' ? 'cloudflared is not installed (winget install Cloudflare.cloudflared)' : err.message;
    log(`[tunnel] ${state.error}`);
  });
  child.on('exit', () => { child = null; if (state.source === 'quick') { state.url = ''; state.source = ''; } if (state.status !== 'error') state.status = 'off'; });
}

function stop() { if (child) { try { child.kill(); } catch {} child = null; } }
const info = () => ({ url: state.url, source: state.source, status: state.status, error: state.error });

module.exports = { start, stop, info, setUrl, state };
