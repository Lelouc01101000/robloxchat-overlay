'use strict';

const $ = (id) => document.getElementById(id);
const el = {
  panel: $('panel'),
  messages: $('messages'),
  inputbar: $('inputbar'),
  input: $('input'),
  newPill: $('newPill'),
  chatBtn: $('chatBtn'),
  closeBtn: $('closeBtn'),
  unread: $('unread'),
  presence: $('presence'),
  ptext: $('ptext'),
  modal: $('modal'),
  cancelBtn: $('cancelBtn'),
  confirmBtn: $('confirmBtn'),
};

const SELF_COLOR = '#489ff8'; // Roblox-style blue
const NAME_COLORS = ['#ff7b6e', '#489ff8', '#6fdc8c', '#c99bff', '#ffae66', '#ffdd57', '#ffbcd6', '#e6d3a3'];
const FADE_OUT_MS = 1000; // keep in sync with the CSS transition
const FOCUS_GRACE_MS = 700; // time allowed for the window to actually receive focus
const SEEN_IDS_MAX = 5000; // remembered message ids (duplicate protection)
const CONNECT_HINT_MS = 10000; // how long the first connect may take before we explain why

const state = {
  typing: false,
  typingSince: 0,
  chatOpen: true,
  modalOpen: false,
  hoverPanel: false, // cursor is inside the chat area (reported by the main process)
  faded: false,
  fadeMs: 10000,
  maxMessages: 2000,
  friendName: 'Friend',
  selfName: 'You', // replaced by the display name from settings
  dev: false, // preview commands (/demo, /spam ...) only work with `npm run start:dev`
  net: { state: 'connecting', others: 0, attempt: 0, reason: '' },
  seen: new Set(), // ids of messages already shown (own + received)
  everConnected: false,
  lostNotified: false,
  lastReason: '',
  hintTimer: null,
  hotkey: '',
  fadeTimer: null,
  settleTimer: null,
  regionsTimer: null,
  focusWatch: null,
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Returns true if the id is new. Bounded so a long session cannot grow it forever.
function rememberId(id) {
  if (state.seen.has(id)) return false;
  state.seen.add(id);
  if (state.seen.size > SEEN_IDS_MAX) state.seen.delete(state.seen.values().next().value);
  return true;
}

function colorFor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return NAME_COLORS[h % NAME_COLORS.length];
}

// ---------------------------------------------------------------- scrolling
function isAtBottom() {
  const m = el.messages;
  return m.scrollHeight - m.scrollTop - m.clientHeight < 24;
}

function scrollToBottom() {
  el.messages.scrollTop = el.messages.scrollHeight;
  el.newPill.hidden = true;
}

el.messages.addEventListener('scroll', () => {
  if (isAtBottom()) el.newPill.hidden = true;
});
el.newPill.addEventListener('click', scrollToBottom);

