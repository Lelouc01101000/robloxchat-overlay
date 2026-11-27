'use strict';

/**
 * RobloxChat relay server.
 *
 * A deliberately dumb message switch:
 *  - clients join ONE room (an opaque string) and everything they send is
 *    forwarded to the OTHER clients in the same room, never anywhere else;
 *  - no history is kept (a message exists only while it is being forwarded);
 *  - the server never looks inside `data`. In Milestone 3 it is readable JSON,
 *    from Milestone 4 on it is ciphertext, and this file does not change;
 *  - per-connection rate limit, size limits, join timeout, heartbeat, and
 *    per-IP connection limits keep a free-tier instance from being abused.
 *
 * Wire protocol (JSON text frames, protocol version 1):
 *   client -> server  {t:'join', v:1, room:'<string 1-128 chars>'}
 *                     {t:'msg', data:'<string up to maxData chars>'}
 *   server -> client  {t:'joined', n:<members in room, including you>}
 *                     {t:'presence', n:<members in room, including you>}
 *                     {t:'msg', data:'...'}                 (from someone else)
 *                     {t:'error', code, message, fatal?}
 *
 * Run:  node server.js        (PORT, HOST, MAX_ROOM_SIZE, TRUST_PROXY, LOG env vars)
 */

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const DEFAULTS = Object.freeze({
  port: 8787,
  host: '0.0.0.0',
  maxPayload: 16 * 1024, // largest raw frame accepted (bytes)
  maxData: 8192, // largest `data` string a client may send (chars)
  maxRoomSize: 16, // members per room
  maxRooms: 5000, // rooms alive at once
  maxConnsPerIp: 20, // simultaneous connections per IP
  maxConnectsPerMinute: 60, // new connections per IP per minute
  joinTimeoutMs: 10_000, // a connection must join within this time
  heartbeatMs: 30_000, // ping interval; a client that misses one pong is dropped
  rateCapacity: 10, // burst of frames allowed per connection ...
  rateRefillPerSec: 2, // ... refilled at this speed (sustained ~120 msgs/min)
  maxViolations: 50, // rate-limit violations before the connection is closed
  maxBufferedBytes: 1 << 20, // a client this far behind is dropped
  trustProxy: false, // use X-Forwarded-For (true when behind Render/Fly/etc.)
  log: true,
});

const ROOM_RE = /^[^\u0000-\u001f\u007f]{1,128}$/u; // any printable text, 1-128 chars

