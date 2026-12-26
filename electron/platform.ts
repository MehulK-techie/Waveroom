// Everything that differs between macOS, Windows and Linux, as pure functions so each branch can be unit tested.
import type { Platform, Settings } from './bridge';

export const APP_ID = 'dev.mehulk.waveroom.desktop';
export const PROTOCOL = 'waveroom';

type Env = Record<string, string | undefined>;

export const isWayland = (platform: Platform, env: Env) =>
  platform === 'linux' && (env['XDG_SESSION_TYPE'] === 'wayland' || Boolean(env['WAYLAND_DISPLAY']));

export interface LaunchPlan { switches: [string, string?][]; disableHardwareAcceleration: boolean; wayland: boolean; relaunchArg: string }

/** Chromium switches for this launch. They can only be set before the app is ready, so changes need a restart. */
export function launchPlan(platform: Platform, env: Env, settings: Pick<Settings, 'hardwareAcceleration' | 'shareCompatibility' | 'linuxBackend'>): LaunchPlan {
  const enable: string[] = [];
  const disable: string[] = [];
  const switches: LaunchPlan['switches'] = [];
  let disableHardwareAcceleration = !settings.hardwareAcceleration;
  let wayland = false;
  let relaunchArg = '';

  if (platform === 'linux') {
    const forceX11 = settings.linuxBackend === 'xwayland';
    wayland = isWayland(platform, env) && !forceX11;
    enable.push('WebRTCPipeWireCapturer');
    if (wayland) enable.push('GlobalShortcutsPortal');
    if (forceX11 && isWayland(platform, env)) relaunchArg = '--ozone-platform=x11';
    if (settings.linuxBackend === 'wayland-vaapi') enable.push('AcceleratedVideoEncoder', 'AcceleratedVideoDecodeLinuxGL', 'VaapiIgnoreDriverChecks');
    if (settings.linuxBackend === 'software') disableHardwareAcceleration = true;
  }
  if (platform === 'win32' && settings.shareCompatibility) disable.push('D3D12VideoEncodeAccelerator', 'D3D12SharedImageEncode');

  if (enable.length) switches.push(['enable-features', enable.join(',')]);
  if (disable.length) switches.push(['disable-features', disable.join(',')]);
  return { switches, disableHardwareAcceleration, wayland, relaunchArg };
}

export type CaptureStrategy = 'system-picker' | 'portal' | 'custom-picker';

/**
 * Who shows the "what do you want to share" dialog?
 *   macOS 15+         the system picker (`useSystemPicker`). Electron never calls our handler there.
 *   Linux on Wayland  xdg-desktop-portal. One getSources call opens the one dialog; a second picker would be redundant.
 *   everything else   our own picker with thumbnails (Windows, X11, macOS 14 and older)
 */
export function captureStrategy(platform: Platform, opts: { wayland: boolean; osRelease: string }): CaptureStrategy {
  if (platform === 'darwin' && macosMajor(opts.osRelease) >= 15) return 'system-picker';
  if (platform === 'linux' && opts.wayland) return 'portal';
  return 'custom-picker';
}

/** Darwin kernel 23 is macOS 14, 24 is macOS 15; Apple then renumbered, so Darwin 25 is macOS 26. */
export function macosMajor(release: string): number {
  const kernel = Number.parseInt(release, 10);
  if (!Number.isFinite(kernel)) return 0;
  return kernel >= 25 ? kernel + 1 : kernel - 9;
}

/** System audio works through Electron's loopback device: WASAPI on Windows, Core Audio taps on macOS 14.2+, PulseAudio/PipeWire on Linux. */
export function loopbackAvailable(platform: Platform, osRelease: string): boolean {
  if (platform !== 'darwin') return true;
  const [major = 0, minor = 0] = osRelease.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 2);
}

export interface ChromeOptions {
  titleBarStyle?: 'hidden' | 'hiddenInset';
  titleBarOverlay?: { color: string; symbolColor: string; height: number };
  trafficLightPosition?: { x: number; y: number };
}
export function windowChrome(platform: Platform): ChromeOptions {
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } };
  if (platform === 'win32') return { titleBarStyle: 'hidden', titleBarOverlay: { color: '#0B0D12', symbolColor: '#A7ACB8', height: 38 } };
  return {}; // Linux keeps the desktop's own decorations
}

/** Can this install update itself? */
export function updateSupport(platform: Platform, opts: { packaged: boolean; env: Env; packageType: string }): { ok: boolean; reason: string } {
  if (!opts.packaged) return { ok: false, reason: 'Updates only work in the installed app.' };
  if (platform === 'linux' && !opts.env['APPIMAGE'] && !['rpm', 'deb', 'pacman'].includes(opts.packageType)) {
    return { ok: false, reason: 'This build was not started from its AppImage, so it cannot replace itself. Download the new version instead.' };
  }
  return { ok: true, reason: '' };
}

/** Finds a deep link among process arguments (Windows and Linux pass it there). */
export const deepLinkFrom = (argv: readonly string[]) => argv.find((a) => a.toLowerCase().startsWith(`${PROTOCOL}://`)) ?? '';
