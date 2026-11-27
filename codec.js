'use strict';

/**
 * Message codec: the ONE place where a chat message becomes the opaque `data`
 * string that travels through the relay, and back.
 *
 *   Milestone 3: data = JSON of {id, name, text, ts}   (readable by the server)
 *   Milestone 4: encode()/decode() become AES-GCM encrypt/decrypt of the same JSON.
 *
 * Both functions are async on purpose so M4 can use WebCrypto without touching
 * any caller. Everything that comes from the network is re-validated here;
 * nothing received is ever trusted.
 */

const MAX_TEXT = 200;
const MAX_NAME = 24;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Control characters and bidi-override characters (used to disguise text) become spaces.
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  const s = value.replace(BAD_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('').trim(); // by code point: never cuts an emoji in half
}

/** Returns a clean {id,name,text,ts} or null if the object is not a valid message. */
function sanitize(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const id = typeof obj.id === 'string' && ID_RE.test(obj.id) ? obj.id : null;
  const name = cleanString(obj.name, MAX_NAME);
  const text = cleanString(obj.text, MAX_TEXT);
  if (!id || !name || !text) return null;
  const ts = Number.isFinite(obj.ts) ? obj.ts : Date.now();
  return { id, name, text, ts };
}

async function encode(msg) {
  const clean = sanitize(msg);
  if (!clean) throw new Error('invalid message');
  return JSON.stringify(clean);
}

async function decode(data) {
  if (typeof data !== 'string') return null;
  try {
    return sanitize(JSON.parse(data));
  } catch (_) {
    return null;
  }
}

module.exports = { encode, decode, sanitize, cleanString, MAX_TEXT, MAX_NAME };
