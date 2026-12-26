// The contract between the page (window.waveDesktop) and the main process. The preload script implements it and every
// channel is listed here once, so a renamed channel or a changed payload fails `tsc`.

export type Platform = 'darwin' | 'win32' | 'linux';
export type LinuxBackend = 'auto' | 'wayland-vaapi' | 'xwayland' | 'software';

export interface Shortcuts { mute: string; clip: string; record: string }

export interface Settings {
  hardwareAcceleration: boolean;
  shareCompatibility: boolean;
  linuxBackend: LinuxBackend;
  startOnLogin: boolean;
  minimizeToTray: boolean;
  globalShortcuts: boolean;
  shortcuts: Shortcuts;
  libraryDir: string;
}

export interface AppInfo {
  version: string;
  platform: Platform;
  arch: string;
  packaged: boolean;
  wayland: boolean;
  electron: string;
  chrome: string;
  gpu: Record<string, string>;
  settings: Settings;
  /** True while a saved setting differs from what this launch is running with. */
  restartNeeded: boolean;
}

export interface CaptureSource { id: string; name: string; kind: 'screen' | 'window'; thumbnail: string }
export interface PickRequest { id: number; sources: CaptureSource[]; audioAvailable: boolean }
export interface PickAnswer { sourceId: string | null; audio: boolean }

export type MediaKind = 'recording' | 'clip';
export interface LibraryItem {
  id: string;
  kind: MediaKind;
  title: string;
  file: string;
  mime: string;
  size: number;
  durationMs: number;
  createdAt: number;
  room: string;
  mode: string;
  thumbnail: string;
}
export interface NewItem { kind: MediaKind; title: string; mime: string; room: string; mode: string }
export interface FinishInfo { durationMs: number; thumbnail: string }

export type UpdateState =
  | { status: 'idle' | 'checking' | 'current'; version: string }
  | { status: 'unsupported'; version: string; reason: string }
  | { status: 'available'; version: string; next: string; notes: string }
  | { status: 'downloading'; version: string; next: string; notes: string; percent: number }
  | { status: 'ready'; version: string; next: string; notes: string }
  | { status: 'error'; version: string; reason: string };

export type AccessState = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
export interface MediaAccess { microphone: AccessState; camera: AccessState; screen: AccessState }

export interface Activity { inRoom: boolean; micOn: boolean; watching: boolean; recording: boolean; clipping: boolean; room: string }
export type AppCommand = 'mute' | 'clip' | 'record' | 'leave' | 'hidden' | 'visible' | 'suspend' | 'resume';

/** Request/response channels: argument tuple and result. */
export interface Invokes {
  'app:info': [[], AppInfo];
  'app:relaunch': [[], boolean];
  'app:openExternal': [[string], boolean];
  'app:notify': [[{ title: string; body: string }], void];
  'settings:set': [[Partial<Settings>], AppInfo];
  'settings:chooseFolder': [[], AppInfo];
  'capture:armSelf': [[], void];
  'capture:answer': [[number, PickAnswer], void];
  'access:status': [[], MediaAccess];
  'access:request': [['microphone' | 'camera'], boolean];
  'access:open': [[keyof MediaAccess], void];
  'media:begin': [[NewItem], string];
  'media:append': [[string, Uint8Array], number];
  'media:writeAt': [[string, Uint8Array, number], void];
  'media:finish': [[string, FinishInfo], LibraryItem | null];
  'media:discard': [[string], void];
  'library:list': [[], LibraryItem[]];
  'library:rename': [[string, string], LibraryItem | null];
  'library:remove': [[string], boolean];
  'library:reveal': [[string], boolean];
  'update:state': [[], UpdateState];
  'update:check': [[], UpdateState];
  'update:download': [[], UpdateState];
  /** `confirmed`: the person agreed to restart in the middle of a call or recording. */
  'update:install': [[confirmed?: boolean], { ok: boolean; reason: string }];
}
/** Page to main, no answer. */
export interface Sends {
  'app:activity': Activity;
  'app:flushed': null;
}
/** Main to page. */
export interface Pushes {
  'app:command': AppCommand;
  'app:flush': null;
  'app:deepLink': string;
  'capture:pick': PickRequest;
  'capture:error': string;
  'update:changed': UpdateState;
}

type Call<K extends keyof Invokes> = (...args: Invokes[K][0]) => Promise<Invokes[K][1]>;
export type Unsubscribe = () => void;

export interface WaveDesktop {
  platform: Platform;
  invoke<K extends keyof Invokes>(channel: K, ...args: Invokes[K][0]): ReturnType<Call<K>>;
  send<K extends keyof Sends>(channel: K, payload: Sends[K]): void;
  on<K extends keyof Pushes>(channel: K, handler: (payload: Pushes[K]) => void): Unsubscribe;
}

export const INVOKE_CHANNELS = [
  'app:info', 'app:relaunch', 'app:openExternal', 'app:notify', 'settings:set', 'settings:chooseFolder',
  'capture:armSelf', 'capture:answer', 'access:status', 'access:request', 'access:open',
  'media:begin', 'media:append', 'media:writeAt', 'media:finish', 'media:discard',
  'library:list', 'library:rename', 'library:remove', 'library:reveal',
  'update:state', 'update:check', 'update:download', 'update:install'
] as const satisfies readonly (keyof Invokes)[];
export const SEND_CHANNELS = ['app:activity', 'app:flushed'] as const satisfies readonly (keyof Sends)[];
export const PUSH_CHANNELS = ['app:command', 'app:flush', 'app:deepLink', 'capture:pick', 'capture:error', 'update:changed'] as const satisfies readonly (keyof Pushes)[];
