import { autoUpdater, type UpdateInfo } from 'electron-updater';
import type { Logger } from 'electron-log';
import type { UpdateState } from './bridge';

/** GitHub sends release notes as HTML. Reduce them to plain text; the page never renders them as markup. */
export function plainNotes(notes: UpdateInfo['releaseNotes']): string {
  const html = Array.isArray(notes) ? notes.map((n) => `${n.version}\n${n.note ?? ''}`).join('\n\n') : (notes ?? '');
  return html
    .replace(/<li[^>]*>/gi, '• ').replace(/<\/(p|li|h\d|ul|ol|div)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
}

/** Checks quietly, downloads only when asked, and never restarts during a call or a recording. */
export class Updater {
  state: UpdateState;

  constructor(private readonly version: string, support: { ok: boolean; reason: string }, private readonly busy: () => string, private readonly changed: (s: UpdateState) => void, log: Logger) {
    this.state = support.ok ? { status: 'idle', version } : { status: 'unsupported', version, reason: support.reason };
    if (!support.ok) return;
    const au = autoUpdater; // the package builds its platform updater on first access, which throws outside an installed app
    au.logger = log;
    au.autoDownload = false;
    au.autoInstallOnAppQuit = true; // a downloaded update is applied when the user quits by themselves
    au.on('update-available', (i) => this.set({ status: 'available', version, next: i.version, notes: plainNotes(i.releaseNotes) }));
    au.on('update-not-available', () => this.set({ status: 'current', version }));
    au.on('download-progress', (p) => {
      if (this.state.status === 'available' || this.state.status === 'downloading') this.set({ status: 'downloading', version, next: this.state.next, notes: this.state.notes, percent: Math.round(p.percent) });
    });
    au.on('update-downloaded', (i) => this.set({ status: 'ready', version, next: i.version, notes: plainNotes(i.releaseNotes) }));
    au.on('error', (err) => this.set({ status: 'error', version, reason: friendly(err) }));
  }

  private set(s: UpdateState) { this.state = s; this.changed(s); return s; }

  async check(): Promise<UpdateState> {
    if (['unsupported', 'checking', 'downloading', 'ready'].includes(this.state.status)) return this.state;
    this.set({ status: 'checking', version: this.version });
    await autoUpdater.checkForUpdates().catch(() => { /* reported through the error event */ });
    return this.state;
  }
  async download(): Promise<UpdateState> {
    const s = this.state;
    if (s.status !== 'available') return s;
    this.set({ status: 'downloading', version: s.version, next: s.next, notes: s.notes, percent: 0 });
    await autoUpdater.downloadUpdate().catch(() => {});
    return this.state;
  }
  install(beforeQuit: () => void, confirmed = false): { ok: boolean; reason: string } {
    if (this.state.status !== 'ready') return { ok: false, reason: 'No update has been downloaded yet.' };
    const reason = this.busy();
    if (reason && !confirmed) return { ok: false, reason };
    beforeQuit();
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true, reason: '' };
  }
}

function friendly(err: Error) {
  const m = err.message || String(err);
  if (/latest.*\.yml|\b404\b|No published versions/i.test(m)) return 'No desktop release has been published yet.';
  if (/ENOTFOUND|ECONN|ETIMEDOUT|net::ERR|EAI_AGAIN/i.test(m)) return 'Could not reach GitHub. Check your connection and try again.';
  if (/code signature|not signed/i.test(m)) return 'The update is not signed, so this system refused to install it. Download it from the release page.';
  return m.split('\n')[0]!.slice(0, 200);
}
