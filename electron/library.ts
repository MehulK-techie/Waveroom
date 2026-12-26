// Recordings and clips on disk, plus the JSON index the Vault reads.
//
// A recording is streamed to `<name>.part` while it runs, so memory use doesn't depend on its length. Finishing it
// rewrites the container with a real duration and seek index (no re-encoding) and moves it into place. If the app
// dies mid-recording, the next launch finds the .part file and finishes it.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { open, rename, rm, stat, mkdir, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { FinishInfo, LibraryItem, NewItem } from './bridge';
import { writeJson } from './settings';

export type Finalize = (part: string, target: string, mime: string) => Promise<{ durationMs: number }>;

interface Entry extends LibraryItem { state: 'writing' | 'ready' }
interface Open { stream: fs.WriteStream | null; handle: FileHandle | null; bytes: number; queue: Promise<void>; error: Error | null }

// eslint-disable-next-line no-control-regex -- control characters are exactly what a file name must not have
const safeName = (v: string) => v.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 100) || 'WaveRoom';
const extFor = (mime: string) => (/mp4/.test(mime) ? '.mp4' : '.webm');
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;

export class Library {
  private entries: Entry[] = [];
  private readonly open = new Map<string, Open>();

  constructor(private readonly indexFile: string, private readonly dir: () => string, private readonly finalize: Finalize) {
    try {
      const saved = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as Entry[];
      if (Array.isArray(saved)) this.entries = saved.filter((e) => e && typeof e.id === 'string' && typeof e.file === 'string');
    } catch { /* no library yet */ }
  }

  private save() { writeJson(this.indexFile, this.entries); }
  private find(id: string) { return this.entries.find((e) => e.id === id); }
  private get part() { return (e: Entry) => `${e.file}.part`; }

  /** Finishes recordings that a crash or power cut left behind. */
  async recover() {
    let recovered = 0;
    for (const e of this.entries.filter((x) => x.state === 'writing')) {
      const size = await stat(this.part(e)).then((s) => s.size, () => 0);
      if (size > 0) { if (await this.seal(e, { durationMs: 0, thumbnail: '' })) recovered += 1; }
      else { this.entries = this.entries.filter((x) => x !== e); await rm(this.part(e), { force: true }); }
    }
    this.save();
    return recovered;
  }

  list(): LibraryItem[] {
    // A file deleted in the file manager disappears from the Vault too.
    const gone = this.entries.filter((e) => e.state === 'ready' && !fs.existsSync(e.file));
    if (gone.length) { this.entries = this.entries.filter((e) => !gone.includes(e)); this.save(); }
    return this.entries.filter((e) => e.state === 'ready').sort((a, b) => b.createdAt - a.createdAt).map(({ state: _state, ...item }) => item);
  }

  fileFor(id: string) {
    const e = this.find(id);
    return e && e.state === 'ready' ? { file: e.file, mime: e.mime } : null;
  }

  private freePath(base: string, ext: string) {
    let file = `${base}${ext}`;
    for (let n = 2; fs.existsSync(file) || this.entries.some((e) => e.file === file); n++) file = `${base} (${n})${ext}`;
    return file;
  }

  async begin(item: NewItem): Promise<string> {
    const now = new Date();
    const folder = path.join(this.dir(), item.kind === 'clip' ? 'Clips' : 'Recordings');
    await mkdir(folder, { recursive: true });
    const title = safeName(item.title);
    const e: Entry = {
      id: randomUUID(), kind: item.kind, title, file: this.freePath(path.join(folder, `${title} ${stamp(now)}`), extFor(item.mime)),
      mime: item.mime.split(';')[0] ?? 'video/webm', size: 0, durationMs: 0, createdAt: now.getTime(), room: item.room, mode: item.mode, thumbnail: '', state: 'writing'
    };
    fs.writeFileSync(this.part(e), '');
    this.entries.push(e);
    this.save();
    this.open.set(e.id, { stream: null, handle: null, bytes: 0, queue: Promise.resolve(), error: null });
    return e.id;
  }

  private writing(id: string) {
    const e = this.find(id);
    const o = this.open.get(id);
    if (!e || !o) throw new Error('This recording is not open.');
    if (o.error) throw o.error;
    return { e, o };
  }

