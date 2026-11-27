'use strict';

/**
 * RobloxChat Overlay - main process
 *
 * A transparent, always-on-top window that is click-through everywhere except
 * the few regions the page reports (buttons, the visible chat panel, the quit
 * dialog). The cursor is polled here, so click-through never depends on
 * forwarded mouse events. Nothing here touches the Roblox process.
 *
 * Milestone 3: this process also owns the relay connection (network.js) and
 * the message codec (codec.js); the page only sees validated messages.
 */

const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  Tray,
  Menu,
  nativeImage,
  shell,
  powerMonitor,
} = require('electron');
const path = require('path');
const fs = require('fs');
const settings = require('./settings');
const codec = require('./codec');
const { Network } = require('./network');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

// Sized to match Roblox's own chat panel (about 475 x 312 css px below its tab bar):
// 30px toolbar + 6px gap + 312px panel, plus a 2px inset on every side.
const WIN_W = 480;
const WIN_H = 352;
const CURSOR_POLL_MS = 40;

// Command-line switches (cross-platform, work the same in npm scripts on macOS and Windows):
//   --profile=b   second independent instance on the same computer (own settings, own hotkeys)
//   --dev         enables the preview commands (/demo, /spam, ...)
const ARGS = process.argv.slice(1);
const argValue = (name) => {
  const hit = ARGS.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};
const PROFILE = (argValue('profile') || process.env.RC_PROFILE || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16);
const DEV_MODE = ARGS.includes('--dev') || process.env.RC_DEV === '1';
// Must happen before the single-instance lock and before anything reads userData.
if (PROFILE) app.setPath('userData', path.join(app.getPath('appData'), `RobloxChat Overlay (${PROFILE})`));

// Developer switches (not user settings).
const DEV = {
  // macOS focus return after typing: 'hide' (app.hide + showInactive) | 'blur'
  macReturn: process.env.RC_MAC_RETURN || 'hide',
  // macOS experimental: keep the Dock icon (may break "over fullscreen")
  macKeepDock: process.env.RC_MAC_KEEP_DOCK === '1',
};

// Full stack traces for any deprecation, so warnings can be traced to a line.
if (!app.isPackaged) process.traceDeprecation = true;
process.on('warning', (w) => log('NODE/ELECTRON WARNING:', w && w.stack ? w.stack : String(w)));

if (IS_WIN) app.setAppUserModelId('com.robloxchat.overlay');

let win = null;
let tray = null;
let typing = false;
let transitioning = false; // ignore blur events caused by our own transitions
let hotkeyState = { type: false, toggle: false };

// Relay connection. Received data is decoded one message at a time, in order.
const net = new Network((...a) => log(...a));
let rxChain = Promise.resolve();

// Click-through state (see evaluateCursor).
let regions = { capture: [], wake: [] };
let ignoring = true;
let hoverWake = false;
let cursorTimer = null;

// ---------------------------------------------------------------- logging
let logFile = null;
const pendingLogs = [];

function log(...args) {
  const line = `${new Date().toISOString()} ${args.join(' ')}`;
  console.log(line);
  if (!logFile) {
    pendingLogs.push(line);
    return;
  }
  try { fs.appendFileSync(logFile, line + '\n'); } catch (_) { /* never crash on logging */ }
}

function openLog() {
  logFile = path.join(app.getPath('userData'), 'overlay-debug.log');
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, pendingLogs.join('\n') + (pendingLogs.length ? '\n' : ''));
    pendingLogs.length = 0;
  } catch (_) { /* ignore */ }
}

function prettyHotkey(accel) {
  if (!accel) return '(off)';
  return accel
    .replace('CommandOrControl', IS_MAC ? 'Cmd' : 'Ctrl')
    .replace('Alt', IS_MAC ? 'Option' : 'Alt');
}

const typeHotkey = () => process.env.RC_HOTKEY || settings.get('hotkey');
// Temporary overrides (never saved): --name=  --room=  --server=   (env RC_NAME / RC_ROOM / RC_SERVER also work)
const selfName = () =>
  codec.cleanString(argValue('name') || process.env.RC_NAME || '', codec.MAX_NAME) || settings.get('displayName');
const netSettings = () => ({
  serverUrl: argValue('server') || process.env.RC_SERVER || settings.get('serverUrl'),
  roomCode: argValue('room') || process.env.RC_ROOM || settings.get('roomCode'),
});

