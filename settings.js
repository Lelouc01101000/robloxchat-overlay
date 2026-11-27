'use strict';

/**
 * Tiny JSON settings store in the per-user data folder (works the same in dev
 * and in a packaged app). Milestone 5 adds a Settings window on top of this.
 *   macOS:   ~/Library/Application Support/RobloxChat Overlay/settings.json
 *   Windows: %APPDATA%\RobloxChat Overlay\settings.json
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { cleanString, MAX_NAME } = require('./codec');

// Bump when default look/position changes: old saved visual settings are then reset once.
const SCHEMA = 2;
const VISUAL_KEYS = ['opacity', 'fontSize', 'offsetX', 'offsetY'];

const DEFAULTS = Object.freeze({
  hotkey: 'CommandOrControl+Alt+Y', // enter typing mode
  toggleHotkey: 'CommandOrControl+Alt+C', // show / hide chat ('' disables)
  fadeSeconds: 10, // 0 = never fade
  opacity: 0.55,
  fontSize: 15,
  offsetX: 6, // distance from the left edge of the primary display
  offsetY: 132, // distance from the top edge; 132 = windowed Roblox on a Mac (about 70 for fullscreen)
  maxMessages: 2000, // messages kept in memory (oldest are dropped; never saved to disk)
  chatOpen: true,
  // --- Milestone 3: networking (edit settings.json until the Settings window arrives in Milestone 5)
  displayName: 'MylaMeowMeow', // empty => a random "Player123" is generated and saved on first start
  serverUrl: 'ws://localhost:8787', // your deployed relay, e.g. wss://robloxchat-relay.onrender.com
  roomCode: 'hntiejgromwkefq', // everyone who should chat together uses the same room code (not case sensitive)
});

// Applied only when a --profile=NAME instance creates its settings file for the first time,
// so a second copy on the same computer does not fight the first over hotkeys and screen position.
const PROFILE_DEFAULTS = Object.freeze({
  hotkey: 'CommandOrControl+Alt+U',
  toggleHotkey: 'CommandOrControl+Alt+V',
  offsetX: 506,
});

const num = (min, max) => (v) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
const int = (min, max) => (v) => {
  const n = num(min, max)(v);
  return n === undefined ? undefined : Math.round(n);
};
const str = (v) => (typeof v === 'string' ? v.trim() : undefined);

const RULES = {
  hotkey: (v) => (str(v) ? str(v) : undefined),
  toggleHotkey: str,
  fadeSeconds: num(0, 600),
  opacity: num(0.1, 1),
  fontSize: num(10, 32),
  offsetX: num(0, 10000),
  offsetY: num(0, 10000),
  maxMessages: int(100, 20000),
  chatOpen: (v) => (typeof v === 'boolean' ? v : undefined),
  displayName: (v) => cleanString(v, MAX_NAME) || undefined,
  serverUrl: (v) => (typeof v === 'string' ? v.trim().slice(0, 300) : undefined),
  roomCode: (v) => (typeof v === 'string' ? v.trim().slice(0, 64) : undefined),
};

let data = { ...DEFAULTS };
let file = null;
let timer = null;

function init(profile = '') {
  file = path.join(app.getPath('userData'), 'settings.json');
  let needsWrite = false;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const stale = raw.version !== SCHEMA;
    if (stale) needsWrite = true;
    for (const [key, rule] of Object.entries(RULES)) {
      if (stale && VISUAL_KEYS.includes(key)) continue; // take the new defaults once
      const v = rule(raw[key]);
      if (v !== undefined) data[key] = v;
      if (!(key in raw)) needsWrite = true; // a key added by an update: write it so it can be edited
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      needsWrite = true;
      if (profile) Object.assign(data, PROFILE_DEFAULTS);
    } else {
      // Unreadable / invalid JSON: keep a copy so a hand edit is never lost.
      try { fs.copyFileSync(file, file + '.bak'); } catch (_) { /* ignore */ }
      needsWrite = true;
    }
  }
  if (!data.displayName) {
    data.displayName = `Player${100 + Math.floor(Math.random() * 900)}`;
    needsWrite = true;
  }
  if (needsWrite) saveNow();
}

function get(key) {
  return data[key];
}

function set(key, value) {
  const rule = RULES[key];
  if (!rule) return;
  const v = rule(value);
  if (v === undefined) return;
  data[key] = v;
  clearTimeout(timer);
  timer = setTimeout(saveNow, 300);
}

function saveNow() {
  clearTimeout(timer);
  timer = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: SCHEMA, ...data }, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error('settings save failed:', err.message);
  }
}

function flush() {
  if (timer) saveNow();
}

module.exports = { init, get, set, flush, filePath: () => file };
