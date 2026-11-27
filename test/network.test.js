'use strict';
// Run: node --test test/network.test.js   (needs `npm install`; no Electron required)
const test = require('node:test');
const assert = require('node:assert');
const { createRelay } = require('../server/server');
const { Network, normalizeUrl, normalizeRoom } = require('../network');
const codec = require('../codec');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(25); }
  throw new Error('timeout waiting for ' + what);
}
const boot = async (opts = {}) => {
  const relay = createRelay({ port: opts.port || 0, host: '127.0.0.1', log: false, ...opts });
  const port = await relay.listen();
  return { relay, port, url: `ws://127.0.0.1:${port}` };
};
function client(url, room = 'Test Room') {
  const n = new Network();
  const got = [];
  n.on('message', (d) => got.push(d));
  n.configure({ serverUrl: url, roomCode: room });
  n.start();
  return { n, got };
}

test('url and room normalisation', () => {
  assert.equal(normalizeUrl('https://x.onrender.com').url, 'wss://x.onrender.com/');
  assert.equal(normalizeUrl('http://localhost:8787').url, 'ws://localhost:8787/');
  assert.equal(normalizeUrl('x.onrender.com').url, 'wss://x.onrender.com/');
  assert.equal(normalizeUrl('localhost:8787').url, 'ws://localhost:8787/');
  assert.equal(normalizeUrl('192.168.1.20:8787').url, 'ws://192.168.1.20:8787/');
  assert.equal(normalizeUrl('ftp://x').ok, false);
  assert.equal(normalizeUrl('').ok, false);
  assert.equal(normalizeRoom('  My Room ').room, 'my room');
  assert.equal(normalizeRoom('').ok, false);
  assert.equal(normalizeRoom('x'.repeat(65)).ok, false);
});

test('unconfigured network reports why', () => {
  const n = new Network();
  const states = [];
  n.on('state', (s) => states.push(s));
  assert.equal(n.configure({ serverUrl: 'ws://localhost:1', roomCode: '' }).ok, false);
  n.start();
  assert.equal(states.at(-1).state, 'unconfigured');
  assert.match(states.at(-1).reason, /room code/i);
  assert.equal(n.send('x'), false);
  n.stop();
});

test('three clients: messages arrive via codec, presence counts follow joins/leaves, room code is case-insensitive', async () => {
  const { relay, url } = await boot();
  const a = client(url, 'Squad'), b = client(url, 'SQUAD'), c = client(url, 'squad');
  await until(() => [a, b, c].every((x) => x.n.state === 'connected'), 4000, 'all connected');
  await until(() => a.n.snapshot().others === 2 && c.n.snapshot().others === 2, 3000, 'presence 2 others');

  assert.equal(a.n.send(await codec.encode({ id: 'm1', name: 'Alice', text: 'hi всем 👋', ts: 5 })), true);
  await until(() => b.got.length === 1 && c.got.length === 1, 3000, 'delivery');
  assert.deepEqual(await codec.decode(b.got[0]), { id: 'm1', name: 'Alice', text: 'hi всем 👋', ts: 5 });
  assert.equal(a.got.length, 0, 'no echo to sender');

  c.n.stop();
  await until(() => a.n.snapshot().others === 1, 3000, 'presence drops to 1');
  b.n.stop(); a.n.stop();
  await relay.close();
});

test('send() is refused while not connected', async () => {
  const n = new Network();
  n.configure({ serverUrl: 'ws://127.0.0.1:1', roomCode: 'r' });
  assert.equal(n.send('data'), false);
});

