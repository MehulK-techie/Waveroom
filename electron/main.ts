import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, powerSaveBlocker, protocol, screen, session, shell, systemPreferences, Tray, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import log from 'electron-log/main';
import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { INVOKE_CHANNELS, type Activity, type AppCommand, type AppInfo, type Invokes, type MediaAccess, type Platform, type Pushes } from './bridge';
import { installCapture, PickerQueue } from './capture';
import { Library } from './library';
import { APP_ID, deepLinkFrom, launchPlan, PROTOCOL, updateSupport, windowChrome } from './platform';
import { DisplayWake } from './power';
import { parseRange } from './range';
import { finalizeMedia } from './remux';
import { startRoomServer, type RoomServer } from './room-server';
import { SettingsStore } from './settings';
import { Updater } from './updater';

const platform = process.platform as Platform;
const MEDIA_SCHEME = 'wavemedia';
const REPO_RELEASES = 'https://github.com/MehulK-techie/Waveroom/releases';

app.setName('WaveRoom');
if (process.env['WAVEROOM_USER_DATA']) app.setPath('userData', process.env['WAVEROOM_USER_DATA']); // tests use a throwaway profile
if (platform === 'win32') app.setAppUserModelId(APP_ID);
log.initialize();
log.transports.file.level = 'info';
log.errorHandler.startCatching({ showDialog: false });

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  try {
    start();
  } catch (err) {
    // Without this the process would stay alive with no window and no message.
    log.error('[startup]', err);
    dialog.showErrorBox('WaveRoom could not start', `${(err as Error).message}\n\nLog file: ${log.transports.file.getFile().path}`);
    app.exit(1);
  }
}

