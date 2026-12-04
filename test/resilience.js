// Sprint 8D resilience: host grace + resume with the secret host key, explicit leave, and the
// WebSocket heartbeat that prunes half-open sockets.   node test/resilience.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { WebSocket } = require('ws');

const PORT = 3997;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return Date.now() - t0; await sleep(50); } return -1; };

function client() {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const c = { ws, msgs: [], last: (t) => [...c.msgs].reverse().find((m) => m.type === t), send: (o) => ws.send(JSON.stringify(o)) };
    ws.on('message', (d, bin) => { if (!bin) c.msgs.push(JSON.parse(d.toString())); });
    ws.on('open', () => res(c));
    ws.on('error', rej);
  });
}

// ---- source checks on the browser client
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
check('client: exponential backoff with jitter, capped at 15 s', /Math\.min\(15000, 500 \* 2 \*\* attempt\)/.test(app) && /Math\.random\(\)/.test(app));
check('client: no fixed 2 s reconnect left', !/connectAndEnter\(state\.mode, state\.roomCode\), 2000\)/.test(app));
check('client: half-open watchdog closes a silent socket', /Date\.now\(\) - lastMsgAt > SILENT_MS/.test(app));
check('client: leave/pagehide stop every track and close every peer', /function releaseMedia\(\)[\s\S]*getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)[\s\S]*pc\.close\(\)/.test(app) && /addEventListener\('pagehide'[\s\S]{0,80}releaseMedia\(\)/.test(app));
check('client: refresh rejoins from sessionStorage', /sessionStorage\.getItem\(SESSION_KEY\)/.test(app) && /Refresh survival/.test(app));

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HTTP_PORT: PORT, CLOUD_MODE: 'true', HOST_GRACE: 1500, PING_EVERY: 500 },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => srv.kill());
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    await sleep(100);
    up = await new Promise((r) => { const w = new WebSocket(`ws://127.0.0.1:${PORT}`); w.on('open', () => { w.close(); r(true); }); w.on('error', () => r(false)); });
  }
  check('server starts', up);
  if (!up) process.exit(1);

  // host creates, guest joins
  const host = await client();
  host.send({ type: 'create-room', name: 'Host', roomCode: 'TEST8D' });
  await until(() => host.last('room-created'), 3000);
  const created = host.last('room-created');
  check('create-room returns a 32-char host key', created && /^[0-9a-f]{32}$/.test(created.hostKey || ''));
  const code = created.roomCode;
  const guest = await client();
  guest.send({ type: 'join-room', name: 'Guest', roomCode: code });
  await until(() => guest.last('room-joined'), 3000);
  check('guest joins', !!guest.last('room-joined'));

  // host drops (refresh): guest must NOT be kicked during the grace period
  host.ws.terminate();
  await sleep(600);
  check('host drop: room survives during the grace period', !guest.last('host-left'));

  // a stranger can't take over the room with a wrong key
  const thief = await client();
  thief.send({ type: 'create-room', name: 'X', roomCode: code, resumeKey: 'f'.repeat(32) });
  await until(() => thief.last('room-created'), 3000);
  check('wrong host key gets a different room', thief.last('room-created') && thief.last('room-created').roomCode !== code);
  thief.ws.close();

  // the real host comes back with the key
  const host2 = await client();
  host2.send({ type: 'create-room', name: 'Host', roomCode: code, resumeKey: created.hostKey });
  await until(() => host2.last('room-created'), 3000);
  const resumed = host2.last('room-created');
  check('host resumes the same room with its key', resumed && resumed.resumed === true && resumed.roomCode === code);
  await sleep(1500);
  check('resumed host is not torn down when the old grace timer would have fired', !guest.last('host-left'));

  // heartbeat: a guest whose socket goes silent is pruned (< 10 s)
  const sleeper = await client();
  sleeper.send({ type: 'join-room', name: 'Sleepy', roomCode: code });
  await until(() => sleeper.last('room-joined'), 3000);
  const sleeperId = sleeper.last('room-joined').peerId;
  sleeper.ws._socket.pause();
  const took = await until(() => { const st = host2.last('room-state'); return st && !st.peers.some((p) => p.id === sleeperId) && host2.msgs.some((m) => m.type === 'peer-left' && m.peerId === sleeperId); }, 10000);
  check('a half-open guest is pruned within 10 s', took >= 0, `took ${took}`);
  check('an idle but alive guest stays', guest.ws.readyState === WebSocket.OPEN);

  // deliberate leave by the host ends the room at once (no grace)
  host2.send({ type: 'leave' });
  const ended = await until(() => guest.last('host-left'), 1000);
  check('host leave ends the room immediately', ended >= 0 && ended < 1000, `took ${ended}`);

  // grace expiry: a host that never returns ends the room
  const h3 = await client();
  h3.send({ type: 'create-room', name: 'H3' });
  await until(() => h3.last('room-created'), 3000);
  const g3 = await client();
  g3.send({ type: 'join-room', name: 'G3', roomCode: h3.last('room-created').roomCode });
  await until(() => g3.last('room-joined'), 3000);
  h3.ws.terminate();
  const gone = await until(() => g3.last('host-left'), 4000);
  check('a host that never returns ends the room after the grace period', gone >= 1000, `took ${gone}`);

  guest.ws.close(); g3.ws.close();
  srv.kill();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
