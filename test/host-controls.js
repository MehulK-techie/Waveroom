// Host & co-host controls, waiting room, persistent chat, polls, notes and the /health endpoint.
//   node test/host-controls.js
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const { WebSocket } = require('ws');

const PORT = Number(process.env.TEST_PORT || 3996);
const SERVER = process.env.WAVEROOM_SERVER || path.join(__dirname, '..', 'server.js');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(30); } return false; };

function client() {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const c = {
      ws,
      msgs: [],
      closed: false,
      last: (t) => [...c.msgs].reverse().find((m) => m.type === t),
      all: (t) => c.msgs.filter((m) => m.type === t),
      send: (o) => ws.send(JSON.stringify(o)),
      state: () => c.last('room-state'),
      peer: (id) => (c.last('room-state')?.peers || []).find((p) => p.id === id),
    };
    ws.on('message', (d, bin) => { if (!bin) c.msgs.push(JSON.parse(d.toString())); });
    ws.on('close', () => { c.closed = true; });
    ws.on('open', () => res(c));
    ws.on('error', rej);
  });
}

async function join(code, name) {
  const c = await client();
  c.send({ type: 'join-room', name, roomCode: code });
  await until(() => c.last('room-joined') || c.last('waiting') || c.last('error'));
  c.id = c.last('room-joined')?.peerId || c.last('welcome')?.peerId;
  return c;
}

function getJson(url) {
  return new Promise((resolve) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(body) }); } catch { resolve({ status: res.statusCode, json: null }); } });
    }).on('error', () => resolve({ status: 0, json: null }));
  });
}