function createRelay(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const rooms = new Map(); // room -> Set<WebSocket>
  const ipConns = new Map(); // ip -> open connection count
  const ipAttempts = new Map(); // ip -> { start, count }

  const log = (...a) => { if (cfg.log) console.log(new Date().toISOString(), ...a); };
  // Room codes are never logged; only a short hash so two lines can be correlated.
  const tag = (room) => crypto.createHash('sha256').update(room).digest('hex').slice(0, 6);

  const httpServer = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/health' || url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end('{"ok":true}');
    } else if (url === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('RobloxChat relay is running. Connect with the RobloxChat Overlay app (WebSocket).\n');
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
    }
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: cfg.maxPayload,
    perMessageDeflate: false,
  });

  const clientIp = (req) => {
    if (cfg.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (xff) return String(xff).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  };

  const sendJson = (ws, obj) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };
  const sendError = (ws, code, message, fatal = false) =>
    sendJson(ws, fatal ? { t: 'error', code, message, fatal: true } : { t: 'error', code, message });

  function broadcast(room, frame, except) {
    const members = rooms.get(room);
    if (!members) return;
    for (const peer of members) {
      if (peer === except || peer.readyState !== WebSocket.OPEN) continue;
      if (peer.bufferedAmount > cfg.maxBufferedBytes) { peer.terminate(); continue; }
      peer.send(frame);
    }
  }

  function leave(ws) {
    const room = ws.room;
    if (!room) return;
    ws.room = null;
    const members = rooms.get(room);
    if (!members) return;
    members.delete(ws);
    if (members.size === 0) {
      rooms.delete(room);
      log('room', tag(room), 'closed (empty)');
    } else {
      broadcast(room, JSON.stringify({ t: 'presence', n: members.size }));
      log('room', tag(room), 'left, members =', members.size);
    }
  }

  function takeToken(ws) {
    const b = ws.bucket;
    const now = Date.now();
    b.tokens = Math.min(cfg.rateCapacity, b.tokens + ((now - b.last) / 1000) * cfg.rateRefillPerSec);
    b.last = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function handleJoin(ws, msg) {
    if (ws.room) return sendError(ws, 'already_joined', 'Already in a room.');
    if (msg.v !== 1) return sendError(ws, 'bad_version', 'Unsupported protocol version.', true), ws.close(1008, 'bad version');
    if (typeof msg.room !== 'string' || !ROOM_RE.test(msg.room)) {
      return sendError(ws, 'bad_join', 'Invalid room code.', true), ws.close(1008, 'bad join');
    }
    let members = rooms.get(msg.room);
    if (!members) {
      if (rooms.size >= cfg.maxRooms) {
        return sendError(ws, 'server_busy', 'Server is full, try again later.', true), ws.close(1013, 'busy');
      }
      members = new Set();
    }
    if (members.size >= cfg.maxRoomSize) {
      return sendError(ws, 'room_full', 'This room is full.', true), ws.close(1008, 'room full');
    }
    rooms.set(msg.room, members);
    members.add(ws);
    ws.room = msg.room;
    clearTimeout(ws.joinTimer);
    sendJson(ws, { t: 'joined', n: members.size });
    broadcast(msg.room, JSON.stringify({ t: 'presence', n: members.size }), ws);
    log('room', tag(msg.room), 'joined, members =', members.size);
  }

  function handleMessage(ws, raw, isBinary) {
    if (isBinary) { sendError(ws, 'bad_message', 'Text frames only.', true); return ws.close(1003, 'binary'); }

    if (!takeToken(ws)) {
      ws.violations += 1;
      const now = Date.now();
      if (now - ws.lastRateNotice > 2000) {
        ws.lastRateNotice = now;
        sendError(ws, 'rate_limited', 'You are sending too fast; message dropped.');
      }
      if (ws.violations > cfg.maxViolations) ws.close(1008, 'rate limit');
      return;
    }

    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch (_) { msg = null; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return sendError(ws, 'bad_message', 'Invalid frame.');

    if (msg.t === 'join') return handleJoin(ws, msg);

    if (msg.t === 'msg') {
      if (!ws.room) return sendError(ws, 'not_joined', 'Join a room first.');
      if (typeof msg.data !== 'string' || msg.data.length < 1 || msg.data.length > cfg.maxData) {
        return sendError(ws, 'bad_message', 'Message data missing or too large.');
      }
      broadcast(ws.room, JSON.stringify({ t: 'msg', data: msg.data }), ws);
      return;
    }

    sendError(ws, 'bad_message', 'Unknown frame type.');
  }

  wss.on('connection', (ws, req) => {
    const ip = clientIp(req);
    ws.on('error', () => { /* a 'close' event always follows */ });

    // Per-IP: reconnect floods and too many simultaneous sockets.
    const now = Date.now();
    let att = ipAttempts.get(ip);
    if (!att || now - att.start > 60_000) att = { start: now, count: 0 };
    att.count += 1;
    ipAttempts.set(ip, att);
    const open = ipConns.get(ip) || 0;
    if (att.count > cfg.maxConnectsPerMinute || open >= cfg.maxConnsPerIp) {
      sendError(ws, 'too_many_connections', 'Too many connections from your address.', true);
      ws.close(1013, 'too many connections');
      return;
    }
    ipConns.set(ip, open + 1);
    ws.counted = ip;

    ws.room = null;
    ws.isAlive = true;
    ws.violations = 0;
    ws.lastRateNotice = 0;
    ws.bucket = { tokens: cfg.rateCapacity, last: now };
    ws.joinTimer = setTimeout(() => {
      if (!ws.room) { sendError(ws, 'join_timeout', 'No join received in time.', true); ws.close(1008, 'join timeout'); }
    }, cfg.joinTimeoutMs);

    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw, isBinary) => handleMessage(ws, raw, isBinary));
    ws.on('close', () => {
      clearTimeout(ws.joinTimer);
      leave(ws);
      const c = (ipConns.get(ws.counted) || 1) - 1;
      if (c <= 0) ipConns.delete(ws.counted); else ipConns.set(ws.counted, c);
    });
  });

  // Heartbeat: drops half-open connections (sleeping laptops, lost wifi) so presence stays truthful.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) { /* ignore */ }
    }
    const cutoff = Date.now() - 120_000; // forget old per-IP counters
    for (const [ip, a] of ipAttempts) if (a.start < cutoff) ipAttempts.delete(ip);
  }, cfg.heartbeatMs);
  heartbeat.unref();

  return {
    httpServer,
    wss,
    cfg,
    stats: () => ({ rooms: rooms.size, clients: wss.clients.size }),
    listen: () =>
      new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(cfg.port, cfg.host, () => resolve(httpServer.address().port));
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.close(1001, 'server shutting down');
        wss.close(() => httpServer.close(() => resolve()));
        setTimeout(() => { for (const ws of wss.clients) ws.terminate(); httpServer.closeAllConnections?.(); }, 1500).unref();
      }),
  };
}

module.exports = { createRelay, DEFAULTS };

if (require.main === module) {
  const relay = createRelay({
    port: Number(process.env.PORT) || DEFAULTS.port,
    host: process.env.HOST || DEFAULTS.host,
    maxRoomSize: Number(process.env.MAX_ROOM_SIZE) || DEFAULTS.maxRoomSize,
    trustProxy: process.env.TRUST_PROXY === '1',
    log: process.env.LOG !== '0',
  });
  relay.listen().then((port) => {
    console.log(`RobloxChat relay listening on ${relay.cfg.host}:${port}  (health: /health)`);
  });
  const stop = (sig) => {
    console.log(`${sig} received, shutting down`);
    relay.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
