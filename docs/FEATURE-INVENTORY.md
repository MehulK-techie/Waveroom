# Feature inventory and preservation plan

Audit of this repository on 2026-12-26 (branch point `fda27b8`), done before the standalone desktop work.

## What is not in this repository

A search of every tracked file found **no** Supabase client, migration, RLS policy or Edge Function, no Next.js
routes, no sign-in, and no KalvKrew code (campus or squad context, Night Shift, profiles). WaveRoom is a Node
server plus a plain browser client. No database exists, so there are no migrations to protect.
Nothing in this branch reads or writes any KalvKrew system.

## What exists, and how it is kept

| Area | Existing feature | Preservation |
| --- | --- | --- |
| Server | `server.js` (Express + `ws`), HTTP 3000 + HTTPS 3443, `CLOUD_MODE`, `.env` loading | Same entry point, ports and variables |
| Routes | `/health`, `/api/rooms`, `/api/ice-servers`, `/api/tunnel` (GET, POST), `/api/server-info`, `/api/desktop-hello`, `/api/rooms/:code/upload`, `/media/*` | All kept. `/api/ice-servers` now needs a room token before it returns TURN credentials |
| Certificates | Pure JS LAN certificate, regenerated on IP change | Unchanged |
| Tunnel | Cloudflare Quick or named tunnel, `Go-Online.bat`, `PUBLIC_URL` | Unchanged |
| Rooms | 4-character codes, QR, LAN and public invite links, room discovery | Kept, shown in the Lounge |
| Resilience | Host grace period, host key resume, backoff, heartbeat, refresh rejoin | Kept, extended with media re-sync and ICE restart |
| Host controls | Co-host, lock, waiting room, mute, mute all, allow unmute, camera off, stop share, remove, spotlight, permissions, hand queue | Kept, two switches added (recording, clipping) |
| Calls | Camera and mic mesh, device pickers, Space to talk, walkie-talkie PTT, active speaker ring, pin, auto/grid/focus layouts | Kept |
| Sharing | Screen, lossless 48 kHz PCM audio, local video file, audio-only guest mode, Bluetooth offset, resync | Kept |
| Jam | YouTube, direct links, uploads, song requests, votes, DJ control, headset keys, host app launcher, now playing | Kept |
| Chat | History, code blocks, links, replies, reactions, timestamps, polls | Kept |
| Notes | Shared notes, decisions, Markdown export | Kept, under **More** |
| Recording | Record, clip next 30 s, download | Kept, plus instant replay, disk streaming and the Vault |
| Install | PWA, Docker, `Start/Stop-WaveRoom.bat`, `start.sh`, firewall helper | Unchanged |
| Tauri app | `src-tauri/`, updater, `release.yml` | Source untouched. Its release workflow now runs on `tauri-v*` tags so one tag cannot build two different apps |
| Tests | `resilience.js`, `host-controls.js`, `tls.js` | Still run by `npm test`, unedited |

## Rules for this branch

1. Existing WebSocket messages keep their names and shapes. New fields are additive.
2. Existing DOM ids keep working, because scripts and tests may rely on them.
3. The browser version keeps working without the desktop app. Desktop features sit behind `window.waveDesktop`.