(async () => {
  const srv = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HTTP_PORT: PORT, CLOUD_MODE: 'true', HOST_GRACE: 1500, PING_EVERY: 2000, WAVEROOM_PUBLIC_URL: 'https://relay.example.test/' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => srv.kill());

  let health = null;
  for (let i = 0; i < 100 && !(health && health.status === 200); i++) { await sleep(100); health = await getJson(`http://127.0.0.1:${PORT}/health`); }
  check('/health answers 200 with ok:true', health && health.status === 200 && health.json && health.json.ok === true, JSON.stringify(health));
  if (!health || health.status !== 200) process.exit(1);
  const info = await getJson(`http://127.0.0.1:${PORT}/api/server-info?room=ABCD`);
  check('server-info exposes WAVEROOM_PUBLIC_URL with the room code', info.json && info.json.publicUrl === 'https://relay.example.test/?room=ABCD', info.json && info.json.publicUrl);

  // ---- host + two guests
  const host = await client();
  host.send({ type: 'create-room', name: 'Hana' });
  await until(() => host.last('room-created'));
  const code = host.last('room-created').roomCode;
  host.id = host.last('room-created').peerId;
  const ann = await join(code, 'Ann');
  const bob = await join(code, 'Bob');
  await until(() => host.state()?.peers.length === 3);
  check('two guests join', host.state().peers.length === 3);
  check('joining guest receives room extras (chat history, polls, notes)', !!ann.last('room-extras'));

  // ---- guests cannot use host powers
  ann.send({ type: 'mod-action', action: 'mute', targetId: bob.id });
  ann.send({ type: 'room-setting', key: 'locked', value: true });
  await sleep(200);
  check('guest cannot mute others', !bob.last('force-mute'));
  check('guest cannot lock the room', host.state().locked === false);

  // ---- co-host promotion
  host.send({ type: 'mod-action', action: 'cohost', targetId: ann.id, enabled: true });
  await until(() => host.peer(ann.id)?.isCoHost);
  check('host promotes a co-host', host.peer(ann.id)?.isCoHost === true);
  ann.send({ type: 'mod-action', action: 'cohost', targetId: bob.id, enabled: true });
  ann.send({ type: 'mod-action', action: 'mute', targetId: host.id });
  await sleep(200);
  check('co-host cannot promote co-hosts', !host.peer(bob.id)?.isCoHost);
  check('co-host cannot moderate the host', !host.last('force-mute'));

  // ---- mute participant + allow unmute
  bob.send({ type: 'media-presence', micOn: true, camOn: true });
  await until(() => host.peer(bob.id)?.micOn);
  ann.send({ type: 'mod-action', action: 'mute', targetId: bob.id });
  await until(() => bob.last('force-mute'));
  check('co-host mutes a participant', !!bob.last('force-mute') && host.peer(bob.id)?.micOn === false);
  host.send({ type: 'room-setting', key: 'allowUnmute', value: false });
  await until(() => host.state()?.allowUnmute === false);
  const muteCount = bob.all('force-mute').length;
  bob.send({ type: 'media-presence', micOn: true });
  await until(() => bob.all('force-mute').length > muteCount);
  check('"allow participants to unmute" off: server keeps a muted guest muted', host.peer(bob.id)?.micOn === false && bob.all('force-mute').length > muteCount);
  host.send({ type: 'room-setting', key: 'allowUnmute', value: true });
  await until(() => host.state()?.allowUnmute === true);
  bob.send({ type: 'media-presence', micOn: true });
  await until(() => host.peer(bob.id)?.micOn === true);
  check('guest can unmute again when allowed', host.peer(bob.id)?.micOn === true);

  // ---- camera off, spotlight, hands
  host.send({ type: 'mod-action', action: 'cam-off', targetId: bob.id });
  await until(() => bob.last('force-cam-off'));
  check('host turns off a participant camera', !!bob.last('force-cam-off') && host.peer(bob.id)?.camOn === false);
  host.send({ type: 'spotlight', targetId: bob.id });
  await until(() => bob.state()?.spotlightId === bob.id);
  check('spotlight for everyone reaches guests', bob.state().spotlightId === bob.id);
  bob.send({ type: 'raise-hand', raised: true });
  await sleep(20);
  ann.send({ type: 'raise-hand', raised: true });
  await until(() => host.peer(ann.id)?.handRaised && host.peer(bob.id)?.handRaised);
  check('raise-hand queue keeps order', host.peer(bob.id).handRaisedAt <= host.peer(ann.id).handRaisedAt && host.peer(bob.id).handRaisedAt > 0);
  host.send({ type: 'mod-action', action: 'lower-hand', targetId: bob.id });
  await until(() => !host.peer(bob.id)?.handRaised);
  check('host lowers one hand', host.peer(bob.id).handRaised === false && !!bob.last('hand-lowered'));
  host.send({ type: 'lower-all-hands' });
  await until(() => !host.peer(ann.id)?.handRaised);
  check('lower all hands', host.state().peers.every((p) => !p.handRaised));

  // ---- screen-share permission + stop share
  host.send({ type: 'room-setting', key: 'allowScreenShare', value: false });
  await until(() => host.state()?.allowGuestShare === false);
  bob.send({ type: 'stream-status', streamMode: 'screen' });
  await until(() => bob.last('force-stop-share'));
  check('screen share off: guest share is refused', host.state().streamMode === 'idle' && !!bob.last('force-stop-share'));
  host.send({ type: 'room-setting', key: 'allowScreenShare', value: true });
  await until(() => host.state()?.allowGuestShare === true);
  bob.send({ type: 'stream-status', streamMode: 'screen' });
  await until(() => host.state()?.streamMode === 'screen');
  host.send({ type: 'mod-action', action: 'stop-share', targetId: bob.id });
  await until(() => host.state()?.streamMode === 'idle');
  check('host stops a participant screen share', host.state().streamMode === 'idle');

  // ---- chat: history, replies, reactions, chat permission
  ann.send({ type: 'chat', text: 'see `npm test` at https://example.com' });
  await until(() => bob.last('chat'));
  const first = bob.last('chat').message;
  check('chat message has id, timestamp and text', first && first.id && first.ts > 0 && first.text.includes('`npm test`'));
  bob.send({ type: 'chat', text: 'on it', replyTo: first.id });
  await until(() => ann.all('chat').length >= 2);
  check('reply threads keep the parent id', ann.last('chat').message.replyTo === first.id);
  bob.send({ type: 'chat-react', messageId: first.id, reaction: 'ship' });
  bob.send({ type: 'chat-react', messageId: first.id, reaction: 'not-allowed' });
  await until(() => ann.last('chat-update'));
  check('emoji reactions (+1/bug/ship/fire only)', JSON.stringify(ann.last('chat-update').message.reactions) === JSON.stringify({ ship: ['Bob'] }));
  host.send({ type: 'room-setting', key: 'allowChat', value: false });
  await until(() => host.state()?.allowChat === false);
  const before = host.all('chat').length;
  bob.send({ type: 'chat', text: 'blocked?' });
  await sleep(200);
  check('chat off: guest messages are dropped', host.all('chat').length === before);
  host.send({ type: 'room-setting', key: 'allowChat', value: true });
  await until(() => host.state()?.allowChat === true);
  const late = await join(code, 'Late');
  const hist = late.last('room-extras');
  check('late joiner gets persisted session chat', hist && hist.chat.length === 2 && hist.chat[0].reactions.ship[0] === 'Bob');

  // ---- polls
  ann.send({ type: 'poll-create', question: 'Ship today?', options: ['Yes', 'No', ''] });
  await until(() => bob.last('polls'));
  const poll = bob.last('polls').polls[0];
  check('quick poll created with 2 options', poll && poll.options.length === 2);
  bob.send({ type: 'poll-vote', pollId: poll.id, option: 0 });
  late.send({ type: 'poll-vote', pollId: poll.id, option: 0 });
  await until(() => (host.last('polls')?.polls[0].options[0].votes.length || 0) === 2);
  bob.send({ type: 'poll-vote', pollId: poll.id, option: 1 });
  await until(() => host.last('polls')?.polls[0].options[1].votes.length === 1);
  const p2 = host.last('polls').polls[0];
  check('poll votes are live and one per person', p2.options[0].votes.length === 1 && p2.options[1].votes.length === 1);
  late.send({ type: 'poll-close', pollId: poll.id });
  await sleep(150);
  check('only creator or host can close a poll', host.last('polls').polls[0].closed === false);
  host.send({ type: 'poll-close', pollId: poll.id });
  await until(() => host.last('polls')?.polls[0].closed);
  check('host closes a poll', host.last('polls').polls[0].closed === true);

  // ---- notes & decisions
  bob.send({ type: 'notes-update', text: 'Agenda\n- release' });
  await until(() => host.last('notes'));
  check('shared notes sync', host.last('notes').notes === 'Agenda\n- release');
  host.send({ type: 'decision-add', text: 'Ship v6.1 on Friday' });
  await until(() => bob.last('decisions'));
  check('call decisions sync', bob.last('decisions').decisions[0].text === 'Ship v6.1 on Friday');

  // ---- remove from room
  host.send({ type: 'mod-action', action: 'remove', targetId: late.id });
  await until(() => late.closed);
  check('host removes a participant', !!late.last('removed') && late.closed);
  await until(() => !host.peer(late.id));
  check('removed participant leaves the people list', !host.peer(late.id));

  // ---- waiting room + lock
  host.send({ type: 'room-setting', key: 'waitingRoom', value: true });
  await until(() => host.state()?.waitingRoom === true);
  const k1 = await join(code, 'Knock1');
  check('waiting room: guest waits instead of joining', !!k1.last('waiting') && !k1.last('room-joined'));
  await until(() => host.last('knock'));
  check('hosts hear the knock and see the waiting list', host.last('knock')?.name === 'Knock1' && host.state().waiting?.length === 1);
  check('guests do not see the waiting list', bob.state().waiting === undefined);
  host.send({ type: 'admit', peerId: host.last('knock').peerId });
  await until(() => k1.last('room-joined'));
  check('admit lets the guest in', !!k1.last('room-joined'));
  const k2 = await join(code, 'Knock2');
  await until(() => ann.last('knock')?.name === 'Knock2');
  ann.send({ type: 'deny', peerId: ann.last('knock').peerId });
  await until(() => k2.closed);
  check('co-host denies a guest', !!k2.last('denied') && k2.closed);
  const k3 = await join(code, 'Knock3');
  const k4 = await join(code, 'Knock4');
  await until(() => host.state()?.waiting?.length === 2);
  host.send({ type: 'admit-all' });
  await until(() => k3.last('room-joined') && k4.last('room-joined'));
  check('admit all', !!k3.last('room-joined') && !!k4.last('room-joined'));
  host.send({ type: 'room-setting', key: 'locked', value: true });
  await until(() => host.state()?.locked === true);
  const k5 = await join(code, 'Knock5');
  check('locked room turns new guests away', /locked/i.test(k5.last('error')?.message || ''));

  // ---- mute all (co-host)
  ann.send({ type: 'mute-all' });
  await until(() => k3.last('force-mute'));
  check('co-host can mute all (host stays unmuted)', !!k3.last('force-mute') && !host.last('force-mute'));

  for (const c of [host, ann, bob, k1, k3, k4, k5]) { try { c.ws.close(); } catch {} }
  srv.kill();
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})();