// ---------------------------------------------------- click-through regions
// Tell the main process where this window must capture the mouse. Everywhere
// else clicks pass through to the game.
function rectOf(node) {
  const r = node.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

function sendRegions() {
  const capture = [rectOf(el.chatBtn), rectOf(el.closeBtn)];
  const wake = [];
  if (state.chatOpen) {
    const panel = rectOf(el.panel);
    wake.push(panel); // hovering here brings the frame + input bar back
    if (!state.faded) capture.push(panel); // only the visible frame takes the mouse
  }
  if (state.modalOpen) capture.push(rectOf(el.modal));
  window.overlay.setRegions({ capture, wake });
}

function publishRegions() {
  if (state.regionsTimer) return;
  state.regionsTimer = setTimeout(() => {
    state.regionsTimer = null;
    sendRegions();
  }, 0);
}

// ------------------------------------------------------- idle fade (frame only)
// Only the frame (panel background) and the input bar fade. Messages stay.
function canFade() {
  return state.chatOpen && state.fadeMs > 0 && !state.typing && !state.modalOpen && !state.hoverPanel;
}

function fadeOut() {
  if (!canFade()) return;
  state.faded = true;
  el.panel.classList.add('faded');
  publishRegions();
  clearTimeout(state.settleTimer);
  state.settleTimer = setTimeout(() => {
    if (!state.faded) return;
    scrollToBottom(); // next time the frame appears it shows the latest messages
    window.overlay.requestRepaint();
  }, FADE_OUT_MS + 100);
}

// Anything that should bring the frame back and restart the idle countdown.
function wake() {
  clearTimeout(state.fadeTimer);
  clearTimeout(state.settleTimer);
  if (state.faded) {
    state.faded = false;
    el.panel.classList.remove('faded');
    publishRegions();
  }
  if (canFade()) state.fadeTimer = setTimeout(fadeOut, state.fadeMs);
}

// ---------------------------------------------------------------- messages
// Message shape (same as the future network format): {id, name, text, ts}
function addMessage(msg, opts = {}) {
  const { self = false, system = false } = opts;
  const stick = self || isAtBottom(); // decide before the new row changes the height

  const row = document.createElement('div');
  row.className = system ? 'msg sys' : 'msg';
  if (!system) {
    const nameEl = document.createElement('span');
    nameEl.className = 'name';
    nameEl.style.color = self ? SELF_COLOR : colorFor(msg.name);
    nameEl.textContent = `${msg.name}:`;
    row.append(nameEl);
  }
  const textEl = document.createElement('span');
  textEl.textContent = msg.text; // textContent only, never innerHTML
  row.append(textEl);
  el.messages.append(row);

  // History cap: drop the oldest messages beyond maxMessages.
  while (el.messages.childElementCount > state.maxMessages) el.messages.firstElementChild.remove();

  if (stick) scrollToBottom();
  else if (state.chatOpen) el.newPill.hidden = false; // user is reading older messages

  if (state.chatOpen) wake();
  else if (!self && !system) el.unread.hidden = false;
}

const sys = (text) => addMessage({ id: uid(), name: 'System', text, ts: Date.now() }, { system: true });

// ---------------------------------------------------------------- presence / connection
function presenceView(n) {
  switch (n.state) {
    case 'connected': {
      const others = n.others | 0;
      const text = others === 0 ? `${state.friendName} offline` : others === 1 ? `${state.friendName} online` : `${others} friends online`;
      return { text, cls: others > 0 ? 'online' : '' };
    }
    case 'connecting': return { text: n.attempt > 0 ? 'Reconnecting\u2026' : 'Connecting\u2026', cls: 'busy' };
    case 'waiting': return { text: 'Reconnecting\u2026', cls: 'busy' };
    case 'failed': return { text: 'Connection failed', cls: 'error' };
    case 'unconfigured': return { text: 'Not set up', cls: '' };
    default: return { text: 'Offline', cls: '' };
  }
}

function renderPresence() {
  const v = presenceView(state.net);
  el.presence.classList.remove('online', 'busy', 'error');
  if (v.cls) el.presence.classList.add(v.cls);
  el.ptext.textContent = v.text;
}

// Chat messages for the moments that matter (not every state change).
function onNetState(s) {
  state.net = s;
  renderPresence();

  if (s.state === 'connected') {
    clearTimeout(state.hintTimer);
    if (!state.everConnected) sys('Connected.');
    else if (state.lostNotified) sys('Reconnected.');
    state.everConnected = true;
    state.lostNotified = false;
    state.lastReason = '';
    return;
  }

  if (s.state === 'unconfigured' || s.state === 'failed') {
    clearTimeout(state.hintTimer);
    if (s.reason && s.reason !== state.lastReason) sys(s.reason + (s.state === 'unconfigured' ? ' Tray icon > Open settings file, then restart.' : ''));
    state.lastReason = s.reason;
    return;
  }

  if (s.state === 'connecting' || s.state === 'waiting') {
    if (state.everConnected && !state.lostNotified) {
      state.lostNotified = true;
      sys('Connection lost. Reconnecting\u2026');
    }
    if (s.reason && s.reason !== state.lastReason) sys(s.reason);
    state.lastReason = s.reason;
    // First connection taking long (free servers sleep): explain once.
    if (!state.everConnected && !state.hintTimer) {
      state.hintTimer = setTimeout(() => {
        if (state.net.state !== 'connected') sys('Still connecting\u2026 a free server can take up to a minute to wake up.');
      }, CONNECT_HINT_MS);
    }
  }
}

// ------------------------------------------------------------ show / hide chat
function setChatOpen(open, persist = true) {
  state.chatOpen = open;
  el.panel.classList.toggle('closed', !open);
  document.body.classList.toggle('chat-closed', !open);
  if (open) {
    el.unread.hidden = true;
    state.faded = false;
    el.panel.classList.remove('faded');
    scrollToBottom();
    wake();
  } else {
    clearTimeout(state.fadeTimer);
    clearTimeout(state.settleTimer);
    el.newPill.hidden = true;
    window.overlay.requestRepaint();
  }
  if (persist) window.overlay.setChatOpen(open);
  if (!open && state.typing) leaveTyping();
  publishRegions();
}

el.chatBtn.addEventListener('click', () => {
  setChatOpen(!state.chatOpen);
  window.overlay.uiClick();
});

// Clicking the input bar starts typing (like Roblox's chat bar).
el.inputbar.addEventListener('mousedown', (e) => {
  if (state.typing) return; // already typing: let the input handle the click
  e.preventDefault();
  window.overlay.requestTyping();
});

// While typing, clicking elsewhere inside the chat must not steal focus from the input.
el.panel.addEventListener('mousedown', (e) => {
  if (state.typing && e.target !== el.input) e.preventDefault();
});

// ------------------------------------------------------- quit confirmation
function openModal() {
  if (state.typing) leaveTyping();
  state.modalOpen = true;
  el.modal.hidden = false;
  wake();
  publishRegions();
}

function closeModal() {
  state.modalOpen = false;
  el.modal.hidden = true;
  wake();
  publishRegions();
}

el.closeBtn.addEventListener('click', () => { openModal(); window.overlay.uiClick(); });
el.cancelBtn.addEventListener('click', () => { closeModal(); window.overlay.uiClick(); });
el.confirmBtn.addEventListener('click', () => window.overlay.quit());
el.modal.addEventListener('click', (e) => { if (e.target === el.modal) closeModal(); });
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.modalOpen) closeModal();
});

