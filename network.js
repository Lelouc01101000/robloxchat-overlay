'use strict';

/**
 * Relay client (runs in the Electron main process; the page never touches the
 * network or the room settings).
 *
 * Responsibilities: connect, join the room, keep the connection healthy
 * (heartbeat), reconnect with exponential backoff + jitter, report state and
 * presence, and move opaque `data` strings in and out. It knows nothing about
 * chat messages; see codec.js for that.
 *
 * Events:
 *   'state'   snapshot()   whenever anything the UI shows changes
 *   'message' data         a `data` string from another member
 *   'notice'  {code,message}  non-fatal server notices (e.g. rate_limited)
 *
 * States: idle | unconfigured | connecting | connected | waiting (backing off) | failed (will not retry)
 */

const WebSocket = require('ws');
const { EventEmitter } = require('events');

const PROTOCOL = 1;
const HANDSHAKE_TIMEOUT_MS = 60_000; // free hosts can need ~1 minute to wake up
const JOIN_TIMEOUT_MS = 15_000;
const PING_EVERY_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const FRIENDLY = {
  room_full: 'The room is full.',
  server_busy: 'The server is busy.',
  too_many_connections: 'Too many connections from this address.',
  join_timeout: 'The server did not answer in time.',
  bad_join: 'The room code was rejected by the server.',
  bad_version: 'The app and the server are different versions.',
};
const PERMANENT = new Set(['bad_join', 'bad_version']); // retrying cannot help
const SLOW_RETRY = new Set(['room_full', 'server_busy', 'too_many_connections']); // back off harder

/** Accepts wss://host, ws://host, https://host, http://host, or a bare host. */
function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) return { ok: false, problem: 'No server address is set (serverUrl in settings.json).' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(s);
    s = (local ? 'ws://' : 'wss://') + s;
  }
  s = s.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  try {
    const u = new URL(s);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error('protocol');
    return { ok: true, url: u.toString() };
  } catch (_) {
    return { ok: false, problem: `The server address "${String(input).trim()}" is not valid.` };
  }
}

/** Room codes are case-insensitive for convenience. */
function normalizeRoom(input) {
  const room = String(input || '').trim().toLowerCase();
  if (!room) return { ok: false, problem: 'No room code is set (roomCode in settings.json).' };
  if (room.length > 64) return { ok: false, problem: 'The room code is too long (64 characters at most).' };
  return { ok: true, room };
}

class Network extends EventEmitter {
  constructor(log = () => {}) {
    super();
    this.log = log;
    this.cfg = null;
    this.problem = '';
    this.ws = null;
    this.stopped = true;
    this.state = 'idle';
    this.others = 0;
    this.attempt = 0;
    this.retryInMs = 0;
    this.reason = '';
    this.fatalReason = '';
    this.timers = { retry: null, join: null, ping: null, pong: null };
    this._last = '';
  }

  /** @returns {{ok:boolean, problem?:string}} */
  configure({ serverUrl, roomCode }) {
    const u = normalizeUrl(serverUrl);
    const r = normalizeRoom(roomCode);
    if (!u.ok || !r.ok) {
      this.cfg = null;
      this.problem = (!u.ok ? u.problem : r.problem);
      return { ok: false, problem: this.problem };
    }
    this.cfg = { url: u.url, room: r.room };
    this.problem = '';
    return { ok: true };
  }

  snapshot() {
    return {
      state: this.state,
      others: this.state === 'connected' ? this.others : 0,
      attempt: this.attempt,
      retryInMs: this.state === 'waiting' ? this.retryInMs : 0,
      reason: this.reason,
    };
  }

  _set(state, extra = {}) {
    this.state = state;
    if ('reason' in extra) this.reason = extra.reason;
    if ('retryInMs' in extra) this.retryInMs = extra.retryInMs;
    const snap = this.snapshot();
    const key = JSON.stringify(snap);
    if (key === this._last) return;
    this._last = key;
    this.log('net state:', state, snap.reason ? `(${snap.reason})` : '', state === 'connected' ? `others=${snap.others}` : '');
    this.emit('state', snap);
  }

