import fs from 'node:fs';
import path from 'node:path';
import type { Settings } from './bridge';

export const defaults = (videosDir: string): Settings => ({
  hardwareAcceleration: true,
  shareCompatibility: false,
  linuxBackend: 'auto',
  startOnLogin: false,
  minimizeToTray: true,
  globalShortcuts: true,
  shortcuts: { mute: 'CmdOrCtrl+Shift+M', clip: 'CmdOrCtrl+Shift+K', record: 'CmdOrCtrl+Shift+R' },
  libraryDir: path.join(videosDir, 'Waveroom')
});

/** Settings that Chromium reads once at launch. */
export const LAUNCH_KEYS = ['hardwareAcceleration', 'shareCompatibility', 'linuxBackend'] as const;

const ACCELERATOR = /^([A-Za-z]+\+)+([A-Z0-9]|F\d{1,2})$|^F\d{1,2}$/;

/** Keeps only known keys with valid values, so a damaged file or a bad message can't store nonsense. */
export function sanitize(input: unknown, base: Settings): Settings {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out: Settings = { ...base, shortcuts: { ...base.shortcuts } };
  for (const key of ['hardwareAcceleration', 'shareCompatibility', 'startOnLogin', 'minimizeToTray', 'globalShortcuts'] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  const backend = raw['linuxBackend'];
  if (backend === 'auto' || backend === 'wayland-vaapi' || backend === 'xwayland' || backend === 'software') out.linuxBackend = backend;
  if (typeof raw['libraryDir'] === 'string' && path.isAbsolute(raw['libraryDir'])) out.libraryDir = raw['libraryDir'];
  const keys = (raw['shortcuts'] ?? {}) as Record<string, unknown>;
  for (const k of ['mute', 'clip', 'record'] as const) {
    const v = keys[k];
    if (typeof v === 'string' && (v === '' || ACCELERATOR.test(v))) out.shortcuts[k] = v;
  }
  return out;
}

export class SettingsStore {
  readonly launched: Settings;
  private current: Settings;
  constructor(private readonly file: string, videosDir: string) {
    let saved: unknown = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first launch, or a damaged file: use defaults */ }
    this.current = sanitize(saved, defaults(videosDir));
    this.launched = structuredClone(this.current);
  }
  get value(): Settings { return this.current; }
  get restartNeeded() { return LAUNCH_KEYS.some((k) => this.current[k] !== this.launched[k]); }
  set(patch: unknown) {
    this.current = sanitize(patch, this.current);
    writeJson(this.file, this.current);
    return this.current;
  }
}

/** Write to a temporary file, then rename: a crash can't leave half a JSON file behind. */
export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