// ----------------------------------------------------------------- window
function createWindow() {
  const d = screen.getPrimaryDisplay();

  win = new BrowserWindow({
    x: d.bounds.x + settings.get('offsetX'),
    y: d.bounds.y + settings.get('offsetY'),
    width: WIN_W,
    height: WIN_H,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    // Frameless macOS windows get system-rounded corners that clip anything we
    // draw near the edge (this cut off the corners of the blue typing border).
    roundedCorners: false,
    resizable: false,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Windows: not focusable while idle so clicking the chat never steals focus
    // from the game. Made focusable only while typing.
    focusable: !IS_WIN,
    show: false, // shown with showInactive() so launching never steals focus
    // macOS: an NSPanel floats over other apps' fullscreen Spaces and takes
    // clicks without activating our app.
    ...(IS_MAC ? { type: 'panel' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  assertOnTop();

  if (IS_MAC) {
    // Show over fullscreen apps and on every Space. Side effect: Electron turns
    // the process into an accessory (UIElement) app => no Dock icon / Cmd+Tab
    // entry. The overlay's own X button and the menu-bar item are how to quit.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: DEV.macKeepDock,
    });
    if (DEV.macKeepDock) app.dock.show();
    else app.dock.hide();
  }

  // Start fully click-through; regions reported by the page switch it per-area.
  ignoring = true;
  win.setIgnoreMouseEvents(true);

  // Hardening: the overlay never navigates or opens other windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', sendInfo);

  win.once('ready-to-show', () => {
    win.showInactive();
    assertOnTop();
    log('overlay shown', JSON.stringify(win.getBounds()));
  });

  win.on('blur', () => {
    if (typing && !transitioning) {
      log('window blurred while typing');
      exitTypingMode('blur');
    }
  });

  win.on('closed', () => { win = null; });

  cursorTimer = setInterval(() => {
    evaluateCursor();
    // Windows: other topmost windows can end up above us; re-raise gently.
    if (IS_WIN && win && !win.isDestroyed() && !typing && win.isVisible()) win.moveTop();
  }, CURSOR_POLL_MS);
}

function assertOnTop() {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(true, 'screen-saver');
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function sendInfo() {
  send('overlay:info', {
    hotkey: prettyHotkey(typeHotkey()),
    toggleHotkey: prettyHotkey(settings.get('toggleHotkey')),
    typeHotkeyOk: hotkeyState.type,
    toggleHotkeyOk: hotkeyState.toggle || !settings.get('toggleHotkey'),
    fadeSeconds: settings.get('fadeSeconds'),
    opacity: settings.get('opacity'),
    fontSize: settings.get('fontSize'),
    maxMessages: settings.get('maxMessages'),
    chatOpen: settings.get('chatOpen'),
    displayName: selfName(),
    dev: DEV_MODE,
    profile: PROFILE,
  });
  send('overlay:net-state', net.snapshot());
}

// ------------------------------------------------- click-through by region
// The page reports rectangles (window coordinates, CSS px = DIP):
//   capture: where the window must take mouse input (buttons, visible chat, dialog)
//   wake:    where hovering should make a faded chat reappear
// Every tick the cursor position is compared with them; the window ignores the
// mouse everywhere else, so clicks reach the game.
function inRects(p, rects) {
  for (const r of rects) {
    if (p.x >= r.x - 1 && p.x <= r.x + r.w + 1 && p.y >= r.y - 1 && p.y <= r.y + r.h + 1) return true;
  }
  return false;
}

function cleanRects(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 16)
    .map((r) => ({ x: Number(r && r.x), y: Number(r && r.y), w: Number(r && r.w), h: Number(r && r.h) }))
    .filter((r) => [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0);
}

function evaluateCursor() {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  const b = win.getContentBounds();
  const c = screen.getCursorScreenPoint();
  const p = { x: c.x - b.x, y: c.y - b.y };
  const inside = p.x >= 0 && p.y >= 0 && p.x <= b.width && p.y <= b.height;

  const wantIgnore = !(inside && inRects(p, regions.capture));
  if (wantIgnore !== ignoring) {
    ignoring = wantIgnore;
    win.setIgnoreMouseEvents(ignoring);
  }

  const wake = inside && inRects(p, regions.wake);
  if (wake !== hoverWake) {
    hoverWake = wake;
    send('overlay:hover', wake);
  }
}

// ------------------------------------------------------------ typing mode
// Typing needs keyboard focus only; mouse handling stays region-based, so
// clicking the game outside the chat still reaches the game (and ends typing).
function enterTypingMode() {
  if (!win || win.isDestroyed() || typing) return;
  typing = true;
  transitioning = true;
  log('ENTER typing mode');

  if (IS_WIN) win.setFocusable(true);
  if (IS_MAC) app.focus({ steal: true });
  win.show();
  win.focus();
  win.webContents.focus();
  send('overlay:typing', true);

  setTimeout(() => {
    transitioning = false;
    if (win && !win.isDestroyed()) log('typing: window focused =', win.isFocused());
  }, 250);
}

function exitTypingMode(reason) {
  if (!win || win.isDestroyed() || !typing) return;
  typing = false;
  transitioning = true;
  log('EXIT typing mode, reason =', reason);

  send('overlay:typing', false);

  if (reason === 'blur') {
    if (IS_WIN) win.setFocusable(false);
  } else {
    returnFocusToGame();
  }

  setTimeout(() => {
    transitioning = false;
    if (win && !win.isDestroyed()) {
      log('after exit: window focused =', win.isFocused(),
        '| focusedWindow =', BrowserWindow.getFocusedWindow() ? 'ours' : 'none');
    }
  }, 300);
}

function returnFocusToGame() {
  if (!win || win.isDestroyed()) return;
  if (IS_MAC) {
    if (DEV.macReturn === 'blur') {
      win.blur();
      return;
    }
    // Hiding the app makes macOS re-activate the previous app (Roblox); then the
    // overlay is put back on screen without activating us.
    app.hide();
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.showInactive();
      assertOnTop();
    }, 60);
  } else {
    // Windows: hiding hands activation to the next window in Z-order (the game).
    win.hide();
    win.setFocusable(false);
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.showInactive();
      assertOnTop();
    }, 30);
  }
}

