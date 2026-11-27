# Deploying the relay server

The relay is the small program in `server/`. It needs a place on the internet that runs Node.js and allows WebSockets. You deploy **only the `server/` folder**; the overlay app is not deployed.

Prices and free-tier rules change; the facts below were checked on 27 Nov 2026.

| Host | Cost | Notes |
|---|---|---|
| **Render** (recommended) | Free web service | Sleeps after 15 minutes with no inbound traffic and needs about a minute to wake up. The overlay reconnects by itself. |
| **Fly.io** | No free tier for new accounts; a tiny machine is roughly $2-5/month | Needs a credit card. Config included (`server/fly.toml`). |
| Cloudflare Workers + Durable Objects | Has a free plan | **Not included yet**: it needs a separate port of the relay to Workers. Tell me if you want it. |
| Any VPS / Docker host | varies | `server/Dockerfile` is ready. |

---

## A. Render (free), step by step

### 1. Put the project on GitHub
You need a GitHub account and `git` installed (macOS: `xcode-select --install`; Windows: <https://git-scm.com>).

```bash
cd path/to/robloxchat-overlay
git init
git add .
git commit -m "RobloxChat Overlay"
```
Create an empty repository on <https://github.com/new> (private is fine; do **not** add a README there), then use the two commands GitHub shows you:
```bash
git remote add origin https://github.com/YOUR-NAME/robloxchat-overlay.git
git branch -M main
git push -u origin main
```
(`node_modules` is excluded by `.gitignore`.)

### 2. Create the service on Render
1. Sign up at <https://render.com> (you can use your GitHub login) and let it access the repository.
2. **New +** > **Blueprint** > choose your repository > **Apply**. Render reads `render.yaml` and creates `robloxchat-relay` with everything set (free plan, root directory `server`, health check `/health`).

   *Prefer clicking it together yourself?* **New +** > **Web Service** > your repo, then: **Root Directory** `server`, **Build Command** `npm install --omit=dev`, **Start Command** `npm start`, **Instance Type** Free, **Health Check Path** `/health`, and under *Environment* add `TRUST_PROXY` = `1`.
3. Wait until the deploy says **Live** (a couple of minutes). Copy the service URL, like `https://robloxchat-relay-abcd.onrender.com`.
4. Open `https://robloxchat-relay-abcd.onrender.com/health` in a browser: it must show `{"ok":true}`.

(Button names can differ slightly; the Render dashboard changes.)

### 3. Point the overlays at it
In **each** person's `settings.json` (quit the overlay first):
```json
"serverUrl": "wss://robloxchat-relay-abcd.onrender.com",
"roomCode": "pick-something-long-and-random-7391"
```
`https://...` is accepted as well. Start the overlays: both pills turn green.

### 4. Free-tier behaviour you will notice
* After about 15 minutes without traffic Render puts the service to sleep. Render counts HTTP requests and WebSocket messages as traffic; I could not confirm whether the overlay's background pings count, so assume it may sleep.
* When it sleeps, the overlays show *Reconnecting...* and reconnect automatically; the reconnect itself wakes the server (about one minute).
* A free service has 750 instance-hours per month, enough to stay up all month.
* If one minute of waking up bothers you: a paid instance never sleeps, or an uptime pinger (for example UptimeRobot, free) calling `/health` every 10 minutes keeps it awake (an unofficial workaround).

### Updating the server later
`git add . && git commit -m "update" && git push`: Render redeploys automatically.

---

## B. Fly.io (paid, tiny)

```bash
brew install flyctl            # Windows: iwr https://fly.io/install.ps1 -useb | iex
fly auth signup                # or: fly auth login
cd server
# edit fly.toml: change app = "robloxchat-relay-CHANGE-ME" to a unique name
fly launch --no-deploy --copy-config
fly deploy
```
Your address is `wss://<app-name>.fly.dev`. The machine stops when nobody is connected and starts again on the next connection.

---

## C. Run it yourself (Docker or plain Node)

```bash
cd server
docker build -t robloxchat-relay .
docker run -p 8787:8787 -e TRUST_PROXY=0 robloxchat-relay
# or without Docker:
npm install && npm start
```
For use over the internet put it behind HTTPS (a reverse proxy such as Caddy or nginx) so the overlay can use `wss://`.

---

## Server settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Render/Fly set this automatically |
| `HOST` | `0.0.0.0` | Interface to listen on |
| `MAX_ROOM_SIZE` | `16` | People per room |
| `TRUST_PROXY` | `0` | Set `1` behind Render/Fly/any proxy so per-address limits use the real client address |
| `LOG` | on | `0` silences logs. Logs never contain message text or room codes (only a short hash of the room). |

Built-in protection: 16 KB frame limit, 8,192-character message limit, about 2 messages/second sustained (burst of 10) per connection, 20 simultaneous and 60 new connections per minute per address, 10 s to join a room, 30 s heartbeat.

## Health check
`GET /health` returns `{"ok":true}`. It does not reveal rooms or users.