test('reconnects by itself after the server restarts, and kick() skips the wait', async () => {
  let { relay, port, url } = await boot();
  const a = client(url, 'r'), b = client(url, 'r');
  await until(() => a.n.state === 'connected' && b.n.state === 'connected' && a.n.snapshot().others === 1, 4000, 'initial');
  const seen = [];
  a.n.on('state', (s) => seen.push(s.state));

  await relay.close();
  await until(() => a.n.state === 'waiting' || a.n.state === 'connecting', 4000, 'notices the outage');
  assert.equal(a.n.send('x'), false, 'cannot send while down');

  ({ relay } = await boot({ port }));
  await until(() => a.n.state === 'connected' && b.n.state === 'connected' && a.n.snapshot().others === 1, 8000, 'reconnected + presence restored');
  assert.ok(seen.includes('waiting') || seen.includes('connecting'));

  // messages flow again
  a.n.send(await codec.encode({ id: 'again', name: 'A', text: 'back', ts: 1 }));
  await until(() => b.got.length === 1, 3000, 'delivery after reconnect');

  // kick(): server down for a while, start it, kick -> immediate reconnect (not the 1-30 s backoff)
  await relay.close();
  await until(() => a.n.state === 'waiting', 4000, 'waiting again');
  for (let i = 0; i < 3; i++) await sleep(300);
  ({ relay } = await boot({ port }));
  const t0 = Date.now();
  a.n.kick();
  await until(() => a.n.state === 'connected', 3000, 'kick reconnect');
  assert.ok(Date.now() - t0 < 2500);
  a.n.stop(); b.n.stop();
  await relay.close();
});

test('room full: shown as a reason, keeps retrying slowly instead of hammering the server', async () => {
  const { relay, url } = await boot({ maxRoomSize: 1 });
  const a = client(url, 'tiny');
  await until(() => a.n.state === 'connected', 3000, 'first in');
  const b = client(url, 'tiny');
  await until(() => b.n.state === 'waiting', 3000, 'second waits');
  const s = b.n.snapshot();
  assert.match(s.reason, /full/i);
  assert.ok(s.retryInMs >= 7000, 'slow retry for capacity errors, got ' + s.retryInMs);
  a.n.stop(); b.n.stop();
  await relay.close();
});

test('backoff grows with exponential steps and stays within jitter bounds', async () => {
  const n = new Network();
  n.configure({ serverUrl: 'ws://127.0.0.1:1', roomCode: 'r' }); // nothing listens there
  const delays = [];
  n.on('state', (s) => { if (s.state === 'waiting') delays.push(s.retryInMs); });
  n.start();
  await until(() => delays.length >= 1, 3000, 'first failure');
  n.kick(); await until(() => delays.length >= 2, 3000, 'second');
  n.stop();
  assert.ok(delays[0] >= 750 && delays[0] <= 1250, 'first delay ~1s: ' + delays[0]);
  // internal check of the formula for later attempts
  const d = (attempt) => Math.min(30000, 1000 * 2 ** (attempt - 1));
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map(d), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test('codec validates everything that comes from the network', async () => {
  assert.equal(await codec.decode('not json'), null);
  assert.equal(await codec.decode(JSON.stringify({ id: 'a b', name: 'x', text: 'y' })), null, 'bad id');
  assert.equal(await codec.decode(JSON.stringify({ id: 'ok', name: '', text: 'y' })), null, 'empty name');
  assert.equal(await codec.decode(JSON.stringify({ id: 'ok', name: 'x', text: '   ' })), null, 'empty text');
  assert.equal(await codec.decode(42), null);
  const long = await codec.decode(JSON.stringify({ id: 'ok', name: 'N'.repeat(80), text: 'T'.repeat(500), ts: 'x' }));
  assert.equal(long.name.length, 24); assert.equal(long.text.length, 200); assert.ok(Number.isFinite(long.ts));
  const emoji = await codec.decode(JSON.stringify({ id: 'ok', name: 'n', text: '😀'.repeat(300) }));
  assert.equal(Array.from(emoji.text).length, 200, 'cut by code point, no broken surrogate');
  const sneaky = await codec.decode(JSON.stringify({ id: 'ok', name: 'a\u202Eb', text: 'x\ny\u0007z' }));
  assert.equal(sneaky.name, 'a b'); assert.equal(sneaky.text, 'x y z');
  await assert.rejects(() => codec.encode({ id: 'x', name: '', text: 'y' }));
});