// ---------------------------------------------------------- preview commands
// Developer-only UI previews (`npm run start:dev`). Ignored in normal use, where a leading / is just text.
let demoTimers = [];

function runDemo() {
  demoTimers.forEach(clearTimeout);
  fakeNet(1);
  const lines = [
    [600, 'hey, are you in the lobby yet?'],
    [2200, 'wait for me, the map is still loading'],
    [4200, 'this overlay looks a lot like the real Roblox chat'],
    [6500, 'also testing a really long message to check that wrapping works properly and nothing overflows the panel'],
  ];
  demoTimers = lines.map(([t, text]) =>
    setTimeout(() => addMessage({ id: uid(), name: state.friendName, text, ts: Date.now() }), t)
  );
}

function fakeNet(others) {
  state.net = { state: 'connected', others, attempt: 0, reason: '' };
  renderPresence();
}

function handleCommand(text) {
  if (!state.dev) return false;
  if (text === '/demo') { runDemo(); return true; }
  if (text === '/online') { fakeNet(1); return true; }
  if (text === '/offline') { fakeNet(0); return true; }
  if (text === '/clear') { el.messages.textContent = ''; el.newPill.hidden = true; return true; }
  const spam = /^\/spam(?:\s+(\d{1,5}))?$/.exec(text); // /spam 300 -> test scrolling + history cap
  if (spam) {
    const n = Math.min(Number(spam[1] || 60), 20000);
    for (let i = 1; i <= n; i++) {
      addMessage({ id: uid(), name: state.friendName, text: `test message ${i}`, ts: Date.now() });
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------- sending / receiving
// Own message: shown right away (optimistic echo) and handed to the main process, which
// encodes and sends it. The relay never sends a message back to its author.
function sendChat(text) {
  if (state.net.state !== 'connected') {
    sys('Not connected, message not sent.');
    return;
  }
  const msg = { id: uid(), name: state.selfName, text, ts: Date.now() };
  rememberId(msg.id);
  addMessage(msg, { self: true });
  window.overlay.sendMessage(msg);
}

window.overlay.onNetState(onNetState);
window.overlay.onNetMessage((msg) => {
  if (!msg || !rememberId(msg.id)) return; // duplicate: ignore
  addMessage(msg);
});
window.overlay.onNetNotice((n) => {
  if (n && n.code === 'rate_limited') sys('Slow down, you are sending too fast.');
  else if (n && n.message) sys(n.message);
});
window.overlay.onSendFailed(() => sys('Message not delivered (connection lost).'));

// -------------------------------------------------------------- typing mode
// Default (idle) state: hint text in the box. Typing state: no hint, no highlight.
const idlePlaceholder = () => `To chat click here or press ${state.hotkey}`;

// Applies the typing UI state. Idempotent; used for both entering and leaving.
function applyTyping(on) {
  state.typing = on;
  document.body.classList.toggle('typing', on);
  el.input.placeholder = on ? '' : idlePlaceholder();
  el.input.value = '';
  if (on) {
    if (!state.chatOpen) setChatOpen(true);
    state.typingSince = Date.now();
    wake();
    scrollToBottom();
    el.input.focus();
    startFocusWatch();
  } else {
    stopFocusWatch();
    el.input.blur();
    wake();
  }
  publishRegions();
}

// Leave typing from the page side and make sure the main process agrees.
function leaveTyping() {
  applyTyping(false);
  window.overlay.cancel();
}

// While typing, the window must really own keyboard focus. If it loses it (you clicked
// the game, switched app, ...), return to the default state instead of staying "stuck".
function startFocusWatch() {
  stopFocusWatch();
  state.focusWatch = setInterval(() => {
    if (!state.typing) { stopFocusWatch(); return; }
    if (Date.now() - state.typingSince < FOCUS_GRACE_MS) return;
    if (!document.hasFocus()) leaveTyping();
    else if (document.activeElement !== el.input) el.input.focus();
  }, 150);
}

function stopFocusWatch() {
  clearInterval(state.focusWatch);
  state.focusWatch = null;
}

window.overlay.onTyping(applyTyping);

window.addEventListener('blur', () => {
  if (state.typing && Date.now() - state.typingSince >= FOCUS_GRACE_MS) leaveTyping();
});

el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const text = el.input.value.trim();
    if (text && !handleCommand(text)) sendChat(text);
    applyTyping(false);
    window.overlay.submit(text);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    leaveTyping();
  } else if (e.key === 'PageUp' || e.key === 'PageDown') {
    e.preventDefault();
    const dir = e.key === 'PageUp' ? -1 : 1;
    el.messages.scrollBy({ top: dir * el.messages.clientHeight * 0.9 });
  }
});

