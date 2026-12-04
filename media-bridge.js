'use strict';

const { execFile, exec } = require('child_process');
const path = require('path');
const os = require('os');

const PLATFORM = os.platform();
const WIN_KEY_SCRIPT = path.join(__dirname, 'scripts', 'win-media-key.ps1');
const WIN_NOW_PLAYING_SCRIPT = path.join(__dirname, 'scripts', 'win-now-playing.ps1');

let pollingNowPlaying = false;

const APP_TARGETS = {
  spotify: {
    label: 'Spotify',
    winCmd: 'start "" "spotify:"',
    winFallback: 'start "" "https://open.spotify.com"',
    linuxCmd: 'spotify || xdg-open https://open.spotify.com',
    macCmd: 'open -a Spotify || open https://open.spotify.com'
  },
  ytmusic: {
    label: 'YouTube Music',
    winCmd: 'start "" "https://music.youtube.com"',
    linuxCmd: 'xdg-open https://music.youtube.com',
    macCmd: 'open https://music.youtube.com'
  },
  youtube: {
    label: 'YouTube',
    winCmd: 'start "" "https://www.youtube.com"',
    linuxCmd: 'xdg-open https://www.youtube.com',
    macCmd: 'open https://www.youtube.com'
  },
  applemusic: {
    label: 'Apple Music',
    winCmd: 'start "" "https://music.apple.com"',
    linuxCmd: 'xdg-open https://music.apple.com',
    macCmd: 'open -a Music'
  },
  vlc: {
    label: 'VLC Media Player',
    winCmd: 'start "" "vlc"',
    linuxCmd: 'vlc',
    macCmd: 'open -a VLC'
  },
  netflix: {
    label: 'Netflix',
    winCmd: 'start "" "https://www.netflix.com"',
    linuxCmd: 'xdg-open https://www.netflix.com',
    macCmd: 'open https://www.netflix.com'
  },
  prime: {
    label: 'Prime Video',
    winCmd: 'start "" "https://www.primevideo.com"',
    linuxCmd: 'xdg-open https://www.primevideo.com',
    macCmd: 'open https://www.primevideo.com'
  },
  hotstar: {
    label: 'JioHotstar',
    winCmd: 'start "" "https://www.hotstar.com"',
    linuxCmd: 'xdg-open https://www.hotstar.com',
    macCmd: 'open https://www.hotstar.com'
  }
};

function launchHostApp(appKey, customUrl = '') {
  return new Promise((resolve) => {
    if (customUrl && /^https?:\/\//i.test(customUrl)) {
      const safe = customUrl.replace(/"/g, '');
      const cmd = PLATFORM === 'win32'
        ? `start "" "${safe}"`
        : PLATFORM === 'darwin'
          ? `open "${safe}"`
          : `xdg-open "${safe}"`;
      exec(cmd, { windowsHide: true }, () => resolve({ ok: true, label: 'Link' }));
      return;
    }

    const target = APP_TARGETS[appKey];
    if (!target) return resolve({ ok: false, error: 'Unknown app' });

    if (PLATFORM === 'win32') {
      exec(target.winCmd, { windowsHide: true }, (err) => {
        if (err && target.winFallback) {
          exec(target.winFallback, { windowsHide: true }, () => resolve({ ok: true, label: target.label }));
        } else {
          resolve({ ok: true, label: target.label });
        }
      });
      return;
    }

    const cmd = PLATFORM === 'darwin' ? target.macCmd : target.linuxCmd;
    exec(cmd, () => resolve({ ok: true, label: target.label }));
  });
}

function triggerMediaAction(action) {
  return new Promise((resolve) => {
    const valid = ['play-pause', 'play', 'pause', 'next', 'previous'];
    if (!valid.includes(action)) return resolve({ ok: false, error: 'Invalid action' });

    if (PLATFORM === 'win32') {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_KEY_SCRIPT, '-Action', action],
        { timeout: 4500, windowsHide: true },
        (err, _stdout, stderr) => {
          if (err) return resolve({ ok: false, error: (stderr || err.message).trim() });
          resolve({ ok: true, platform: 'win32', action });
        }
      );
      return;
    }

    if (PLATFORM === 'linux') {
      execFile('playerctl', [action], { timeout: 2500 }, (err, _stdout, stderr) => {
        if (err) {
          const hint = err.code === 'ENOENT' ? 'Install playerctl (sudo dnf install -y playerctl)' : (stderr || err.message).trim();
          return resolve({ ok: false, error: hint });
        }
        resolve({ ok: true, platform: 'linux', action });
      });
      return;
    }

    if (PLATFORM === 'darwin') {
      const map = { 'play-pause': 'playpause', 'play': 'play', 'pause': 'pause', 'next': 'next track', 'previous': 'previous track' };
      exec(`osascript -e 'tell application "Spotify" to ${map[action]}'`, { timeout: 2500 }, (err) => {
        if (err) return resolve({ ok: false, error: err.message });
        resolve({ ok: true, platform: 'darwin', action });
      });
      return;
    }

    resolve({ ok: false, error: `Unsupported OS: ${PLATFORM}` });
  });
}

function getNowPlaying() {
  return new Promise((resolve) => {
    if (pollingNowPlaying) return resolve(null);

    if (PLATFORM === 'win32') {
      pollingNowPlaying = true;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_NOW_PLAYING_SCRIPT],
        { timeout: 3500, windowsHide: true },
        (err, stdout) => {
          pollingNowPlaying = false;
          if (err || !stdout) return resolve(null);
          const parts = stdout.trim().split('|||');
          if (parts.length < 2 || !parts[1]) return resolve(null);
          resolve({
            status: parts[0] || 'Playing',
            title: parts[1],
            artist: parts[2] || 'System Audio',
            player: parts[3] || ''
          });
        }
      );
      return;
    }

    if (PLATFORM === 'linux') {
      pollingNowPlaying = true;
      execFile(
        'playerctl',
        ['metadata', '--format', '{{status}}|||{{title}}|||{{artist}}|||{{playerName}}'],
        { timeout: 1500 },
        (err, stdout) => {
          pollingNowPlaying = false;
          if (err || !stdout) return resolve(null);
          const parts = stdout.trim().split('|||');
          if (parts.length < 3 || !parts[1]) return resolve(null);
          resolve({
            status: parts[0] || 'Playing',
            title: parts[1],
            artist: parts[2] || parts[3] || 'System Audio',
            player: parts[3] || ''
          });
        }
      );
      return;
    }

    resolve(null);
  });
}

module.exports = { triggerMediaAction, getNowPlaying, launchHostApp, PLATFORM };
