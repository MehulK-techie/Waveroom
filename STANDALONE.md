# WaveRoom standalone desktop app

The Electron app for Fedora, Windows and macOS. It carries the same room server and interface as the browser version, and adds system sound capture, recordings on disk, instant clips, a tray icon, global shortcuts and auto-updates.

- [Run it](#run-it)
- [Settings and secrets](#settings-and-secrets)
- [Watching together from different networks](#watching-together-from-different-networks)
- [Cut a release](#cut-a-release)
- [How it is built](#how-it-is-built)
- [Limits you should know](#limits-you-should-know)
- [What was tested, and what needs your devices](#what-was-tested-and-what-needs-your-devices)

## Run it

### From source (any system)

Node.js 22 or newer.

```bash
npm ci
npm run app:dev       # build and open the app
npm run app:dist      # installers for this system, in dist-desktop/
npm run app:dir       # unpacked app only, quicker
```

### Fedora

```bash
chmod +x WaveRoom-*-linux-x86_64.AppImage && ./WaveRoom-*-linux-x86_64.AppImage
# or
sudo dnf install ./WaveRoom-*-linux-x86_64.rpm
```

- The AppImage uses the static runtime, so it does **not** need `libfuse2`. It does need FUSE 3 (`fusermount3`), which Fedora Workstation includes. Without FUSE, run it with `--appimage-extract-and-run`.
- The AppImage updates itself in place. It finds its own file through the `APPIMAGE` variable, which the runtime sets, so start the AppImage directly and keep it in a folder you can write to. The rpm asks for your password when it updates.
- `waveroom://` links open the app after an rpm or deb install. For a plain AppImage, use a tool such as Gear Lever to add it to your menu.
- On Wayland, the share dialog belongs to the desktop. Pick the screen once, and WaveRoom does not add a second dialog.
- **Settings › Performance › Graphics backend** has Auto, Wayland + VA-API, XWayland and Software. If the window flickers or stays black, use XWayland. If it does not open at all, start it once with `--disable-gpu` or `--disable-vulkan` and then change the setting.
- GNOME needs the AppIndicator extension to show the tray icon.

### Windows 10 and 11

Run `WaveRoom-*-windows-x64.exe`. You can choose the folder, and it adds Start menu and desktop shortcuts. Until the installer is signed, SmartScreen shows "Windows protected your PC": choose **More info**, then **Run anyway**. Allow the firewall prompt on private networks so that phones on your Wi-Fi can join.

If screen sharing shows a black picture, turn on **Settings › Performance › Compatibility mode**.

Uninstalling asks whether to remove settings. It never touches your recordings.

### macOS

Open the `arm64` dmg on Apple Silicon or the `x64` dmg on Intel. A build without an Apple certificate is blocked on first launch: allow it in **System Settings › Privacy & Security › Open Anyway**. Such a build also **cannot update itself**, because macOS only accepts updates signed by the same developer.

macOS asks for camera, microphone and screen recording the first time you use each. Screen recording needs an app restart after you allow it. System sound needs macOS 14.2 or later. macOS 15 and later use Apple's own share picker.

### Where things are stored

| | Fedora | Windows | macOS |
| --- | --- | --- | --- |
| Recordings and clips | `~/Videos/Waveroom` | `Videos\Waveroom` | `~/Movies/Waveroom` |
| Data folder (settings, library index, `.env`, `logs/main.log`) | `~/.config/WaveRoom` | `%APPDATA%\WaveRoom` | `~/Library/Application Support/WaveRoom` |

Change the recordings folder in **Vault › Change folder**.

## Settings and secrets

The app needs no configuration on one Wi-Fi network. Everything else goes into a file named `.env`, next to `server.js` when you run the server, or in the data folder above for the desktop app. [`.env.example`](.env.example) lists every variable. Restart after a change, and never commit the file.

| Variable | For |
| --- | --- |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | Cloudflare TURN relay |
| `TURN_URLS`, `TURN_SECRET` | your own coturn with `use-auth-secret` |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | a relay with fixed credentials |
| `TURN_PROVIDER` | `auto` (default), `cloudflare`, `coturn`, `static` or `none` |
| `TURN_TTL` | relay credential lifetime in seconds, default 14400 |
| `STUN_URLS` | default Cloudflare and Google STUN |
| `PUBLIC_URL`, `WAVEROOM_TUNNEL`, `TUNNEL_TOKEN` | an address that people outside your Wi-Fi can open |

Relay secrets stay on the host's computer. Guests get short-lived credentials, and only with a token the server gives them when they are let into a room. No GitHub token is inside the app.

## Watching together from different networks

1. **Give friends an address.** In the Lounge choose **Anywhere**. This starts a free Cloudflare tunnel (needs `cloudflared`), or uses `PUBLIC_URL`.
2. **Set up a relay.** College Wi-Fi, mobile data and strict routers often block direct connections. Cloudflare: in the dashboard open **Realtime › TURN**, create a key and put its ID and token in `.env`. coturn: listen on 443 for UDP, TCP and TLS, turn on `use-auth-secret`, and set `TURN_URLS` as shown in `.env.example`.
3. **Check it.** In a room, open the network pill and press **Test connection**. It tries STUN and the relay and says which works.

### Two-network test, 10 minutes

You need one laptop on home Wi-Fi and one on a phone hotspot.

1. Host on Wi-Fi, choose **Anywhere**, start a **Movie Night** and send the link. Join from the hotspot laptop.
2. Open the network pill on both. Expect **Direct P2P** or a TURN relay, a latency number and no steady packet loss.
3. Set `TURN_PROVIDER=none` and restart the host. If the connection now fails, your networks need the relay. Put it back.
4. Play the same local file on both and seek a few times. The pictures should meet again within about a second.
5. Turn the guest's hotspot off for 10 seconds, then on. The guest should come back without reloading.
6. Move the host from Wi-Fi to the hotspot during the call. Expect "Reconnecting" and then a recovery.
7. Switch to **Music Jam**, queue a song and talk over it. The music should dip and come back.
8. Record for a minute and save a clip on the host. The guest must see **REC** and **CLIP READY** with the host's name.

## Cut a release

```bash
git checkout main && git pull
git tag v1.0.0
git push origin v1.0.0
```

[`release-desktop.yml`](.github/workflows/release-desktop.yml) takes the version from the tag, builds on Linux, Windows and macOS, and publishes one GitHub Release with every installer, the `latest*.yml` files and the blockmaps. Installed apps check that release at launch and in **Settings › Updates**. They never restart on their own during a call or a recording, and **Restart to update** asks first if one is running. A tag such as `v1.1.0-beta.1` becomes a pre-release.

To test updates, install `v1.0.0`, push `v1.0.1`, wait for the workflow, then press **Check now**.

The older Tauri app in `src-tauri/` still builds, now from tags like `tauri-v6.1.0`. Its releases are never marked "latest", because the Electron updater follows that mark. The Tauri app's own 1-click updater reads the same mark, so once an Electron release is out, Tauri users must download new versions by hand.

### Signing (optional, recommended before you share it widely)

Add these under **Settings › Secrets and variables › Actions**. Without them the build works and the workflow prints a warning.

| Secret | Effect |
| --- | --- |
| `MAC_CSC_LINK` (base64 `.p12`), `MAC_CSC_KEY_PASSWORD` | signs the Mac app, which also makes Mac auto-updates work |
| `APPLE_API_KEY` (contents of the `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | notarizes it, so there is no first-launch block |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, `WIN_PUBLISHER_NAME` | signs the Windows installer |

While Windows builds are unsigned, `verifyUpdateCodeSignature` is off and an update is checked only by its SHA-512 from the GitHub release. Adding the Windows secrets turns the publisher check on (see the TODO in `electron-builder.config.cjs`). An installed unsigned beta accepts the first signed version.

## How it is built

```
electron/                    main process and preload (TypeScript)
public/                      the interface, shared with browsers, no build step
server.js, ice.js, tunnel.js the room server, run inside the app in a separate process
electron-builder.config.cjs  packaging for all three systems
desktop/resources/           icons, macOS entitlements, uninstaller question
```

- The window has context isolation and the sandbox on and Node.js off. It can only call the fixed list in `electron/bridge.ts`. Fuses switch off `ELECTRON_RUN_AS_NODE` and debugging flags in packaged builds.
- Playback follows one host clock. Under 150 ms nothing happens, from 150 to 400 ms the speed changes slightly, and above 400 ms it jumps.
- Recordings reach the disk every 2 seconds, so a crash costs at most the last moments. They become MP4 on stop without re-encoding.
- Instant clips keep only the last 15 to 90 seconds in memory, already compressed.

## Limits you should know

- **No media server (SFU).** Everyone sends directly to everyone. Quality drops automatically as people join, and the app warns above 4 remote viewers. LiveKit is not integrated. For bigger groups, play the same file, link or YouTube video in sync, which costs almost no upload.
- **Protected streaming sites** (Netflix, Prime Video and similar) show black when shared. That is their copy protection.
- **Linux system sound includes WaveRoom itself**, so friends may hear their own voices back while you share sound. The app warns you. Play the file or link in sync instead, or have friends mute. Windows and macOS leave WaveRoom's own sound out.
- **Wayland asks which screen to share every time.** Electron offers no way to keep the portal's restore token.
- **Linux clips use H.264 video with Opus sound.** Some phone players do not play that sound. VLC and browsers do.
- **Rooms live in memory.** Closing the host app ends the room.

## What was tested, and what needs your devices

Tested in a Linux container without a graphics card, using virtual cameras and screens: unit, server and Electron tests, lint and type checks. Also the real app with up to three people in one room (calls, screen share, system sound, sync, music, reconnects, recording, clips, trimming), the packaged AppImage, and a real update from 1.0.0 to 1.0.1 from a local update server. The rpm and deb were built but not installed. The Windows and Intel Mac apps were packaged but never started.

Not tested: a real TURN relay, two real networks, hardware video encoding, Wayland, and anything on Windows or macOS.

**Fedora on Wayland**
- [ ] AppImage and rpm open, with the right icon in the dock
- [ ] Sharing a screen shows one GNOME or KDE dialog, not two
- [ ] System sound reaches a friend
- [ ] The network pill shows a **Hardware** encoder after choosing Wayland + VA-API
- [ ] `Ctrl+Shift+K` saves a clip while another window has focus
- [ ] A `waveroom://join/CODE` link opens the app
- [ ] Check now installs an update

**Windows 11**
- [ ] The installer offers a folder choice and creates both shortcuts
- [ ] Minimize, maximize and close match the dark title bar
- [ ] The share picker shows windows and screens, and system sound works without echo
- [ ] A hardware encoder appears in the network pill
- [ ] A full-screen game or film can be shared, and Compatibility mode fixes a black picture
- [ ] Start on login, tray and update work
- [ ] Uninstalling asks about settings and leaves recordings alone

**Mac with Apple Silicon**
- [ ] First launch works after **Open Anyway**
- [ ] Camera, microphone and screen recording prompts show WaveRoom's own text
- [ ] The Apple share picker appears on macOS 15 or later
- [ ] System sound works on macOS 14.2 or later
- [ ] The traffic-light buttons do not cover the logo
- [ ] The network pill shows a VideoToolbox encoder
- [ ] With a signed build, an update installs
