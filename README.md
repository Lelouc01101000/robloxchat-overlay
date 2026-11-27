# RobloxChat Overlay: v0.3.0 (Milestone 3: relay server + multi-person chat)

A private chat for you and your friends while you play Roblox. It is a **separate transparent window** that sits on top of the game and looks like Roblox's own chat. It never touches the Roblox process and never types into it.

Works for **2 or more people** in the same room, on **macOS and Windows**.

> **Status.** Milestones 1-3 are in. Messages now travel between computers through a relay server.
> **They are not encrypted yet** (the relay can read them). End-to-end encryption is Milestone 4.
> Until then, use a long random room code and do not send anything private.

---

## 1. What you need

| | macOS | Windows |
|---|---|---|
| **Node.js 22 or newer** | `brew install node` or the installer from <https://nodejs.org> | Installer from <https://nodejs.org> (LTS), then **open a new** terminal |
| Check it | `node -v` (must print v22 or higher) | `node -v` |
| Terminal | Terminal.app | PowerShell or Command Prompt |

Windows PowerShell tip: if `npm` says *"running scripts is disabled on this system"*, run this once and retry:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`

---

## 2. Install or update (clean reinstall)

Unzip `robloxchat-overlay-m3.0.zip`. If you already have the project folder, you can unzip over it (say "Replace"); your settings live outside the folder and are kept.
The zip contains the tray/app icons too. If you prefer your own icons, keep your existing `assets/` and `build/` folders.

**Always do a clean reinstall when updating** (this also drops anything left over from the old Electron versions):

**macOS** (Terminal):
```bash
cd ~/path/to/robloxchat-overlay
rm -rf node_modules package-lock.json
npm install
npm start
```

**Windows** (PowerShell):
```powershell
cd C:\path\to\robloxchat-overlay
Remove-Item -Recurse -Force node_modules, package-lock.json -ErrorAction SilentlyContinue
npm install
npm start
```

**Windows** (Command Prompt):
```bat
cd C:\path\to\robloxchat-overlay
rmdir /s /q node_modules
del package-lock.json
npm install
npm start
```

`npm install` downloads Electron (about 100 MB); the first time it takes a minute.
If you still see warnings in the terminal, run `npm run start:debug` and paste me the output.

**macOS note:** the overlay has no Dock icon and is not in Cmd+Tab (needed to float over fullscreen apps). Quit it with the **X** button on the overlay, or the menu-bar icon > *Quit*.

---

## 3. First test: everything on your Mac (no hosting needed)

This runs the relay and **two** overlay copies on one computer.

**Terminal 1: the relay server**
```bash
npm run server
```
You should see `RobloxChat relay listening on 0.0.0.0:8787`.
(Check in a browser: <http://localhost:8787/health> shows `{"ok":true}`.)

**Terminal 2: overlay #1**
```bash
npm start -- --room=test --name=Alice
```

**Terminal 3: overlay #2** (`--profile=b` = a second, independent copy with its own settings, its own hotkeys and a different screen position)
```bash
npm run start:b -- --room=test --name=Bob
```

Both pills should turn green: **Friend online**. Press the type hotkey (or click the input bar) in one, type, press Enter: it appears in the other. Hotkeys: copy #1 `Cmd+Option+Y` (show/hide `Cmd+Option+C`), copy #2 `Cmd+Option+U` (show/hide `Cmd+Option+V`).

`--room`, `--name` and `--server` are **temporary** overrides (not saved). The same works on Windows: `npm start -- --room=test --name=Alice`.

---

## 4. Settings (until the Settings window arrives in Milestone 5)

Settings live in `settings.json`:

* macOS: `~/Library/Application Support/RobloxChat Overlay/settings.json`
* Windows: `%APPDATA%\RobloxChat Overlay\settings.json`
* Easiest: menu-bar / tray icon > **Open settings file**

> **Quit the overlay (X button) before editing the file**, then start it again. If it is running while you edit, it can overwrite your changes when it exits.

| Key | Default | Meaning |
|---|---|---|
| `serverUrl` | `ws://localhost:8787` | Your relay. For a deployed one: `wss://your-name.onrender.com` (`https://...` is accepted too) |
| `roomCode` | `""` | **Everyone who should chat together uses the same code.** Not case sensitive. Empty = chat is "Not set up" |
| `displayName` | `Player###` (random, saved on first start) | The name your friends see (max 24 characters) |
| `hotkey` | `CommandOrControl+Alt+Y` | Start typing |
| `toggleHotkey` | `CommandOrControl+Alt+C` | Show / hide the chat (`""` disables) |
| `fadeSeconds` | `10` | Idle time before the frame fades (`0` = never) |
| `opacity`, `fontSize` | see file | Look of the panel |
| `offsetX`, `offsetY` | `6`, `132` | Position from the top-left of the main display |
| `maxMessages` | `2000` | Messages kept in memory (never written to disk) |
| `chatOpen` | `true` | Remembered show/hide state |

Command-line overrides (not saved): `--room=CODE` `--server=URL` `--name=NAME` `--profile=x` (second copy) `--dev` (preview commands `/demo`, `/spam N`, `/online`, `/offline`, `/clear`).
Shortcuts: `npm run start:b` (= `--profile=b`), `npm run start:dev` (= `--dev`).

---

## 5. Playing with your friend (Mac <-> Windows)

Your friend needs the same project folder (send them the zip), the install steps from section 2, and the same **room code** and **server address** as you. Pick how the two computers reach the relay:

| Option | When | What to do |
|---|---|---|
| **A. Deployed relay (recommended)** | Different places | Follow **[docs/DEPLOY.md](docs/DEPLOY.md)** (free Render account, about 10 minutes). Both of you set `serverUrl` to the same `wss://...` address. |
| **B. Same Wi-Fi / home network** | Same house, quick test | You run `npm run server` on the Mac. Find its address: `ipconfig getifaddr en0` (e.g. `192.168.1.20`). Your friend sets `serverUrl` to `ws://192.168.1.20:8787`. Allow Node through the macOS firewall prompt. |
| **C. Temporary tunnel** | Different places, before you deploy | Run the relay on the Mac, then `cloudflared tunnel --url http://localhost:8787` (install: `brew install cloudflared`). It prints an `https://something.trycloudflare.com` address; both of you use that as `serverUrl`. (Not tested by me.) |

Then each of you edits `settings.json` (`serverUrl`, `roomCode`, and optionally `displayName`), starts the overlay, and both pills show **Friend online**. With three or more people the pill shows **"2 friends online"** etc.

---

## 6. What to test and tell me

The relay, networking, reconnect and the page were tested here in real Electron (Linux, virtual display). The things below depend on the real macOS / Windows windowing and **only you can check them**:

1. **Two copies on the Mac** (section 3): messages both ways, green pill, names correct, the sender sees their own message once.
2. **Over Roblox** with the message coming from the other copy / your friend: the frame fades back in when a message arrives, then fades again after the idle time; messages stay visible.
3. **Hotkey -> type -> Enter -> back in the game** still works while connected (this was Milestone 1/2 behaviour; I did not change it, but please confirm it on Mac and on Windows).
4. **Stop the server** (`Ctrl+C` in its terminal): pill turns amber *Reconnecting...* and the chat says *Connection lost*. Start it again: *Reconnected.* and messages flow again without restarting the overlay.
5. **Friend on Windows**: install, same room, send messages both ways. Tell me anything that looks or feels different from the Mac.
6. Close your laptop lid for a minute and open it: the overlay should reconnect on its own within a few seconds.

If anything fails: tray icon > **Show debug log** and paste it to me (it contains no message text, only lengths and connection events).

---

## 7. How it works (short)

```
 overlay (Electron main process)  <--- wss --->  relay server  <--- wss --->  friends' overlays
   network.js  codec.js                           server/server.js
```

* The overlay (page) only shows validated messages. The **main process** owns the connection (`network.js`) and turns a message `{id, name, text, ts}` into the opaque string that is sent (`codec.js`; this is where Milestone 4 adds encryption).
* The relay puts everyone with the same room code in one room and forwards each message to **the others in that room**. It keeps **no history**, never stores or logs message text, limits message size and sending speed, limits connections per address, and removes dead connections so *online* is truthful.
* Reconnect: exponential backoff with jitter (about 1 s, 2 s, 4 s ... up to 30 s), a heartbeat every 25 s, and an immediate re-check when the computer wakes from sleep. Free hosts sleep when idle, so the first connection can take up to a minute; the chat tells you.

### Limits of Milestone 3 (by design, fixed later)
* Messages are **readable by the relay** (end-to-end encryption comes in Milestone 4). The room code is not a password.
* Settings are edited in a file (Settings window: Milestone 5).
* The presence pill shows how many others are online, not their names.
* A message typed while disconnected is not sent (the chat says so); nothing is queued.
* No history for people who join late. Two people can pick the same display name.

---

## 8. Troubleshooting

| Problem | Fix |
|---|---|
| Pill says **Not set up** | `roomCode` is empty. Open the settings file, set it, restart. |
| Stuck on **Connecting... / Reconnecting...** | Is the relay running? Open `http(s)://your-server/health` in a browser; it must show `{"ok":true}`. Check `serverUrl` for typos. A free Render server needs up to a minute to wake up. |
| **Connection failed** | The server rejected the room code or the app/server versions differ. Update both to the same version. |
| Chat says *The room is full* | A room holds up to 16 people. |
| `EADDRINUSE` when starting the server | Port 8787 is taken. macOS: `PORT=8788 npm run server`. PowerShell: `$env:PORT=8788; npm run server`. cmd: `set PORT=8788&& npm run server`. Use `ws://localhost:8788`. |
| Hotkey message in the chat | Another app uses that combination; change `hotkey` in `settings.json`. |
| Nothing happens on `npm start` on Windows | Use a new terminal after installing Node; try Command Prompt; see the PowerShell tip in section 1. |

---

## 9. Project layout

```
main.js          window, click-through, typing/focus, tray, hotkeys, relay connection (main process)
network.js       WebSocket client: join, heartbeat, reconnect/backoff, presence
codec.js         message <-> data string (Milestone 4: encryption goes here), input validation
settings.js      settings.json store with validation
preload.js       the only API the page can use (window.overlay)
renderer/        the chat UI (index.html, style.css, renderer.js)
server/          the relay (server.js, Dockerfile, fly.toml, tests)
render.yaml      one-click Render deployment
docs/DEPLOY.md   deploy guide
test/            client tests; run everything with:  npm test
```

Roadmap: **M4** end-to-end encryption + passphrase + presence polish, **M5** Settings window, tray polish, move/resize mode, **M6** GitHub Actions installers (.dmg/.exe), unsigned-app instructions, final README.
