<div align="center">

# 🌊 WaveRoom

**Watch together, listen together, talk together. One link, any browser, no sign-ups.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![Tauri](https://img.shields.io/badge/Desktop-Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](src-tauri)
[![WebRTC](https://img.shields.io/badge/WebRTC-powered-333333?logo=webrtc&logoColor=white)](https://webrtc.org/)

</div>

WaveRoom is a self-hosted room for watch parties, lossless music streaming, screen sharing and video calls. The host runs it on a laptop (or a server), and guests join from any phone or laptop browser by scanning a QR code or opening a link. Nothing to install for guests, no accounts, no time limits.

The host can install the **WaveRoom desktop app** (Windows, macOS, Linux). The new standalone app, with instant clips, recordings on disk and auto-updates, is described in **[STANDALONE.md](STANDALONE.md)**. Double-click it and the room server starts inside the app: no terminal, no Node.js install, no `.bat` files.

---

## Table of contents

- [Why WaveRoom](#why-waveroom)
- [Quick start](#quick-start)
- [Desktop app](#desktop-app)
- [Host and meeting controls](#host-and-meeting-controls)
- [HTTPS, LAN and internet access](#https-lan-and-internet-access)
- [Configuration](#configuration)
- [Project structure and architecture](#project-structure-and-architecture)
- [Releases and auto-updates](#releases-and-auto-updates)
- [Contributing](#contributing)
- [License](#license)

---

## Why WaveRoom

| Feature | What you get |
| :--- | :--- |
| **Desktop app** | A native Tauri v2 window that starts its own room server, picks free ports, and shuts the server down when you close it. 1-click updates from GitHub Releases. |
| **Screen share cinema** | Share a tab or screen at up to **12 Mbps**, with a **60 fps motion** mode for video or a **sharp text** mode for slides and code. |
| **Lossless audio** | On the same Wi-Fi, the host's system audio streams to every guest as uncompressed **48 kHz 16-bit PCM**. Over the internet it falls back to high-bitrate stereo Opus (up to 510 kbps). |
| **Video calls** | A pre-join green room (camera preview, mic level, mic/camera/speaker pickers), **Auto-Grid**, **Spotlight** and presentation layouts, and a green **active-speaker ring**. |
| **Host & co-host controls** | Waiting room with a knock chime, lock room, mute one or everyone, "allow participants to unmute", camera off, stop screen share, remove, spotlight for everyone, raise-hand queue, and per-feature permissions. All enforced by the server. |
| **Chat, polls & notes** | Session chat that late joiners still see, `code` and code blocks, clickable links, `@12:04` timestamps, reply threads, reactions (👍 🐛 🚢 🔥), live quick polls, shared call notes and a decisions list. |
| **Record & clip** | Record the call or a 30-second clip to a local file (WebM). Nothing is uploaded. |
| **Music Jam** | A synced queue: anyone (if the host allows it) can add YouTube links or upload audio/video files (up to 150 MB), and upvote what plays next. |
| **Headset remote** | Earbud and media-key taps can play, pause and skip the host's music. Hosts can also launch Spotify, YouTube Music, YouTube, Apple Music or VLC on their machine from the room. |
| **Bluetooth lip-sync** | Each listener can add 0–300 ms of delay so Bluetooth headphones line up with the picture. |
| **Works offline** | On a home Wi-Fi or a phone hotspot with no internet at all, rooms still work with very low latency. |
| **Survives hiccups** | Rooms ride out refreshes and Wi-Fi drops: guests reconnect automatically, and a host who refreshes gets 15 seconds to come back to the same room. |

---

## Quick start

**Easiest:** install the [desktop app](#desktop-app) and double-click it.

To run from source instead, you need **[Node.js 18 or newer](https://nodejs.org/)** (the LTS version is fine).

### Windows from source (double-click)

1. Download or clone this repository.
2. Double-click **`Start-WaveRoom.bat`**. It starts the server hidden (no terminal window; logs go to `logs/`) and opens the app window. Run `Stop-WaveRoom.bat` to stop it.
   - On first run it installs Node.js through `winget` if it is missing (run the file again afterwards), installs packages, and asks once for admin rights to open firewall ports `3443` and `3000` so phones can connect.
   - It then starts the server minimized and opens WaveRoom in an Edge or Chrome app window.
3. Optional extras:
   - **`Go-Online.bat`** creates a public `https://….trycloudflare.com` link for friends on other networks (see [Internet access](#share-over-the-internet)).
   - **`Stop-WaveRoom.bat`** stops the server.

### Linux and macOS

```bash
git clone https://github.com/MehulK-techie/Waveroom.git
cd Waveroom
chmod +x start.sh
./start.sh
```

`start.sh` installs packages on first run and starts the server. Then open **https://localhost:3443** on the host machine.

### Any OS, step by step

```bash
git clone https://github.com/MehulK-techie/Waveroom.git
cd Waveroom
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
npm start
```

> **Note:** To change a setting, copy `.env.example` to `.env` next to `server.js`, or set the variable when you start it, for example `PORT=8443 npm start`. Real environment variables win over the file. See [Configuration](#configuration).

When it starts, the terminal prints three addresses and a QR code:

```
WaveRoom Studio v6 running
  Laptop (Host):       https://localhost:3443
  Phone / LAN (HTTPS): https://192.168.1.20:3443
  Phone Fallback HTTP: http://192.168.1.20:3000
```

For development, `npm run dev` restarts the server whenever you save a file.

### Docker Compose (one command)

```bash
docker compose up -d
```

Then open **http://localhost:3000**.

The Docker image runs in **cloud mode** (`CLOUD_MODE=true`): it serves plain HTTP on port `3000` and skips the self-signed certificate, because it expects a reverse proxy or tunnel in front of it to provide HTTPS. Browsers only allow camera, mic and screen sharing on HTTPS (or on `localhost`), so put it behind one of the options in [HTTPS, LAN and internet access](#https-lan-and-internet-access) before inviting guests. Host-machine features such as media keys and launching apps don't apply inside a container.

Stop it with `docker compose down`.

---

## Desktop app

> **There are two desktop builds.** The standalone Electron app (`v*` releases) is the one to use: see [STANDALONE.md](STANDALONE.md). The rest of this section describes the older Tauri build (`tauri-v*` releases).

Download the installer for your system from **[GitHub Releases](https://github.com/MehulK-techie/Waveroom/releases/latest)**:

| System | File |
| :--- | :--- |
| Windows | `WaveRoom_*_x64-setup.exe` (or the `.msi`) |
| macOS, Apple Silicon | `WaveRoom_*_aarch64.dmg` |
| macOS, Intel | `WaveRoom_*_x64.dmg` |
| Fedora / RHEL | `WaveRoom-*.x86_64.rpm` (`sudo dnf install ./WaveRoom-*.rpm`) |
| Any Linux | `WaveRoom_*_amd64.AppImage` (`chmod +x`, then run) |

**What happens when you open it**

1. A dark `WaveRoom` window (1280×800) opens with a short "Starting WaveRoom" screen.
2. The app starts the room server it carries inside (a bundled Node.js runtime and the bundled server). It uses ports `3000` (HTTP) and `3443` (HTTPS for phones) and moves to the next free port if one is busy.
3. As soon as the server answers `/health`, the window loads WaveRoom.
4. Click the QR icon next to the room code for the Wi-Fi link, QR code and HTTP fallback, or click the room code to copy the invite link (tunnel address in Remote mode, Wi-Fi link in LAN mode).
5. Closing the window stops the server. If the app is killed or crashes, the server notices its pipe to the app closed and exits too, so no stray Node process is left running.

Opening the app a second time just brings the existing window to the front.

**Good to know**

- **Firewall prompt:** the first time, your OS may ask whether WaveRoom (or `node`) can accept incoming connections. Allow it on private networks so phones on your Wi-Fi can join.
- **macOS first launch:** unless the release was signed with an Apple Developer ID, macOS says the app "can't be opened". Right-click the app, choose **Open**, then **Open** again (or allow it under *System Settings → Privacy & Security*). macOS asks for camera and microphone access the first time you use them.
- **Linux:** calls use WebKitGTK's WebRTC, which needs GStreamer plugins (`gstreamer1.0-plugins-good`/`-bad` on Debian/Ubuntu, `gstreamer1-plugins-good`/`-bad-free` on Fedora). Screen sharing from the Linux app depends on your WebKitGTK version and desktop portal; if it isn't offered, open the room link in Chrome or Firefox to share.
- **Files:** recordings, clips and exported notes are saved to `Downloads/WaveRoom/`. Server logs and the HTTPS certificate live in the app's data folder (`server.log` is in the app's log folder).
- **Updates:** about 8 seconds after launch the app checks for a new version. The footer shows **Check for updates**, or **Update available (vX.Y.Z) — Restart to apply** when there is one. If a release isn't signed, the button opens the GitHub Releases page instead.

**Build it yourself**

You need Node.js 18+, [Rust](https://rustup.rs/) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run desktop:dev      # run the app in development
npm run desktop:build    # build installers into src-tauri/target/release/bundle/
npm run desktop:exe      # Windows: just the NSIS installer (WaveRoom_*_x64-setup.exe)
```

`npm run build` bundles the server and web client into `build/server/`, and `npm run fetch:node` downloads a pinned Node.js runtime (checksum-verified against nodejs.org) into `src-tauri/binaries/`. Both run automatically as part of `desktop:build`.

---

## Host and meeting controls

### Starting and joining

1. The host picks **Same Wi-Fi (LAN)** or **Remote network**, enters a name, and clicks **Create new room**.
2. The **pre-join green room** opens: camera preview, a live microphone level bar, and pickers for microphone, camera and speaker. Turn the mic or camera off here if you want to join quietly, then click **Start room**. A short room code appears.
3. Guests scan the QR code or open the invite link (it includes `?room=CODE`), or type the code and click **Join room**. They get the same green room, then **Join now**. Live rooms on the same server also appear in the room list.
4. If the host turned on the **waiting room**, guests wait until a host or co-host admits them.

### Roles

- **Host:** whoever created the room. Can do everything, including making guests **co-hosts**.
- **Co-host:** promoted by the host. Has every host control except promoting or demoting co-hosts, and can't act on the host or other co-hosts.
- **Guest:** everyone else. A host can also give a guest **playback control** (DJ) for the Music Jam and headset remote.

Hosts and co-hosts get a **Host** button in the bottom dock (the room-wide switches) and a **⋯** menu next to each person in the **People** tab (the first tab of the Studio Rail: **People | Chat | Notes | Clips | Jam**).

### Host controls

| Control | Where | What it does |
| :--- | :--- | :--- |
| **Waiting room** | Host popover | New guests wait outside. Hosts hear a knock chime and see them under *Waiting room* in People with **Admit**, **Deny** and **Admit all**. Turning it off admits everyone waiting. |
| **Lock room** | Host popover | Nobody new can join (they're told the room is locked). |
| **Mute participant / Mute all** | ⋯ menu / Host popover | Turns the person's mic off. Mute all mutes everyone except the host. |
| **Allow participants to unmute** | Host popover | When off, a muted guest can't turn their mic back on (the server refuses it). |
| **Turn off camera** | ⋯ menu | Turns the person's camera off. |
| **Stop screen share** | ⋯ menu | Ends what the person is presenting. |
| **Remove from room** | ⋯ menu (click twice to confirm) | Disconnects the person. |
| **Spotlight for everyone** | ⋯ menu | Shows that person large for everyone. **Clear spotlight** in the Host popover ends it. |
| **Permissions** | Host popover | Let participants use **Screen share**, **Chat, polls & notes**, and **Music Jam**. |
| **Raise-hand queue** | People tab | Hands are listed in the order they went up. Hosts can **Lower hand** for one person or **Lower all**. |
| **Playback control** | ⋯ menu / Jam tab | Let one guest, or everyone, control the Music Jam and the host's media keys. |

These rules are checked by the server, not just hidden in the UI: a guest's client can't lock the room, mute others or get past a waiting room. Calls themselves are peer-to-peer WebRTC, so "mute" and "camera off" work by telling the person's WaveRoom app to stop sending; a modified client could ignore that, and the host's fix for that is **Remove**.

### Layouts

Pick a layout from the header:

- **Auto layout:** a grid of everyone when nobody is presenting; when someone shares their screen or a track plays, the stage shows it and people move to the strip below.
- **Grid:** always the grid.
- **Spotlight:** the current speaker large, everyone else in the strip.

Whoever is talking gets a green **active-speaker ring**. Double-click any tile to pin it for yourself. A host's **Spotlight for everyone** overrides all of these.

Use the **^** buttons next to **Mic** and **Cam** to switch microphone, speaker or camera mid-call without dropping the call.

### Chat, polls and notes

- **Chat** keeps the whole session (the last 300 messages), so people who join late see what they missed. Use `` `inline code` `` and ```` ``` ```` blocks, and links become clickable. Every message shows an `@HH:MM` timestamp. Hover a message to **Reply** (threads show the quoted parent) or react with 👍 🐛 🚢 🔥.
- **Quick polls:** click **+ Quick poll** under the chat box, add 2–6 options, and everyone votes live (one vote each, changeable). The creator or a host ends the poll.
- **Notes:** a shared notepad everyone in the room can edit, plus a **Decisions** list. **Download notes (.md)** saves both as a Markdown file.
- **Clips:** **Rec** in the dock (or **Start recording** in the Clips tab) records what's on screen plus the call audio; **Clip next 30s** records a 30-second clip. Files are saved on your device only. Everyone in the room is told when someone starts recording. YouTube audio and the lossless PCM stream can't be captured by the browser, so they're not in recordings.

### Who can do what

| Action | Host | Co-host | DJ guest | Guest |
| :--- | :---: | :---: | :---: | :---: |
| Share screen / stream lossless audio | ✅ | ✅ | ✅ | When *Screen share* is allowed |
| Chat, polls, notes and decisions | ✅ | ✅ | When *Chat* is allowed | When *Chat* is allowed |
| Add to the Music Jam (YouTube link or file upload) | ✅ | ✅ | When *Music Jam* is allowed | When *Music Jam* is allowed |
| Upvote queue items | ✅ | ✅ | ✅ | ✅ |
| Play a queue item now / control playback | ✅ | ✅ | ✅ | When playback control is on for everyone |
| Remove a queue item | ✅ Any item | ✅ Any item | Their own items | Their own items |
| Launch Spotify, YouTube Music, YouTube, Apple Music or VLC on the host machine | ✅ | | | |
| Waiting room, lock, mute, camera off, stop share, remove, spotlight, lower hands, permissions | ✅ | ✅ (not on the host or other co-hosts) | | |
| Make or remove co-hosts | ✅ | | | |
| Camera, mic, raise hand, reactions, record locally | ✅ | ✅ | ✅ | ✅ |
| End the room for everyone (Leave) | ✅ | | | Leaves only themselves |

If the host closes the tab or clicks **Leave**, the room ends for everyone. If the host's connection drops or they refresh, the room waits **15 seconds** for them to come back before ending.

### Keyboard shortcuts

| Key | Action |
| :--- | :--- |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + <kbd>D</kbd> | Turn your mic on or off (also in the green room) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + <kbd>E</kbd> | Turn your camera on or off (also in the green room) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + <kbd>Alt</kbd> + <kbd>H</kbd> | Raise or lower your hand |
| <kbd>Space</kbd> (hold) | Push-to-talk: unmutes your mic while held |
| <kbd>M</kbd> | Turn your mic on or off |
| <kbd>F</kbd> | Toggle fullscreen |
| <kbd>Alt</kbd> + <kbd>1</kbd>–<kbd>5</kbd> | Open (or close) People, Chat, Notes, Clips, Jam |
| <kbd>Esc</kbd> | Close the open menu, then the side panel |
| <kbd>F11</kbd> | Full-screen window (desktop app) |
| <kbd>Enter</kbd> / <kbd>Shift</kbd>+<kbd>Enter</kbd> in chat | Send / new line |

Single-key shortcuts and <kbd>Space</kbd> don't fire while you're typing in a text box. The **PTT** button in the guest dock is a separate walkie-talkie: it sends your voice over the stream and ducks the music while you hold it.

---

## HTTPS, LAN and internet access

Browsers only give a page access to the camera, microphone and screen sharing when it is served over **HTTPS** (`localhost` is the one exception). WaveRoom handles this for you on a local network, and you have two easy options for the internet.

### On the same Wi-Fi (default)

- **Certificates are created for you.** On first start, WaveRoom makes a self-signed certificate in the `certs/` folder (`certs/key.pem` and `certs/cert.pem`) that covers `localhost` and every LAN IP of the machine. It uses `openssl` if available and a built-in generator otherwise. If your LAN IP changes, the certificate is regenerated on the next start.
- **First visit on each phone:** the browser warns that the certificate isn't trusted. Tap **Advanced → Proceed** (or **Show details → visit this website** on iPhone) once.
- **If a phone refuses the certificate**, use the `http://<LAN-IP>:3000` fallback link shown under the QR code. Watching and listening work there, but that phone's browser may block its own camera and mic.
- **Firewall:** the host machine must accept incoming connections on ports `3443` and `3000`.
  - Windows: the desktop app triggers the Windows firewall prompt on first run; when running from source, `Start-WaveRoom.bat` does it for you, or run `npm run firewall:win` from an admin terminal.
  - Fedora: `sudo firewall-cmd --add-port=3443/tcp --add-port=3000/tcp`
  - Ubuntu: `sudo ufw allow 3443/tcp && sudo ufw allow 3000/tcp`

To use your own trusted certificate instead (for example one made with [mkcert](https://github.com/FiloSottile/mkcert)), place it at `certs/cert.pem` and `certs/key.pem`, and write the machine's current LAN IPs (comma-separated, same order WaveRoom prints them) to `certs/ips.txt` so it isn't replaced. The `certs/` folder is git-ignored, so keys never end up in the repository.

### Share over the internet

**Cloudflare Tunnel (quickest, free, no account needed)**

On Windows, run `Go-Online.bat`. It installs `cloudflared` once, restarts the server with `WAVEROOM_TUNNEL=quick`, captures the live `https://….trycloudflare.com` address, copies it to your clipboard and shows **Tunnel Online** in the room's status pill. On any OS you can do the same without the script: set `WAVEROOM_TUNNEL=quick` in `.env` (needs `cloudflared` on your PATH) and start the server.

For a stable address, create a Cloudflare **Named Tunnel**, then set `TUNNEL_TOKEN` (the server runs `cloudflared tunnel run` for you) and `PUBLIC_URL` (its hostname) in `.env`. If you already run your own tunnel or proxy, `PUBLIC_URL` alone is enough.

Choose **Remote network** on the start screen. **Copy invite** (in the green room and the room's top bar) then copies the tunnel address with `?room=CODE`; in LAN mode it copies the Wi-Fi link instead. Guests who open a public link are switched to remote mode automatically.

**TURN relay for strict networks**

Mobile carriers (CGNAT) and college or office Wi-Fi often block direct peer-to-peer connections. Add a TURN server in `.env` and WaveRoom serves it to browsers from `/api/ice-servers` (credentials never live in `public/`):

- **Cloudflare Realtime TURN:** set `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`.
- **Self-hosted coturn:** set `TURN_URLS` (for example `turn:turn.example.com:443?transport=tcp,turns:turn.example.com:443`) and either `TURN_SECRET` (coturn `use-auth-secret`, short-lived credentials) or `TURN_USERNAME` / `TURN_CREDENTIAL`. Listening on port 443 over UDP, TCP and TLS lets restrictive NATs fall back cleanly.

Open the **health pill** in the top bar to see whether each connection is **Direct P2P** or **Relayed via TURN**.

**Adaptive quality**

Same Wi-Fi keeps 12 Mbps / 60 fps and lossless 48 kHz 16-bit PCM. With remote guests (or Remote network mode) the host switches to 4–6 Mbps / 60 fps and 256 kbps stereo Opus, lowering the per-viewer bitrate as more remote guests join so the host's upload isn't saturated. LAN guests in the same room keep full quality. The health pill's **Quality mode** overrides it: *Auto Adaptive*, *Force Lossless PCM* or *Data Saver* (2 Mbps / 30 fps / 128 kbps Opus).

**Reverse proxy on your own server**

Run WaveRoom with `CLOUD_MODE=true` (the Docker image already does), then put a proxy with a real certificate in front of port `3000`. The proxy must pass WebSocket upgrades. For example, with Caddy:

```
waveroom.example.com {
    reverse_proxy localhost:3000
}
```

With Nginx, include `proxy_set_header Upgrade $http_upgrade;`, `proxy_set_header Connection "upgrade";` and `proxy_set_header X-Forwarded-Host $host;` so invite links and QR codes use your domain.

> **Heads-up:** without a TURN server (see above) people behind strict corporate or mobile carrier networks may not connect directly. Screen-share and audio work best when the host has a decent upload speed.

---

## Configuration

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PORT` | `3443` | HTTPS port (local mode). |
| `HTTP_PORT` | `3000` | Plain HTTP port. In cloud mode this is the only port. |
| `CLOUD_MODE` | `false` | `true` serves HTTP only and skips certificates, for running behind a proxy or tunnel. |
| `HOST_GRACE` | `15000` | Milliseconds a disconnected host has to return before the room ends. |
| `PING_EVERY` | `4000` | Milliseconds between server heartbeats; silent connections are dropped after two. |
| `PUBLIC_URL` / `WAVEROOM_PUBLIC_URL` | *(empty)* | A public relay or tunnel address, e.g. `https://waveroom.example.com`. Used for remote invite links. |
| `WAVEROOM_TUNNEL` | *(empty)* | `quick` starts a free Cloudflare Quick Tunnel and captures its URL (needs `cloudflared`). |
| `TUNNEL_TOKEN` | *(empty)* | Cloudflare Named Tunnel token; the server runs the tunnel for you. |
| `STUN_URLS`, `TURN_URLS`, `TURN_SECRET`, `TURN_USERNAME`, `TURN_CREDENTIAL`, `TURN_TTL` | *(see `.env.example`)* | ICE servers served from `/api/ice-servers`. |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | *(empty)* | Cloudflare Realtime TURN; credentials are minted per request. |
| `WAVEROOM_DATA_DIR` | the app folder | Where the `certs/` folder is written. The desktop app points this at its per-user data folder. |

The desktop app passes these through from its own environment (for example `WAVEROOM_PUBLIC_URL=https://… open -a WaveRoom` on macOS); `PORT` and `HTTP_PORT` become the preferred ports, with automatic fallback.

WaveRoom also reads a `.env` file next to `server.js` (real environment variables win). Or set them in your shell or in `docker-compose.yml` under `environment:`. See [`.env.example`](.env.example) for a commented copy.

---

## Project structure and architecture

```
Waveroom/
├── server.js               # Express + WebSocket server: rooms, signaling, host controls, chat, polls, notes, queue, uploads, certs
├── media-bridge.js         # Host-OS bridge: media keys, "now playing", launching music apps
├── public/                 # The browser app (no build step; served as-is)
│   ├── index.html          #   Landing page, green room, waiting room and room UI
│   ├── app.js              #   Client logic: WebRTC peers, layouts, host controls, chat, polls, notes, clips, updates
│   ├── transport.js        #   WebRTC/ICE settings and Opus bitrate tuning
│   ├── pcm-capture-worklet.js  # Captures lossless PCM audio on the host
│   ├── pcm-player-worklet.js   # Plays PCM on guests with a jitter buffer and lip-sync
│   ├── styles.css
│   ├── manifest.json, sw.js, icon.svg   # Installable web app
├── electron/               # Standalone desktop app (Electron, TypeScript), see STANDALONE.md
├── src-tauri/              # Older desktop app (Tauri v2, Rust): window, embedded server, updater
│   ├── src/server.rs       #   Starts the bundled server on free ports, waits for /health, stops it on exit
│   ├── src/lib.rs          #   Window, camera/mic permissions, plugins
│   ├── tauri.conf.json, capabilities/, Info.plist, Entitlements.plist, icons/
├── desktop/splash/         # "Starting WaveRoom" screen shown while the server boots
├── scripts/
│   ├── build-server.mjs    #   npm run build: bundles the server + client into build/server/
│   ├── fetch-node.mjs      #   npm run fetch:node: pinned, checksum-verified Node.js runtime for the app
│   └── *.ps1               #   Windows helpers (firewall, media keys, now playing)
├── test/
│   ├── resilience.js       #   Reconnect, host-grace and heartbeat tests
│   └── host-controls.js    #   Host/co-host controls, waiting room, chat, polls, notes, /health
├── .github/workflows/      # ci.yml (tests + cargo check), release.yml (installers + latest.json)
├── start.sh                # Linux/macOS launcher (from source)
├── *.bat                   # Windows launchers from source (start, stop, go online)
├── Dockerfile, docker-compose.yml
└── .env.example
```

**How it fits together**

- **`server.js`** serves `public/` over HTTPS (`:3443`) and HTTP (`:3000`) at the same time, with a WebSocket server on each. It keeps rooms in memory, relays WebRTC offers and answers between peers, enforces host permissions, manages the shared queue, and accepts file uploads (stored in a temp folder that is wiped when the room ends or the server restarts). It also forwards raw PCM audio and push-to-talk voice as binary WebSocket frames.
- **`media-bridge.js`** lets the room control the host computer: it sends play/pause/next/previous media keys, reads the current track title (Windows and Linux), and opens music apps on Windows, macOS and Linux.
- **`public/`** is plain JavaScript with no build step. Video, camera and screen share go peer-to-peer over WebRTC. On LAN, it skips STUN entirely so calls connect instantly even with no internet.
- **`src-tauri/`** is the desktop shell. It opens the window on a splash screen, starts `build/server/server.cjs` with the bundled Node.js runtime, and once `/health` answers, loads `http://127.0.0.1:<port>/`. Only that local page gets the app's native features (saving to `Downloads/WaveRoom`, opening links in your browser, installing updates); guests who open your room in their browser don't.

Rooms, chat, polls and notes live in memory only, so restarting the server (or quitting the desktop app) ends all rooms.

---

## Releases and auto-updates

For the standalone app, push a tag like `v1.0.0`: see [Cut a release](STANDALONE.md#cut-a-release). This section is about the older Tauri build.

Pushing a `tauri-v*` tag builds every Tauri installer and publishes a GitHub Release:

```bash
# bump "version" in package.json (the desktop app reads it from there), commit, then:
git tag tauri-v6.1.0
git push origin tauri-v6.1.0
```

[`.github/workflows/release.yml`](.github/workflows/release.yml) runs the tests, builds Windows (`.exe` NSIS + `.msi`), macOS (`.dmg` + `.app`, Apple Silicon and Intel) and Linux (`.rpm` + `.AppImage`) on GitHub's runners, attaches them to the release, and writes `latest.json`, which the app's updater reads from `https://github.com/MehulK-techie/Waveroom/releases/latest/download/latest.json`.

**Turn on 1-click updates (one-time setup):**

1. Generate an updater key pair on your computer (keep the private key safe; losing it means existing installs can't verify future updates):

   ```bash
   npx tauri signer generate -w ~/.tauri/waveroom.key
   ```

2. In the repository on GitHub, open **Settings → Secrets and variables → Actions** and add:
   - `TAURI_SIGNING_PRIVATE_KEY`: the contents of `~/.tauri/waveroom.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the password you chose (skip it if you left it empty)
   - `TAURI_UPDATER_PUBKEY`: the contents of `~/.tauri/waveroom.key.pub` (a secret or a variable both work)

Releases built after that are signed, and the app installs them in place and restarts. Without the keys, releases still build and the app's update button opens the release page instead.

macOS signing and notarization are optional: add `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` to remove the first-launch warning.

---

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and PR guidelines.

## License

[MIT](LICENSE) © 2026 Mehul Kumar
