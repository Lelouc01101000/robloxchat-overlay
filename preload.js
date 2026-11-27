'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Only these channels are reachable from the page.
contextBridge.exposeInMainWorld('overlay', {
  // main -> renderer
  onInfo: (cb) => ipcRenderer.on('overlay:info', (_e, info) => cb(info)),
  onTyping: (cb) => ipcRenderer.on('overlay:typing', (_e, on) => cb(Boolean(on))),
  onHover: (cb) => ipcRenderer.on('overlay:hover', (_e, over) => cb(Boolean(over))),
  onToggleChat: (cb) => ipcRenderer.on('overlay:toggle-chat', () => cb()),
  onAskQuit: (cb) => ipcRenderer.on('overlay:ask-quit', () => cb()),
  onNetState: (cb) => ipcRenderer.on('overlay:net-state', (_e, s) => cb(s)),
  onNetMessage: (cb) => ipcRenderer.on('overlay:net-message', (_e, m) => cb(m)),
  onNetNotice: (cb) => ipcRenderer.on('overlay:net-notice', (_e, n) => cb(n)),
  onSendFailed: (cb) => ipcRenderer.on('overlay:send-failed', (_e, p) => cb(p)),
  // renderer -> main
  submit: (text) => ipcRenderer.send('overlay:submit', String(text || '')),
  cancel: () => ipcRenderer.send('overlay:cancel'),
  requestTyping: () => ipcRenderer.send('overlay:request-typing'),
  setRegions: (r) => ipcRenderer.send('overlay:regions', r),
  requestRepaint: () => ipcRenderer.send('overlay:repaint'),
  uiClick: () => ipcRenderer.send('overlay:ui-click'),
  setChatOpen: (open) => ipcRenderer.send('overlay:set-chat-open', Boolean(open)),
  sendMessage: (m) =>
    ipcRenderer.send('overlay:send-message', {
      id: String((m && m.id) || ''),
      name: String((m && m.name) || ''),
      text: String((m && m.text) || ''),
      ts: Number(m && m.ts),
    }),
  quit: () => ipcRenderer.send('overlay:quit'),
});
