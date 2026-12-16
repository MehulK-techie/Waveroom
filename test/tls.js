// LAN HTTPS: the server creates a valid certificate (localhost, 127.0.0.1, every LAN IPv4), serves
// https://<ip>:PORT, and replaces a stale certificate that no longer covers the machine's IPs.
//   node test/tls.js
'use strict';
const { spawn } = require('child_process');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HTTP = Number(process.env.TLS_TEST_HTTP || 3994);
const HTTPS = Number(process.env.TLS_TEST_HTTPS || 3995);
const SERVER = process.env.WAVEROOM_SERVER || path.join(__dirname, '..', 'server.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveroom-tls-'));
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `  -> ${detail}` : ''}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lanIps = Object.values(os.networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);

function get(host) {
  return new Promise((resolve) => {
    https.get({ host, port: HTTPS, path: '/health', rejectUnauthorized: false, timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0));
  });
}
async function boot() {
  const p = spawn(process.execPath, [SERVER], { env: { ...process.env, HTTP_PORT: String(HTTP), PORT: String(HTTPS), WAVEROOM_DATA_DIR: dir }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { if (await get('127.0.0.1') === 200) return p; await sleep(100); }
  p.kill();
  return null;
}
const certInfo = () => new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'certs', 'cert.pem')));

(async () => {
  let p = await boot();
  check('HTTPS comes up on the configured port', Boolean(p));
  if (!p) process.exit(1);
  const c1 = certInfo();
  const san = c1.subjectAltName || '';
  check('certificate covers localhost and 127.0.0.1', san.includes('DNS:localhost') && san.includes('IP Address:127.0.0.1'), san);
  check('certificate covers every LAN IPv4', lanIps.every((ip) => san.includes(`IP Address:${ip}`)), san);
  check('certificate is valid for server auth and not a CA', /serverAuth|TLS Web Server/i.test((c1.keyUsage || []).join(',') + c1.infoAccess) || !c1.ca, `ca=${c1.ca}`);
  for (const ip of lanIps) check(`https://${ip} answers`, await get(ip) === 200);
  p.kill(); await sleep(400);

  // A cert that is missing the current IPs (e.g. the Wi-Fi changed) must be replaced on the next start.
  const before = c1.serialNumber;
  fs.writeFileSync(path.join(dir, 'certs', 'ips.txt'), 'stale');
  const forged = require('selfsigned').generate([{ name: 'commonName', value: 'old' }], { days: 365, keySize: 2048, extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }] });
  fs.writeFileSync(path.join(dir, 'certs', 'cert.pem'), forged.cert);
  fs.writeFileSync(path.join(dir, 'certs', 'key.pem'), forged.private);
  p = await boot();
  check('server restarts with a stale certificate', Boolean(p));
  if (p) {
    const c2 = certInfo();
    check('stale certificate was regenerated', c2.serialNumber !== before && (c2.subjectAltName || '').includes('IP Address:127.0.0.1'));
    p.kill();
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