  start() {
    this.stopped = false;
    this.fatalReason = '';
    this.attempt = 0;
    if (!this.cfg) {
      this._set('unconfigured', { reason: this.problem || 'Chat is not set up.' });
      return;
    }
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(1000, 'bye'); } catch (_) { /* ignore */ }
      setTimeout(() => { try { ws.terminate(); } catch (_) { /* ignore */ } }, 1000).unref();
    }
    this.others = 0;
    this._set('idle', { reason: '', retryInMs: 0 });
  }

  restart() {
    this.stop();
    this.start();
  }

  /** Called after the computer wakes up or the user asks: do not wait for the next heartbeat. */
  kick() {
    if (this.stopped) return;
    if (this.state === 'waiting') {
      clearTimeout(this.timers.retry);
      this.attempt = 0;
      this._connect();
    } else if (this.state === 'connected') {
      this._ping(5_000);
    }
  }

  /** Send an opaque data string to everyone else in the room. */
  send(data) {
    if (this.state !== 'connected' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ t: 'msg', data }));
      return true;
    } catch (_) {
      return false;
    }
  }

  // ------------------------------------------------------------ internals
  _clearTimers() {
    for (const k of Object.keys(this.timers)) {
      clearTimeout(this.timers[k]);
      clearInterval(this.timers[k]);
      this.timers[k] = null;
    }
  }

  _connect() {
    if (this.stopped || !this.cfg) return;
    clearTimeout(this.timers.retry);
    this._set('connecting', { reason: this.reason, retryInMs: 0 });

    let ws;
    try {
      ws = new WebSocket(this.cfg.url, {
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: 16 * 1024,
        perMessageDeflate: false,
      });
    } catch (err) {
      this.log('net: cannot create socket:', err.message);
      this._retry('bad address');
      return;
    }
    this.ws = ws;
    const mine = () => this.ws === ws && !this.stopped;

    ws.on('open', () => {
      if (!mine()) { ws.terminate(); return; }
      ws.send(JSON.stringify({ t: 'join', v: PROTOCOL, room: this.cfg.room }));
      this.timers.join = setTimeout(() => {
        if (mine() && this.state !== 'connected') { this.log('net: join timed out'); ws.terminate(); }
      }, JOIN_TIMEOUT_MS);
    });

    ws.on('message', (raw, isBinary) => {
      if (!mine() || isBinary) return;
      let f;
      try { f = JSON.parse(raw.toString('utf8')); } catch (_) { return; }
      if (!f || typeof f !== 'object') return;
      this._onFrame(f);
    });

    ws.on('pong', () => { clearTimeout(this.timers.pong); this.timers.pong = null; });

    // Errors are always followed by 'close', which does the handling.
    ws.on('error', (err) => this.log('net: socket error:', err.code || err.message));

    ws.on('close', (code) => {
      if (this.ws !== ws) return; // an old socket we already replaced
      this.ws = null;
      clearTimeout(this.timers.join);
      clearInterval(this.timers.ping);
      clearTimeout(this.timers.pong);
      this.others = 0;
      if (this.stopped) return;
      if (this.fatalReason) {
        this._set('failed', { reason: this.fatalReason });
        return;
      }
      this._retry(this.reason, code);
    });
  }

  _onFrame(f) {
    switch (f.t) {
      case 'joined':
        clearTimeout(this.timers.join);
        this.attempt = 0;
        this.others = Math.max(0, (Number(f.n) || 1) - 1);
        this._startHeartbeat();
        this._set('connected', { reason: '', retryInMs: 0 });
        break;
      case 'presence':
        if (this.state === 'connected') {
          this.others = Math.max(0, (Number(f.n) || 1) - 1);
          this._set('connected');
        }
        break;
      case 'msg':
        if (this.state === 'connected' && typeof f.data === 'string') this.emit('message', f.data);
        break;
      case 'error': {
        const code = String(f.code || '');
        const text = FRIENDLY[code] || String(f.message || 'Server error.');
        this.log('net: server error:', code);
        if (PERMANENT.has(code)) {
          this.fatalReason = text;
        } else if (f.fatal) {
          this.reason = text; // shown while retrying
          this.lastFatalCode = code;
        } else {
          this.emit('notice', { code, message: text });
        }
        break;
      }
      default:
        break;
    }
  }

  _startHeartbeat() {
    clearInterval(this.timers.ping);
    this.timers.ping = setInterval(() => this._ping(PONG_TIMEOUT_MS), PING_EVERY_MS);
  }

  _ping(timeoutMs) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    clearTimeout(this.timers.pong);
    this.timers.pong = setTimeout(() => {
      this.log('net: no pong, dropping the connection');
      try { ws.terminate(); } catch (_) { /* ignore */ }
    }, timeoutMs);
    try { ws.ping(); } catch (_) { /* ignore */ }
  }

  _retry(reason, code) {
    if (this.stopped) return;
    this.attempt += 1;
    let base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.attempt - 1));
    if (SLOW_RETRY.has(this.lastFatalCode)) base = Math.max(base, 10_000);
    this.lastFatalCode = '';
    const delay = Math.round(base * (0.75 + Math.random() * 0.5)); // jitter: 75%..125%
    this.log(`net: connection closed (code ${code || 'n/a'}), retry #${this.attempt} in ${delay} ms`);
    this._set('waiting', { reason: reason || '', retryInMs: delay });
    this.timers.retry = setTimeout(() => this._connect(), delay);
  }
}

module.exports = { Network, normalizeUrl, normalizeRoom };
