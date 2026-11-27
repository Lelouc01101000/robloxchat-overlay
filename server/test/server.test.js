'use strict';
// Run: node server/test/server.test.js   (needs only `ws`, Node >= 20)
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const WebSocket = require('ws');
const { createRelay } = require('../server');

async function boot(opts = {}) {
  const relay = createRelay({ port: 0, host: '127.0.0.1', log: false, ...opts });
  const port = await relay.listen();
  return { relay, port, url: `ws://127.0.0.1:${port}` };
}

// Client helper: collects every frame, lets tests await a matching one.
function connect(url) {
  const ws = new WebSocket(url);
  const frames = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    frames.push(f);
    for (const w of [...waiters]) if (w.pred(f)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(f); }
  });
  const c = {
    ws, frames,
    open: new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); }),
    closed: new Promise((res) => ws.once('close', (code) => res(code))),
    send: (o) => ws.send(JSON.stringify(o)),
    raw: (s) => ws.send(s),
    next: (pred, ms = 1500) => {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(new Error('timeout waiting for frame; got ' + JSON.stringify(frames))); } }, ms);
      });
    },
    join: async (room) => { c.send({ t: 'join', v: 1, room }); return c.next((f) => f.t === 'joined'); },
    close: () => ws.close(),
  };
  return c;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (port, path) => new Promise((res, rej) => http.get({ port, host: '127.0.0.1', path }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res({ status: r.statusCode, body: b })); }).on('error', rej));

test('health endpoint answers 200', async () => {
  const { relay, port } = await boot();
  const r = await get(port, '/health');
  assert.equal(r.status, 200);
  assert.match(r.body, /"ok":true/);
  assert.equal((await get(port, '/nope')).status, 404);
  await relay.close();
});

test('room messaging: relayed to others only, never echoed, never leaks to other rooms', async () => {
  const { relay, url } = await boot();
  const a = connect(url), b = connect(url), c = connect(url), other = connect(url);
  await Promise.all([a.open, b.open, c.open, other.open]);
  assert.equal((await a.join('room-1')).n, 1);
  assert.equal((await b.join('room-1')).n, 2);
  await a.next((f) => f.t === 'presence' && f.n === 2);
  assert.equal((await c.join('room-1')).n, 3); // 3+ people work
  await other.join('room-2');

  a.send({ t: 'msg', data: 'hello from a' });
  assert.equal((await b.next((f) => f.t === 'msg')).data, 'hello from a');
  assert.equal((await c.next((f) => f.t === 'msg')).data, 'hello from a');
  await sleep(150);
  assert.equal(a.frames.filter((f) => f.t === 'msg').length, 0, 'sender must not get an echo');
  assert.equal(other.frames.filter((f) => f.t === 'msg').length, 0, 'other room must not receive');
  await relay.close();
});

test('presence follows joins and leaves, empty rooms are removed, no history for latecomers', async () => {
  const { relay, url } = await boot();
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  await a.join('r');
  await b.join('r');
  a.send({ t: 'msg', data: 'old message' });
  await b.next((f) => f.t === 'msg');
  b.close();
  await a.next((f) => f.t === 'presence' && f.n === 1);
  const late = connect(url);
  await late.open;
  await late.join('r');
  await sleep(150);
  assert.equal(late.frames.filter((f) => f.t === 'msg').length, 0, 'no history is replayed');
  a.close(); late.close();
  await sleep(150);
  assert.equal(relay.stats().rooms, 0);
  await relay.close();
});

test('protocol errors: msg before join, bad frames, bad join, binary', async () => {
  const { relay, url } = await boot();
  let c = connect(url); await c.open;
  c.send({ t: 'msg', data: 'x' });
  assert.equal((await c.next((f) => f.t === 'error')).code, 'not_joined');
  c.raw('not json');
  await c.next((f) => f.code === 'bad_message');
  c.send({ t: 'wat' });
  await sleep(50);
  assert.ok(c.frames.filter((f) => f.code === 'bad_message').length >= 2);
  c.close();

  c = connect(url); await c.open;
  c.send({ t: 'join', v: 1, room: '' });
  const e = await c.next((f) => f.t === 'error');
  assert.equal(e.code, 'bad_join'); assert.equal(e.fatal, true);
  await c.closed;

  c = connect(url); await c.open;
  c.send({ t: 'join', v: 99, room: 'ok' });
  assert.equal((await c.next((f) => f.t === 'error')).code, 'bad_version');
  await c.closed;

  c = connect(url); await c.open;
  c.ws.send(Buffer.from([1, 2, 3]));
  assert.equal(await c.closed, 1003);
  await relay.close();
});

