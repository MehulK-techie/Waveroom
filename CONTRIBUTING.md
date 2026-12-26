# Contributing to WaveRoom

Thanks for helping out! Bug reports, ideas and pull requests are all welcome.

## Local development setup

1. Install [Node.js 18 or newer](https://nodejs.org/) and Git.
2. Fork the repository on GitHub, then clone your fork:

   ```bash
   git clone https://github.com/<your-username>/Waveroom.git
   cd Waveroom
   npm install
   ```

3. Start the server with auto-restart on save:

   ```bash
   npm run dev
   ```

4. Open **https://localhost:3443** and accept the self-signed certificate once. To test from a phone, use the LAN link or QR code printed in the terminal (see the README's [HTTPS section](README.md#https-lan-and-internet-access)).

Settings come from environment variables; see [`.env.example`](.env.example). The front end in `public/` is plain JavaScript with no build step, so a browser refresh picks up client changes.

## Running the tests

```bash
npm test                 # unit tests and the server suites
npm run test:electron    # desktop main process
npm run lint && npm run typecheck
```

`npm test` starts with quick unit tests (`test/unit/`: sync, clip buffer, codecs, invites) and then runs these suites against a real server:

- `test/resilience.js` (port `3997`): reconnects, the host grace period and the WebSocket heartbeat.
- `test/host-controls.js` (port `3996`): host and co-host permissions, the waiting room and lock, mute / unmute rules, spotlight, hands, chat history, replies, reactions, polls, notes and `/health`.

Every line should print `ok` and each run should end with `all passed`. Make sure nothing else is using those ports. `npm run test:bundle` runs the host-controls suite against the bundled desktop server in `build/server/`.

- `test/standalone.js`: room modes, recording and clipping permissions, relay credentials and playback sync.
- `test/tls.js`: the self-signed certificate.

## Working on the desktop app

The standalone app lives in `electron/`. `npm run app:dev` builds and opens it, and `npm run app:dir` packages it unpacked. See [STANDALONE.md](STANDALONE.md).

The older Tauri app lives in `src-tauri/`. You need [Rust](https://rustup.rs/) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
npm run build          # bundle the server + client into build/server/
npm run fetch:node     # download the pinned Node.js runtime into src-tauri/binaries/
cd src-tauri && cargo check
cd .. && npm run desktop:dev
```

Pull requests run lint, type checks, `npm test`, `npm run test:electron`, `npm run build`, `npm run test:bundle` and `cargo check` (warnings fail) in CI.

If you change behaviour that a test covers, update the test in the same pull request. New features are much easier to review with a test next to them.

## Pull request guidelines

- **Branch from `main`** and keep each PR focused on one change.
- **Describe what and why** in the PR: what problem it solves, how you tested it, and screenshots or a short clip for UI changes.
- **Run `npm test`** before opening the PR and say in the description that it passes.
- **Test on more than one device** when you touch calls, audio or streaming. A laptop plus a phone on the same Wi-Fi catches most issues.
- **Match the existing style:** 2-space indentation, single quotes, semicolons, `'use strict'` in Node files, `cargo fmt` for Rust, and no new build tooling for `public/`.
- **Keep dependencies light.** Discuss a new npm dependency in an issue first.
- **Never commit secrets or generated files**: `.env`, anything in `certs/`, updater signing keys, `node_modules/`, `build/`, `src-tauri/target/`, `src-tauri/binaries/`, logs or uploaded media. `.gitignore` already covers these.
- Use clear commit messages, for example `fix: rejoin room after Wi-Fi drop` or `feat: add host lock for chat`.

## Reporting bugs

Open an issue with:

- What you expected and what happened instead
- Steps to reproduce
- The host's OS, and the browser and device for each participant
- Whether you were on the same Wi-Fi, a hotspot, or the internet (Cloudflare Tunnel / proxy)
- Any errors from the terminal or the browser console

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