// ------------------------------------------------------- messages from main
window.overlay.onHover((over) => {
  state.hoverPanel = over;
  wake(); // hovering keeps/brings the frame back; leaving restarts the countdown
});

window.overlay.onToggleChat(() => setChatOpen(!state.chatOpen));
window.overlay.onAskQuit(openModal);

window.overlay.onInfo((info) => {
  const root = document.documentElement.style;
  root.setProperty('--opacity', String(info.opacity));
  root.setProperty('--font-size', `${info.fontSize}px`);
  root.setProperty('--line', `${Math.round(info.fontSize * 1.125)}px`);
  state.fadeMs = info.fadeSeconds * 1000;
  state.maxMessages = info.maxMessages;
  state.hotkey = info.hotkey;
  state.selfName = info.displayName || 'You';
  state.dev = Boolean(info.dev);
  el.input.placeholder = idlePlaceholder();
  setChatOpen(info.chatOpen, false);
  renderPresence();

  sys(`Chat ready. ${info.hotkey} to type, ${info.toggleHotkey} to show/hide.` +
    (state.dev ? ' Dev mode: /demo, /spam N, /online, /offline, /clear.' : ''));
  if (!info.typeHotkeyOk) sys(`Hotkey ${info.hotkey} could not be registered (used by another app). Change it in settings.json.`);
  if (!info.toggleHotkeyOk) sys(`Hotkey ${info.toggleHotkey} could not be registered. Change it in settings.json.`);
  publishRegions();
});