function start() {
  const settings = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'), app.getPath('videos'));
  const plan = launchPlan(platform, process.env, settings.value);
  // The display backend is chosen before this file runs, so switching to XWayland means starting again with the flag.
  if (plan.relaunchArg && !process.argv.includes(plan.relaunchArg)) {
    app.relaunch({ ...(process.env['APPIMAGE'] ? { execPath: process.env['APPIMAGE'] } : {}), args: [...process.argv.slice(1), plan.relaunchArg] });
    app.exit(0);
    return;
  }
  for (const [name, value] of plan.switches) { if (value === undefined) app.commandLine.appendSwitch(name); else app.commandLine.appendSwitch(name, value); }
  if (plan.disableHardwareAcceleration) app.disableHardwareAcceleration();

  protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }]);

  let win: BrowserWindow | null = null;
  let server: RoomServer | null = null;
  let tray: Tray | null = null;
  let quitting = false;
  let selfCapture = false;
  let pendingLink = deepLinkFrom(process.argv);
  let activity: Activity = { inRoom: false, micOn: false, watching: false, recording: false, clipping: false, room: '' };
  const wake = new DisplayWake(powerSaveBlocker);
  const library = new Library(path.join(app.getPath('userData'), 'library.json'), () => settings.value.libraryDir, finalizeMedia);

  const push = <K extends keyof Pushes>(channel: K, payload: Pushes[K]) => {
    if (!win || win.isDestroyed()) return false;
    win.webContents.send(channel, payload);
    return true;
  };
  const command = (c: AppCommand) => push('app:command', c);
  const ownOrigin = (url: string) => { try { return Boolean(server) && new URL(url).origin === server!.origin; } catch { return false; } };
  const picker = new PickerQueue((r) => push('capture:pick', r));

  const updater = new Updater(
    app.getVersion(),
    updateSupport(platform, { packaged: app.isPackaged, env: process.env, packageType: readPackageType() }),
    () => (activity.recording || library.active ? 'Stop the recording first.' : activity.inRoom ? 'Leave the room first, so the call is not cut off.' : ''),
    (s) => push('update:changed', s),
    log
  );

  // ---------------- window ----------------
  function show() {
    if (!win) { if (server) createWindow(); return; }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function createWindow() {
    const area = screen.getPrimaryDisplay().workAreaSize;
    win = new BrowserWindow({
      width: Math.min(1280, area.width), height: Math.min(800, area.height), minWidth: 760, minHeight: 520,
      title: 'WaveRoom', backgroundColor: '#0B0D12', show: false, icon: iconPath('icon.png'),
      ...windowChrome(platform),
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false }
    });
    const w = win;
    w.setMenuBarVisibility(false);
    w.once('ready-to-show', () => w.show());
    w.webContents.on('will-navigate', (e, url) => { if (!ownOrigin(url)) { e.preventDefault(); openExternal(url); } });
    w.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
    w.webContents.on('will-attach-webview', (e) => e.preventDefault());
    w.webContents.on('render-process-gone', (_e, d) => {
      log.error('[window] renderer gone', d.reason);
      picker.cancelAll();
      setActivity({ inRoom: false, micOn: false, watching: false, recording: false, clipping: false, room: '' });
      void library.finishAll().then(() => { if (!quitting && !w.isDestroyed()) w.reload(); });
    });
    for (const ev of ['minimize', 'hide'] as const) w.on(ev as 'hide', () => command('hidden'));
    for (const ev of ['restore', 'show'] as const) w.on(ev as 'show', () => command('visible'));
    w.on('close', (e) => {
      if (quitting) return;
      // Closing the window during a call keeps the call alive in the tray. Outside a call it quits (macOS: stays in the Dock).
      if (activity.inRoom && settings.value.minimizeToTray && (tray || platform === 'darwin')) {
        e.preventDefault();
        w.hide();
        return;
      }
      if (platform === 'darwin') return;
      e.preventDefault();
      app.quit();
    });
    w.on('closed', () => { if (win === w) win = null; });
    void w.loadURL(server!.origin);
  }

  function openExternal(url: string) {
    let ok = false;
    try { ok = new URL(url).protocol === 'https:'; } catch { /* not a URL */ }
    if (ok) void shell.openExternal(url);
    return ok;
  }

  // ---------------- tray, shortcuts, power ----------------
  function refreshTray() {
    if (!tray) return;
    tray.setToolTip(activity.inRoom ? `WaveRoom: in room ${activity.room}` : 'WaveRoom');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open WaveRoom', click: show },
      { type: 'separator' },
      { label: activity.micOn ? 'Mute microphone' : 'Unmute microphone', enabled: activity.inRoom, click: () => command('mute') },
      { label: 'Save a clip', enabled: activity.inRoom, click: () => command('clip') },
      { label: activity.recording ? 'Stop recording' : 'Start recording', enabled: activity.inRoom, click: () => command('record') },
      { label: 'Leave room', enabled: activity.inRoom, click: () => { command('leave'); } },
      { type: 'separator' },
      { label: 'Quit WaveRoom', click: () => app.quit() }
    ]));
  }
  function createTray() {
    try {
      const image = nativeImage.createFromPath(iconPath('32x32.png')).resize({ width: platform === 'darwin' ? 18 : 22 });
      tray = new Tray(image);
      tray.on('click', show);
      refreshTray();
    } catch (err) { log.warn('[tray] not available', err); } // e.g. GNOME without the AppIndicator extension
  }

  function refreshShortcuts() {
    globalShortcut.unregisterAll();
    if (!activity.inRoom || !settings.value.globalShortcuts) return; // don't take keys from other apps outside a call
    for (const name of ['mute', 'clip', 'record'] as const) {
      const keys = settings.value.shortcuts[name];
      if (!keys) continue;
      let ok = false;
      try { ok = globalShortcut.register(keys, () => command(name)); } catch { /* invalid on this platform */ }
      if (!ok) log.warn(`[shortcuts] ${keys} is taken by another app`);
    }
  }

  function setActivity(next: Activity) {
    const roomChanged = next.inRoom !== activity.inRoom;
    activity = next;
    wake.update(activity);
    // Chromium slows timers in hidden windows. That is right when idle and wrong while a recording is being composed.
    if (win && !win.isDestroyed()) win.webContents.setBackgroundThrottling(!(activity.recording || activity.clipping));
    if (roomChanged) refreshShortcuts();
    refreshTray();
  }

  powerMonitor.on('suspend', () => { wake.release(); command('suspend'); });
  powerMonitor.on('resume', () => { wake.update(activity); command('resume'); });

  // ---------------- deep links ----------------
  function openLink(link: string) {
    if (!link) return;
    show();
    if (!push('app:deepLink', link)) pendingLink = link;
  }
  app.on('second-instance', (_e, argv) => { const link = deepLinkFrom(argv); if (link) openLink(link); else show(); });
  app.on('open-url', (e, url) => { e.preventDefault(); if (app.isReady() && win) openLink(url); else pendingLink = url; });
  if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);

  // ---------------- IPC ----------------
  const trustedSender = (e: IpcMainEvent | IpcMainInvokeEvent) => Boolean(e.senderFrame && e.senderFrame.parent === null && ownOrigin(e.senderFrame.url));
  const info = (): AppInfo => ({
    version: app.getVersion(), platform, arch: process.arch, packaged: app.isPackaged, wayland: plan.wayland,
    electron: process.versions.electron, chrome: process.versions.chrome,
    gpu: { ...app.getGPUFeatureStatus() } as unknown as Record<string, string>,
    settings: settings.value, restartNeeded: settings.restartNeeded
  });
  const access = (kind: keyof MediaAccess) => (platform === 'linux' ? 'granted' : systemPreferences.getMediaAccessStatus(kind));

  const handlers: { [K in keyof Invokes]: (...args: Invokes[K][0]) => Invokes[K][1] | Promise<Invokes[K][1]> } = {
    'app:info': info,
    'app:relaunch': () => {
      if (activity.recording || library.active) return false;
      app.relaunch(process.env['APPIMAGE'] ? { execPath: process.env['APPIMAGE'], args: process.argv.slice(1) } : undefined);
      app.quit();
      return true;
    },
    'app:openExternal': (url) => openExternal(String(url)),
    'app:notify': ({ title, body }) => {
      if (win?.isFocused() || !Notification.isSupported()) return;
      const n = new Notification({ title: String(title).slice(0, 80), body: String(body).slice(0, 200), icon: iconPath('icon.png') });
      n.on('click', show);
      n.show();
    },
    'settings:set': (patch) => {
      const { libraryDir: _ignored, ...safe } = patch; // the folder can only be changed through the native dialog
      settings.set(safe);
      if (platform !== 'linux') app.setLoginItemSettings({ openAtLogin: settings.value.startOnLogin });
      refreshShortcuts();
      return info();
    },
    'settings:chooseFolder': async () => {
      const options: Electron.OpenDialogOptions = { title: 'Where should recordings and clips go?', defaultPath: settings.value.libraryDir, properties: ['openDirectory', 'createDirectory'] };
      const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      if (!r.canceled && r.filePaths[0]) settings.set({ libraryDir: r.filePaths[0] });
      return info();
    },
    'capture:armSelf': () => { selfCapture = true; },
    'capture:answer': (id, answer) => picker.answer(id, answer),
    'access:status': () => ({ microphone: access('microphone'), camera: access('camera'), screen: access('screen') }),
    'access:request': (kind) => (platform === 'darwin' ? systemPreferences.askForMediaAccess(kind) : true),
    'access:open': (kind) => {
      const url = platform === 'darwin'
        ? `x-apple.systempreferences:com.apple.preference.security?Privacy_${{ microphone: 'Microphone', camera: 'Camera', screen: 'ScreenCapture' }[kind]}`
        : platform === 'win32' ? `ms-settings:privacy-${kind === 'camera' ? 'webcam' : 'microphone'}` : '';
      if (url) void shell.openExternal(url);
    },
    'media:begin': (item) => library.begin(item),
    'media:append': (id, chunk) => library.append(id, chunk),
    'media:writeAt': (id, chunk, position) => library.writeAt(id, chunk, position),
    'media:finish': (id, done) => library.finish(id, done),
    'media:discard': (id) => library.discard(id),
    'library:list': () => library.list(),
    'library:rename': (id, title) => library.rename(id, String(title)),
    'library:remove': async (id) => {
      const f = library.fileFor(id);
      if (!f) return false;
      try { await shell.trashItem(f.file); } catch { await rm(f.file, { force: true }); } // no trash on some mounts
      library.forget(id);
      return true;
    },
    'library:reveal': (id) => { const f = library.fileFor(id); if (f) shell.showItemInFolder(f.file); return Boolean(f); },
    'update:state': () => updater.state,
    'update:check': () => updater.check(),
    'update:download': () => updater.download(),
    'update:install': async (confirmed) => {
      if (confirmed === true) await saveRecording();
      return updater.install(() => { quitting = true; }, confirmed === true);
    }
  };
  for (const channel of INVOKE_CHANNELS) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!trustedSender(event)) throw new Error('Not allowed');
      return (handlers[channel] as (...a: unknown[]) => unknown)(...args);
    });
  }
  ipcMain.on('app:activity', (event, a: Activity) => { if (trustedSender(event)) setActivity(a); });

  // ---------------- quitting: let the page flush a running recording first ----------------
  /** Asks the page to stop and write out a running recording, and closes any file still open. */
  async function saveRecording() {
    await new Promise<void>((resolve) => {
      if (!library.active || !push('app:flush', null)) { resolve(); return; }
      ipcMain.once('app:flushed', () => resolve());
      setTimeout(resolve, 5000);
    });
    await library.finishAll().catch((err) => log.error('[library] finish on quit', err));
  }
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    void saveRecording().finally(() => app.quit());
  });
  app.on('will-quit', () => { globalShortcut.unregisterAll(); wake.release(); server?.stop(); });
  app.on('window-all-closed', () => { if (platform !== 'darwin') app.quit(); });
  app.on('activate', show);

  // ---------------- startup ----------------
  void app.whenReady().then(async () => {
    log.info(`WaveRoom ${app.getVersion()} on ${platform} ${os.release()} (Electron ${process.versions.electron}${plan.wayland ? ', Wayland' : ''})`);
    log.info('[gpu]', JSON.stringify(app.getGPUFeatureStatus()));
    if (platform !== 'darwin') Menu.setApplicationMenu(null); // macOS needs its default menu for Cmd+C, Cmd+Q and friends

    const ses = session.defaultSession;
    const allowed = new Set(['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection', 'notifications', 'mediaKeySystem']);
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      const own = ownOrigin(details.requestingUrl);
      // The YouTube player may go fullscreen and nothing else.
      callback(allowed.has(permission) && (own || (permission === 'fullscreen' && contents === win?.webContents)));
    });
    ses.setPermissionCheckHandler((_c, permission, origin) => allowed.has(permission) && ownOrigin(origin));
    installCapture(ses, ownOrigin, {
      platform, osRelease: os.release(), wayland: plan.wayland,
      getSources: desktopCapturer.getSources.bind(desktopCapturer),
      pick: (sources, audio) => picker.ask(sources, audio),
      onError: (m) => { push('capture:error', m); },
      takeSelfRequest: () => { const v = selfCapture; selfCapture = false; return v; }
    });
    // Friends on the same Wi-Fi serve rooms with WaveRoom's own self-signed certificate. Accept that one kind of
    // certificate, and only for private addresses. Every public host keeps normal certificate checks.
    ses.setCertificateVerifyProc((req, cb) => {
      const lan = /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(req.hostname);
      cb(lan && req.certificate.subjectName === 'WaveRoom Local' ? 0 : -3);
    });
    ses.webRequest.onHeadersReceived((details, cb) => {
      if (details.resourceType !== 'mainFrame' || !ownOrigin(details.url)) { cb({}); return; }
      cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } });
    });
    protocol.handle(MEDIA_SCHEME, (req) => serveMedia(library, req, server?.origin ?? ''));

    try {
      server = await startRoomServer(serverScript(), app.getPath('userData'), app.getVersion(), log);
    } catch (err) {
      log.error('[server]', err);
      dialog.showErrorBox('WaveRoom could not start', `${(err as Error).message}\n\nLog file: ${log.transports.file.getFile().path}`);
      quitting = true;
      app.quit();
      return;
    }
    server.onExit((code) => {
      if (quitting) return;
      log.error(`[server] stopped (${code})`);
      void library.finishAll().then(() => {
        dialog.showErrorBox('WaveRoom stopped', 'The room server closed unexpectedly. WaveRoom will restart.');
        quitting = true;
        app.relaunch();
        app.quit();
      });
    });

    createTray();
    createWindow();
    win!.webContents.once('did-finish-load', () => { if (pendingLink) setTimeout(() => { openLink(pendingLink); pendingLink = ''; }, 400); });
    void library.recover().then((n) => { if (n) log.info(`[library] recovered ${n} unfinished recording(s)`); });
    setTimeout(() => { void updater.check(); }, 10000); // after startup, so it never slows the launch
    log.info(`Releases: ${REPO_RELEASES}`);
  });
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://s.ytimg.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  `media-src 'self' blob: data: http: https: ${MEDIA_SCHEME}:`,
  `connect-src 'self' blob: http: https: ws: wss: ${MEDIA_SCHEME}:`,
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
  "worker-src 'self' blob:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

/** wavemedia://item/<id>: library files by id only, so the page can never name a path. Supports seeking. */
async function serveMedia(library: Library, req: Request, origin: string): Promise<Response> {
  const cors = { 'Access-Control-Allow-Origin': origin };
  const found = library.fileFor(new URL(req.url).pathname.slice(1));
  if (!found) return new Response(null, { status: 404, headers: cors });
  const size = fs.statSync(found.file).size;
  const range = parseRange(req.headers.get('range'), size);
  if (range === 'invalid') return new Response(null, { status: 416, headers: { ...cors, 'Content-Range': `bytes */${size}` } });
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const body = Readable.toWeb(fs.createReadStream(found.file, { start, end })) as unknown as BodyInit;
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      ...cors, 'Content-Type': found.mime, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
    }
  });
}

const serverScript = () => (app.isPackaged ? path.join(process.resourcesPath, 'server', 'server.cjs') : path.join(__dirname, '..', 'server', 'server.cjs'));
const iconPath = (name: string) => (app.isPackaged ? path.join(process.resourcesPath, 'icons', name) : path.join(__dirname, '..', '..', 'src-tauri', 'icons', name));
function readPackageType() {
  try { return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim(); } catch { return ''; }
}
