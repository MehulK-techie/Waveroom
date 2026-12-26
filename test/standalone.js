// Server features added for the standalone app: room modes, TURN credentials per room token, consent for recording and
// clipping, synced local files, host reconnect media re-sync.   node test/standalone.js
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const { WebSocket } = require('ws');

const PORT = 3994;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(20); } return false; };
function client() {
  return new Promise((res, rej) => {
    const ws = new WebSocket(BASE.replace('http', 'ws'));
    const c = { ws, msgs: [], last: (t) => [...c.msgs].reverse().find((m) => m.type === t), all: (t) => c.msgs.filter((m) => m.type === t), state: () => c.last('room-state'), send: (o) => ws.send(JSON.stringify(o)) };
    ws.on('message', (d, bin) => { if (!bin) c.msgs.push(JSON.parse(d.toString())); });
    ws.on('open', () => res(c));
    ws.on('error', rej);
  });
}
const ice = (token, headers = {}) => fetch(`${BASE}/api/ice-servers`, { headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });

(async () => {
  // ---- token unit checks (same module the server uses)
  const { issueRoomToken, verifyRoomToken, TOKEN_TTL_MS } = require('../ice');
  const t = issueRoomToken('ABCD', 'p1', 1000);
  check('token: valid until it expires', verifyRoomToken(t, 1000 + TOKEN_TTL_MS - 1).ok && verifyRoomToken(t, 1000 + TOKEN_TTL_MS).error === 'expired');
  const forged = `${Buffer.from(JSON.stringify({ r: 'WXYZ', p: 'p1', e: 9e15 })).toString('base64url')}.${t.split('.')[1]}`;
  check('token: a changed body is rejected', verifyRoomToken(forged).error === 'signature');
  check('token: junk is rejected', ['', 'x', 'a.b.c', null].every((v) => !verifyRoomToken(v).ok));

  const srv = spawn(process.execPath, [process.env.WAVEROOM_SERVER || path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HTTP_PORT: PORT, CLOUD_MODE: 'true', HOST_GRACE: 3000, TURN_URLS: 'turns:turn.test:443?transport=tcp', TURN_SECRET: 's3cret', TURN_TTL: 600, CLOUDFLARE_TURN_KEY_ID: '' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  process.on('exit', () => srv.kill());
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(60); up = await fetch(`${BASE}/health`).then((r) => r.ok, () => false); }
  check('server starts', up);

  const host = await client();
  host.send({ type: 'create-room', name: 'Host', roomCode: 'MODE1', mode: 'movie' });
  await until(() => host.state());
  const { roomCode: code, token, hostKey } = host.last('room-created');
  check('a room can start in Movie Night', host.state().mode === 'movie');
  const guest = await client();
  guest.send({ type: 'join-room', name: 'Gita', roomCode: code });
  await until(() => guest.state());

  // ---- modes
  guest.send({ type: 'set-mode', mode: 'music' });
  await sleep(80);
  check('guests cannot switch the mode', guest.state().mode === 'movie');
  host.send({ type: 'set-mode', mode: 'nonsense' });
  host.send({ type: 'set-mode', mode: 'music' });
  check('the host switches the mode for everyone', await until(() => guest.state().mode === 'music'));
  const list = await (await fetch(`${BASE}/api/rooms`)).json();
  check('room list has mode, lock and initials, not guest names', list.rooms[0].mode === 'music' && list.rooms[0].locked === false && list.rooms[0].avatars.join('') === 'HG' && !JSON.stringify(list).includes('Gita'));

  // ---- TURN credentials
  const anon = await (await ice()).json();
  check('ICE without a token: STUN only', anon.relay === false && anon.relayAvailable === true && !JSON.stringify(anon).includes('turn'));
  check('ICE with a bad token: 401', (await ice('nope.nope')).status === 401);
  const mine = await (await ice(token)).json();
  const turn = mine.iceServers.find((s) => s.username);
  const left = Number(turn && turn.username) - Date.now() / 1000;
  check('ICE with a room token: credentials that expire with TURN_TTL', mine.relay && mine.provider === 'coturn' && left > 590 && left <= 601, `left ${left}`);
  check('the shared secret never leaves the server', !JSON.stringify(mine).includes('s3cret'));
  const gToken = guest.last('room-joined').token;
  check('a guest token works while in the room', (await ice(gToken)).status === 200);

  // ---- cross-origin: only loopback pages
  const own = await ice('', { Origin: 'http://127.0.0.1:3000' });
  const evil = await ice('', { Origin: 'https://evil.example' });
  check('only loopback pages get CORS access', own.headers.get('access-control-allow-origin') === 'http://127.0.0.1:3000' && !evil.headers.get('access-control-allow-origin'));

  // ---- consent
  guest.send({ type: 'clip-ready', active: true });
  check('everyone sees who keeps a clip buffer', await until(() => host.state().peers.find((p) => p.name === 'Gita').clipReady));
  guest.send({ type: 'recording', active: true });
  await until(() => host.state().peers.find((p) => p.name === 'Gita').recording);
  host.send({ type: 'room-setting', key: 'allowRecording', value: false });
  host.send({ type: 'room-setting', key: 'allowClipping', value: false });
  await until(() => guest.all('force-stop-capture').length === 2);
  const g = host.state().peers.find((p) => p.name === 'Gita');
  check('turning recording and clipping off stops them at once', guest.all('force-stop-capture').length === 2 && !g.recording && !g.clipReady);
  guest.send({ type: 'recording', active: true });
  await until(() => guest.all('force-stop-capture').length === 3);
  check('a guest cannot start again while it is off', !host.state().peers.find((p) => p.name === 'Gita').recording);

  // ---- synced local file and playback authority
  host.send({ type: 'queue-add-local', name: 'Movie.mkv', size: 1234, clientRef: 'r1' });
  await until(() => guest.last('queue-play'));
  const item = guest.last('queue-play').item;
  check('a local file is announced by name and size only', item.kind === 'local-file' && item.title === 'Movie.mkv' && item.size === 1234 && !item.mediaUrl);
  host.send({ type: 'queue-sync', paused: false, positionSec: 50 });
  await until(() => guest.last('queue-sync'));
  const before = guest.all('queue-sync').length;
  guest.send({ type: 'queue-sync', paused: true, positionSec: 3 });
  await until(() => guest.all('queue-sync').length > before);
  check('a guest without control is put back on the host clock', guest.last('queue-sync').playback.positionSec === 50 && guest.last('queue-sync').playback.paused === false);
  guest.send({ type: 'ping', t: 1 });
  await until(() => guest.last('pong'));
  check('pong carries the server clock', Math.abs(guest.last('pong').serverTime - Date.now()) < 1000);

  // ---- host changes network: new socket, new peer id
  const oldId = host.last('room-created').peerId;
  host.ws.terminate();
  await sleep(50);
  const host2 = await client();
  host2.send({ type: 'create-room', name: 'Host', roomCode: code, resumeKey: hostKey });
  await until(() => guest.msgs.some((m) => m.type === 'peer-joined' && m.resumed));
  check('guests drop the old host connection and are told the new one', guest.msgs.some((m) => m.type === 'peer-left' && m.peerId === oldId) && guest.last('peer-joined').peerId === host2.last('room-created').peerId);
  check('the old host token stops working', (await ice(token)).status === 403);
  guest.ws.close();
  await sleep(80);
  check('a guest who left loses relay access', (await ice(gToken)).status === 403);

  host2.ws.close();
  srv.kill();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