  /** Appends a chunk. Resolves once the chunk is with the OS, so a slow disk slows the sender instead of filling memory. */
  async append(id: string, chunk: Uint8Array): Promise<number> {
    const { e, o } = this.writing(id);
    if (!o.stream) {
      o.stream = fs.createWriteStream(this.part(e), { flags: 'a' });
      o.stream.on('error', (err) => { o.error = err; });
    }
    const stream = o.stream;
    o.queue = o.queue.then(() => new Promise<void>((resolve, reject) => { stream.write(chunk, (err) => (err ? reject(err) : resolve())); }));
    try { await o.queue; } catch (err) { o.error = err as Error; throw err; }
    o.bytes += chunk.byteLength;
    return o.bytes;
  }

  /** Random-access write, for files the page muxes itself (clips and trims go back to patch their header). */
  async writeAt(id: string, chunk: Uint8Array, position: number) {
    const { e, o } = this.writing(id);
    if (!Number.isSafeInteger(position) || position < 0) throw new Error('Bad position');
    o.queue = o.queue.then(async () => {
      o.handle ??= await open(this.part(e), 'r+');
      let done = 0;
      while (done < chunk.byteLength) done += (await o.handle.write(chunk, done, chunk.byteLength - done, position + done)).bytesWritten;
    });
    await o.queue;
    o.bytes = Math.max(o.bytes, position + chunk.byteLength);
  }

  private async close(id: string) {
    const o = this.open.get(id);
    if (!o) return;
    this.open.delete(id);
    await o.queue.catch(() => {});
    const { stream, handle } = o;
    if (stream) await new Promise<void>((resolve) => { if (stream.destroyed) resolve(); else { stream.once('error', () => resolve()); stream.end(() => resolve()); } });
    if (handle) await handle.close();
  }

  async finish(id: string, info: FinishInfo): Promise<LibraryItem | null> {
    const e = this.find(id);
    if (!e || e.state !== 'writing') return null;
    await this.close(id);
    return this.seal(e, info);
  }

  private async seal(e: Entry, info: FinishInfo): Promise<LibraryItem | null> {
    const part = this.part(e);
    const size = await stat(part).then((s) => s.size, () => 0);
    if (!size) {
      await rm(part, { force: true });
      this.entries = this.entries.filter((x) => x !== e);
      this.save();
      return null;
    }
    let durationMs = info.durationMs;
    const fixed = `${e.file}.fixed`;
    try {
      const done = await this.finalize(part, fixed, e.mime);
      await rename(fixed, e.file);
      await rm(part, { force: true });
      durationMs = done.durationMs || durationMs;
    } catch {
      // Keep exactly what was captured. It plays, only seeking may be limited.
      await rm(fixed, { force: true });
      await rename(part, e.file);
    }
    e.size = (await stat(e.file)).size;
    e.durationMs = Math.round(durationMs);
    e.thumbnail = info.thumbnail.startsWith('data:image/') ? info.thumbnail : '';
    e.state = 'ready';
    this.save();
    const { state: _state, ...item } = e;
    return item;
  }

  async discard(id: string) {
    const e = this.find(id);
    if (!e || e.state !== 'writing') return;
    await this.close(id);
    await rm(this.part(e), { force: true });
    this.entries = this.entries.filter((x) => x !== e);
    this.save();
  }

  get active() { return this.open.size > 0; }
  /** Last resort on quit: close and seal whatever is still open. */
  async finishAll() { for (const id of [...this.open.keys()]) await this.finish(id, { durationMs: 0, thumbnail: '' }); }

  async rename(id: string, title: string): Promise<LibraryItem | null> {
    const e = this.find(id);
    const next = safeName(title);
    if (!e || e.state !== 'ready') return null;
    const target = path.join(path.dirname(e.file), next + path.extname(e.file));
    if (target !== e.file) {
      const file = this.freePath(target.slice(0, -path.extname(e.file).length), path.extname(e.file));
      await rename(e.file, file);
      e.file = file;
    }
    e.title = next;
    this.save();
    const { state: _state, ...item } = e;
    return item;
  }

  forget(id: string) {
    this.entries = this.entries.filter((e) => e.id !== id);
    this.save();
  }
}