test('size limits: oversize data rejected (connection survives), oversize frame closes with 1009', async () => {
  const { relay, url } = await boot({ maxData: 100, maxPayload: 1024 });
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  await a.join('r'); await b.join('r');
  a.send({ t: 'msg', data: 'x'.repeat(101) });
  assert.equal((await a.next((f) => f.t === 'error')).code, 'bad_message');
  a.send({ t: 'msg', data: 'x'.repeat(100) });
  assert.equal((await b.next((f) => f.t === 'msg')).data.length, 100);
  a.raw('y'.repeat(5000));
  assert.equal(await a.closed, 1009);
  await relay.close();
});

test('rate limit drops excess messages and tells the sender', async () => {
  const { relay, url } = await boot({ rateCapacity: 4, rateRefillPerSec: 0.0001 });
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  await a.join('r'); await b.join('r'); // join used 1 token for a
  for (let i = 0; i < 8; i++) a.send({ t: 'msg', data: 'm' + i });
  await a.next((f) => f.code === 'rate_limited');
  await sleep(200);
  assert.equal(b.frames.filter((f) => f.t === 'msg').length, 3, 'only 3 messages fit the bucket');
  await relay.close();
});

test('sustained abuse gets the connection closed', async () => {
  const { relay, url } = await boot({ rateCapacity: 2, rateRefillPerSec: 0.0001, maxViolations: 5 });
  const a = connect(url); await a.open; await a.join('r');
  for (let i = 0; i < 30; i++) a.send({ t: 'msg', data: 'spam' });
  assert.equal(await a.closed, 1008);
  await relay.close();
});

test('room capacity is enforced', async () => {
  const { relay, url } = await boot({ maxRoomSize: 2 });
  const a = connect(url), b = connect(url), c = connect(url);
  await Promise.all([a.open, b.open, c.open]);
  await a.join('r'); await b.join('r');
  c.send({ t: 'join', v: 1, room: 'r' });
  assert.equal((await c.next((f) => f.t === 'error')).code, 'room_full');
  await c.closed;
  await relay.close();
});

test('connection that never joins is closed', async () => {
  const { relay, url } = await boot({ joinTimeoutMs: 200 });
  const c = connect(url); await c.open;
  assert.equal((await c.next((f) => f.t === 'error')).code, 'join_timeout');
  assert.equal(await c.closed, 1008);
  await relay.close();
});

test('per-IP connection limit', async () => {
  const { relay, url } = await boot({ maxConnsPerIp: 2 });
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  const c = connect(url); await c.open;
  assert.equal((await c.next((f) => f.t === 'error')).code, 'too_many_connections');
  a.close();
  await sleep(150);
  const d = connect(url); await d.open;
  assert.equal((await d.join('r')).n, 1, 'slot is released when a client leaves');
  await relay.close();
});

test('heartbeat removes dead clients so presence stays true', async () => {
  const { relay, url } = await boot({ heartbeatMs: 100 });
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  await a.join('r'); await b.join('r');
  b.ws.pong = () => {}; // simulate a frozen peer that stops answering pings
  b.ws._receiver.removeAllListeners('ping');
  b.ws.on('ping', () => {});
  await a.next((f) => f.t === 'presence' && f.n === 1, 1500);
  await relay.close();
});

test('unicode room codes and text round-trip', async () => {
  const { relay, url } = await boot();
  const a = connect(url), b = connect(url);
  await Promise.all([a.open, b.open]);
  await a.join('комната-🎮'); await b.join('комната-🎮');
  a.send({ t: 'msg', data: 'привет 👋' });
  assert.equal((await b.next((f) => f.t === 'msg')).data, 'привет 👋');
  await relay.close();
});
