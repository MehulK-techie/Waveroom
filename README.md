<div align="center">

# 🌊 WaveRoom

**Watch together, listen together, talk together. One link, any browser, no sign-ups.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![WebRTC](https://img.shields.io/badge/WebRTC-powered-333333?logo=webrtc&logoColor=white)](https://webrtc.org/)

</div>

WaveRoom is a self-hosted room for watch parties, lossless music streaming, screen sharing and video calls. The host runs it on a laptop (or a server), and guests join from any phone or laptop browser by scanning a QR code or opening a link. Nothing to install for guests, no accounts, no time limits.

---

## Table of contents

- [Why WaveRoom](#why-waveroom)
- [Quick start](#quick-start)
- [Host and meeting controls](#host-and-meeting-controls)
- [HTTPS, LAN and internet access](#https-lan-and-internet-access)
- [Configuration](#configuration)
- [Project structure and architecture](#project-structure-and-architecture)
- [Contributing](#contributing)
- [License](#license)

---

## Why WaveRoom

| Feature | What you get |
| :--- | :--- |
| **Screen share cinema** | Share a tab or screen at up to **12 Mbps**, with a **60 fps motion** mode for video or a **sharp text** mode for slides and code. |
| **Lossless audio** | On the same Wi-Fi, the host's system audio streams to every guest as uncompressed **48 kHz 16-bit PCM**. Over the internet it falls back to high-bitrate stereo Opus (up to 510 kbps). |
| **Video call grid** | Camera and mic for everyone, live ping per person, raise hand, emoji reactions, and room chat. |
| **Push-to-talk** | Guests hold the talk button (or <kbd>Space</kbd>) to speak over the stream without opening a full mic. |
| **Collaborative queue** | Anyone (if the host allows it) can add YouTube links or upload audio/video files (up to 150 MB), and upvote what plays next. |
| **Headset remote** | Earbud and media-key taps can play, pause and skip the host's music. Hosts can also launch Spotify, YouTube Music, YouTube, Apple Music or VLC on their machine from the room. |
| **Bluetooth lip-sync** | Each listener can add 0–300 ms of delay so Bluetooth headphones line up with the picture. |
| **Works offline** | On a home Wi-Fi or a phone hotspot with no internet at all, rooms still work with very low latency. |
| **Survives hiccups** | Rooms ride out refreshes and Wi-Fi drops: guests reconnect automatically, and a host who refreshes gets 15 seconds to come back to the same room. |
| **Installable** | Add it to your home screen as a web app, or on Windows pin it to the Desktop and Start Menu. |

---

## Quick start

You need **[Node.js 18 or newer](https://nodejs.org/)** (the LTS version is fine).

### Windows (double-click)

1. Download or clone this repository.
2. Double-click **`Start-WaveRoom.bat`**.
   - On first run it installs Node.js through `winget` if it is missing (run the file again afterwards), installs packages, and asks once for admin rights to open firewall ports `3443` and `3000` so phones can connect.
   - It then starts the server minimized and opens WaveRoom in an Edge or Chrome app window.
3. Optional extras:
   - **`Install-Desktop-App.bat`** adds WaveRoom shortcuts to your Desktop and Start Menu.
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

> **Note:** WaveRoom reads settings from real environment variables. The `.env` file is a reference copy of the defaults; it is not loaded automatically. To change a port, set the variable when you start it, for example `PORT=8443 npm start`. See [Configuration](#configuration).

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

## Host and meeting controls

### Starting and joining

1. The host picks **Same Wi-Fi (LAN)** or **Remote network**, enters a name and room title, and clicks **Create room**. A short room code appears.
2. Guests scan the QR code in the sidebar, open the shared link (it includes `?room=CODE`), or type the code and click **Join**. Live rooms on the same server also appear in the room list.

### Who can do what

| Action | Host | DJ guest | Guest |
| :--- | :---: | :---: | :---: |
| Create the room and get the room code | ✅ | | |
| Share screen / stream lossless audio | ✅ | ✅ | When the host allows guest sharing |
| Add to the queue (YouTube link or file upload) | ✅ | When the queue is open | When the queue is open |
| Upvote queue items | ✅ | ✅ | ✅ |
| Play a queue item now | ✅ | ✅ | When "headset controls for all" is on |
| Remove a queue item | ✅ Any item | Their own items | Their own items |
| Play / pause / skip the host's media (headset remote) | ✅ | ✅ | When "headset controls for all" is on |
| Launch Spotify, YouTube Music, YouTube, Apple Music or VLC on the host machine | ✅ | | |
| **Mute everyone** | ✅ | | |
| Allow or restrict guest screen sharing | ✅ | | |
| Open or lock the queue | ✅ | | |
| Make a guest a DJ, or give headset controls to everyone | ✅ | | |
| Camera, mic, raise hand, reactions, chat | ✅ | ✅ | ✅ |
| Push-to-talk over the stream | | ✅ | ✅ |
| Pocket mode, lip-sync delay, own volume | ✅ | ✅ | ✅ |
| End the room for everyone (Leave) | ✅ | | Leaves only themselves |

If the host closes the tab or clicks **Leave**, the room ends for everyone. If the host's connection drops or they refresh, the room waits **15 seconds** for them to come back before ending.

### Keyboard shortcuts

Shortcuts work when you're in a room and not typing in a text box.

| Key | Action |
| :--- | :--- |
| <kbd>Space</kbd> (hold) | Push-to-talk (guests) |
| <kbd>M</kbd> | Turn your mic on or off |
| <kbd>F</kbd> | Toggle fullscreen |
| <kbd>Enter</kbd> in the room code box | Join the room |

---

## HTTPS, LAN and internet access

Browsers only give a page access to the camera, microphone and screen sharing when it is served over **HTTPS** (`localhost` is the one exception). WaveRoom handles this for you on a local network, and you have two easy options for the internet.

### On the same Wi-Fi (default)

- **Certificates are created for you.** On first start, WaveRoom makes a self-signed certificate in the `certs/` folder (`certs/key.pem` and `certs/cert.pem`) that covers `localhost` and every LAN IP of the machine. It uses `openssl` if available and a built-in generator otherwise. If your LAN IP changes, the certificate is regenerated on the next start.
- **First visit on each phone:** the browser warns that the certificate isn't trusted. Tap **Advanced → Proceed** (or **Show details → visit this website** on iPhone) once.
- **If a phone refuses the certificate**, use the `http://<LAN-IP>:3000` fallback link shown under the QR code. Watching and listening work there, but that phone's browser may block its own camera and mic.
- **Firewall:** the host machine must accept incoming connections on ports `3443` and `3000`.
  - Windows: `Start-WaveRoom.bat` does this for you, or run `npm run firewall:win` from an admin terminal.
  - Fedora: `sudo firewall-cmd --add-port=3443/tcp --add-port=3000/tcp`
  - Ubuntu: `sudo ufw allow 3443/tcp && sudo ufw allow 3000/tcp`

To use your own trusted certificate instead (for example one made with [mkcert](https://github.com/FiloSottile/mkcert)), place it at `certs/cert.pem` and `certs/key.pem`, and write the machine's current LAN IPs (comma-separated, same order WaveRoom prints them) to `certs/ips.txt` so it isn't replaced. The `certs/` folder is git-ignored, so keys never end up in the repository.

### Share over the internet

**Cloudflare Tunnel (quickest, free, no account needed)**

```bash
# Start WaveRoom first, then:
cloudflared tunnel --url https://localhost:3443 --no-tls-verify
```

Share the `https://….trycloudflare.com` address it prints. On Windows, `Go-Online.bat` installs `cloudflared` and runs this for you. If you run the Docker image instead, point the tunnel at `http://localhost:3000`.

Choose **Remote network** on the start screen (host and guests) so connections use public STUN servers to get through home routers.

**Reverse proxy on your own server**

Run WaveRoom with `CLOUD_MODE=true` (the Docker image already does), then put a proxy with a real certificate in front of port `3000`. The proxy must pass WebSocket upgrades. For example, with Caddy:

```
waveroom.example.com {
    reverse_proxy localhost:3000
}
```

With Nginx, include `proxy_set_header Upgrade $http_upgrade;`, `proxy_set_header Connection "upgrade";` and `proxy_set_header X-Forwarded-Host $host;` so invite links and QR codes use your domain.

> **Heads-up:** WaveRoom only ships STUN servers, not a TURN relay. Calls between people behind strict corporate or mobile carrier networks may not connect directly. Screen-share and audio work best when the host has a decent upload speed.

---

## Configuration

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PORT` | `3443` | HTTPS port (local mode). |
| `HTTP_PORT` | `3000` | Plain HTTP port. In cloud mode this is the only port. |
| `CLOUD_MODE` | `false` | `true` serves HTTP only and skips certificates, for running behind a proxy or tunnel. |
| `HOST_GRACE` | `15000` | Milliseconds a disconnected host has to return before the room ends. |
| `PING_EVERY` | `4000` | Milliseconds between server heartbeats; silent connections are dropped after two. |

Set them in your shell or in `docker-compose.yml` under `environment:`. See [`.env.example`](.env.example) for a commented copy.

---

## Project structure and architecture

```
Waveroom/
├── server.js               # Express + WebSocket server: rooms, signaling, queue, uploads, certs
├── media-bridge.js         # Host-OS bridge: media keys, "now playing", launching music apps
├── public/                 # The browser app (no build step)
│   ├── index.html          #   Landing page and room UI
│   ├── app.js              #   Client logic: WebRTC peers, chat, queue, reconnects
│   ├── transport.js        #   WebRTC/ICE settings and Opus bitrate tuning
│   ├── pcm-capture-worklet.js  # Captures lossless PCM audio on the host
│   ├── pcm-player-worklet.js   # Plays PCM on guests with a jitter buffer and lip-sync
│   ├── styles.css
│   ├── manifest.json, sw.js, icon.svg   # Installable web app
├── scripts/                # Windows PowerShell helpers (firewall, shortcuts, media keys)
├── test/resilience.js      # Reconnect, host-grace and heartbeat tests (npm test)
├── start.sh                # Linux/macOS launcher
├── *.bat                   # Windows launchers (start, stop, go online, desktop shortcut)
├── Dockerfile, docker-compose.yml
└── .env.example
```

**How it fits together**

- **`server.js`** serves `public/` over HTTPS (`:3443`) and HTTP (`:3000`) at the same time, with a WebSocket server on each. It keeps rooms in memory, relays WebRTC offers and answers between peers, enforces host permissions, manages the shared queue, and accepts file uploads (stored in a temp folder that is wiped when the room ends or the server restarts). It also forwards raw PCM audio and push-to-talk voice as binary WebSocket frames.
- **`media-bridge.js`** lets the room control the host computer: it sends play/pause/next/previous media keys, reads the current track title (Windows and Linux), and opens music apps on Windows, macOS and Linux.
- **`public/`** is plain JavaScript with no build step. Video, camera and screen share go peer-to-peer over WebRTC. On LAN, it skips STUN entirely so calls connect instantly even with no internet.

Rooms live in memory only, so restarting the server ends all rooms.

---

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and PR guidelines.

## License

[MIT](LICENSE) © 2026 Mehul Kumar