// Safety net: if a click on a button ever leaves our window focused (it should
// not), give focus back to the game right away.
function releaseFocusIfIdle() {
  setTimeout(() => {
    if (!win || win.isDestroyed() || typing) return;
    if (win.isFocused()) {
      log('click left overlay focused -> returning focus to game');
      returnFocusToGame();
    }
  }, 60);
}

// ------------------------------------------------------- chat / quit actions
function toggleChat() {
  send('overlay:toggle-chat');
}

function requestQuit() {
  if (win && !win.isDestroyed()) {
    win.showInactive();
    send('overlay:ask-quit'); // confirmation dialog is drawn inside the overlay
  } else {
    app.quit();
  }
}

// ------------------------------------------------------------------- IPC
const fromOverlay = (e) => win && !win.isDestroyed() && e.sender === win.webContents;

ipcMain.on('overlay:submit', (e, text) => {
  if (!fromOverlay(e)) return;
  log('submit (length =', String(text || '').length + ')');
  exitTypingMode('submit');
});

ipcMain.on('overlay:cancel', (e) => {
  if (fromOverlay(e)) exitTypingMode('cancel');
});

ipcMain.on('overlay:request-typing', (e) => {
  if (fromOverlay(e)) enterTypingMode(); // user clicked the input bar
});

ipcMain.on('overlay:regions', (e, r) => {
  if (!fromOverlay(e)) return;
  regions = { capture: cleanRects(r && r.capture), wake: cleanRects(r && r.wake) };
  evaluateCursor();
});

ipcMain.on('overlay:repaint', (e) => {
  if (!fromOverlay(e)) return;
  const wc = win.webContents;
  if (typeof wc.invalidate === 'function') wc.invalidate();
});

ipcMain.on('overlay:ui-click', (e) => {
  if (fromOverlay(e)) releaseFocusIfIdle();
});

ipcMain.on('overlay:set-chat-open', (e, open) => {
  if (fromOverlay(e)) settings.set('chatOpen', Boolean(open));
});

// A chat message typed in the page. The name is always the configured display name.
ipcMain.on('overlay:send-message', async (e, m) => {
  if (!fromOverlay(e)) return;
  const id = m && typeof m.id === 'string' ? m.id.slice(0, 64) : '';
  let ok = false;
  try {
    const msg = codec.sanitize({ ...m, name: selfName() });
    if (msg) ok = net.send(await codec.encode(msg));
  } catch (err) {
    log('send failed:', err.message);
  }
  log('send', ok ? 'ok' : 'FAILED', '(length =', String((m && m.text) || '').length + ')');
  if (!ok) send('overlay:send-failed', { id });
});

ipcMain.on('overlay:quit', (e) => {
  if (!fromOverlay(e)) return;
  log('quit confirmed');
  app.quit();
});

// ------------------------------------------------------------------ tray
function statusLabel() {
  const s = net.snapshot();
  switch (s.state) {
    case 'connected':
      return s.others === 0 ? 'connected, nobody else here' : `connected, ${s.others} other${s.others === 1 ? '' : 's'} online`;
    case 'connecting': return s.attempt ? 'reconnecting...' : 'connecting...';
    case 'waiting': return 'reconnecting...';
    case 'failed': return 'connection failed';
    case 'unconfigured': return 'not set up (see settings file)';
    default: return 'offline';
  }
}

function updateTray() {
  if (!tray) return;
  const warn = [];
  if (!hotkeyState.type) warn.push(`type hotkey ${prettyHotkey(typeHotkey())} not registered`);
  const name = PROFILE ? `RobloxChat Overlay [${PROFILE}]` : 'RobloxChat Overlay';
  tray.setToolTip([name, statusLabel(), ...warn].join(' - '));

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Status: ${statusLabel()}`, enabled: false },
      { label: 'Reconnect now', click: () => net.restart() },
      { type: 'separator' },
      { label: `Type now (${prettyHotkey(typeHotkey())})`, click: () => setTimeout(enterTypingMode, 200) },
      { label: `Show / hide chat (${prettyHotkey(settings.get('toggleHotkey'))})`, click: toggleChat },
      { label: 'Open settings file', click: () => shell.showItemInFolder(settings.filePath()) },
      { label: 'Show debug log', click: () => logFile && shell.showItemInFolder(logFile) },
      { type: 'separator' },
      { label: 'Quit RobloxChat Overlay...', click: requestQuit },
    ])
  );
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  if (icon.isEmpty()) log('WARNING: tray icon asset missing');
  tray = new Tray(icon);
  updateTray();
  if (IS_WIN) tray.on('click', toggleChat);
}

// ---------------------------------------------------------------- network
function startNetwork() {
  net.on('state', (snap) => {
    send('overlay:net-state', snap);
    updateTray();
  });
  net.on('notice', (n) => send('overlay:net-notice', n));
  net.on('message', (data) => {
    rxChain = rxChain
      .then(async () => {
        const msg = await codec.decode(data);
        if (msg) send('overlay:net-message', msg);
        else log('dropped an undecodable message');
      })
      .catch((err) => log('receive error:', err.message));
  });

  const cfg = net.configure(netSettings());
  if (!cfg.ok) log('network not configured:', cfg.problem);
  net.start();

  // After sleep the old connection is usually dead: check it right away.
  powerMonitor.on('resume', () => { log('system resumed'); net.kick(); });
}

// ---------------------------------------------------------------- startup
function registerHotkey(accel, handler, label) {
  if (!accel) return false;
  try {
    const ok = globalShortcut.register(accel, handler);
    log(label, 'hotkey', accel, ok ? 'registered' : 'FAILED (already used by another app)');
    return ok;
  } catch (err) {
    log(label, 'hotkey', accel, 'INVALID:', err.message);
    return false;
  }
}

function start() {
  settings.init(PROFILE);
  openLog();
  log('start | platform =', process.platform, '| electron =', process.versions.electron,
    '| packaged =', app.isPackaged, '| macReturn =', DEV.macReturn, '| macKeepDock =', DEV.macKeepDock,
    '| profile =', PROFILE || '(none)', '| dev =', DEV_MODE);
  log('settings file:', settings.filePath());
  log('log file:', logFile);

  if (IS_MAC && !DEV.macKeepDock) app.dock.hide();

  hotkeyState.type = registerHotkey(typeHotkey(), () => (typing ? exitTypingMode('hotkey') : enterTypingMode()), 'type');
  hotkeyState.toggle = registerHotkey(settings.get('toggleHotkey'), toggleChat, 'toggle');

  createWindow();
  createTray();
  startNetwork();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(start);
}

// Tray app: closing/hiding windows must not quit it.
app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  net.stop(); // leave the room cleanly so friends see you go offline right away
  settings.flush();
});
app.on('will-quit', () => {
  clearInterval(cursorTimer);
  globalShortcut.unregisterAll();
});
