// Where recordings and clips are kept. The desktop app streams them to real files through the main process.
// A browser keeps them in IndexedDB on this device.
import { desktop } from '/app.js';

const changed = new EventTarget();
export const onLibraryChange = (fn) => changed.addEventListener('change', fn);
const notify = () => changed.dispatchEvent(new Event('change'));

const fromDesktop = (item) => ({ ...item, url: `wavemedia://item/${item.id}` });

// -------------------- Browser storage --------------------
let dbReady = null;
function db() {
  dbReady ||= new Promise((resolve, reject) => {
    const open = indexedDB.open('waveroom', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('media', { keyPath: 'id' }); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return dbReady;
}
async function store(mode, run) {
  const tx = (await db()).transaction('media', mode);
  const request = run(tx.objectStore('media'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const urls = new Map(); // id -> object URL, made once per item
const fromBrowser = (row) => {
  if (!urls.has(row.id)) urls.set(row.id, URL.createObjectURL(row.blob));
  return { ...row, url: urls.get(row.id) };
};

// -------------------- Library --------------------
export async function listMedia() {
  if (desktop) return (await desktop.invoke('library:list')).map(fromDesktop).sort((a, b) => b.createdAt - a.createdAt);
  try { return (await store('readonly', (s) => s.getAll())).map(fromBrowser).sort((a, b) => b.createdAt - a.createdAt); } catch { return []; }
}

export async function renameMedia(item, title) {
  const next = title.trim().slice(0, 120);
  if (!next) return;
  if (desktop) await desktop.invoke('library:rename', item.id, next);
  else await store('readwrite', (s) => { const r = s.get(item.id); r.onsuccess = () => { if (r.result) s.put({ ...r.result, title: next }); }; return r; });
  notify();
}

export async function removeMedia(item) {
  if (desktop) await desktop.invoke('library:remove', item.id);
  else {
    await store('readwrite', (s) => s.delete(item.id));
    URL.revokeObjectURL(urls.get(item.id));
    urls.delete(item.id);
  }
  notify();
}

/** The item as a Blob. Only for files that are small enough to share or to draw a waveform from. */
export const mediaBlob = (item) => (item.blob ? Promise.resolve(item.blob) : fetch(item.url).then((r) => r.blob()));

/**
 * Opens a new file. Chunks go straight to disk in the desktop app, so an hour-long recording never sits in memory.
 * info: { kind, title, mime, room, mode }
 */
export async function openWriter(info) {
  if (desktop) {
    const id = await desktop.invoke('media:begin', info);
    let queue = Promise.resolve();
    let failed = null;
    const push = (fn) => { queue = queue.then(fn).catch((err) => { failed ||= err; }); return queue; };
    return {
      onDisk: true,
      append: (blob) => push(async () => { await desktop.invoke('media:append', id, new Uint8Array(await blob.arrayBuffer())); }),
      writeAt: async (data, position) => { await desktop.invoke('media:writeAt', id, data, position); },
      get error() { return failed; },
      async finish(done) {
        await queue;
        const item = await desktop.invoke('media:finish', id, done);
        notify();
        return item && fromDesktop(item);
      },
      discard: () => desktop.invoke('media:discard', id)
    };
  }
  const parts = [];
  return {
    onDisk: false,
    append: async (blob) => { parts.push(blob); },
    error: null,
    async finish(done) {
      const blob = new Blob(parts, { type: info.mime });
      if (!blob.size) return null;
      const row = { id: crypto.randomUUID?.() || Math.random().toString(36).slice(2), ...info, mime: info.mime.split(';')[0], size: blob.size, createdAt: Date.now(), ...done, blob };
      try { await store('readwrite', (s) => s.put(row)); } catch {} // storage full or private window: still usable until the page closes
      notify();
      return fromBrowser(row);
    },
    discard: async () => { parts.length = 0; }
  };
}

/** Copies part of an item into a new clip. Runs on this computer only. */
export async function trimMedia(item, startSec, endSec, onProgress) {
  const M = await import('/vendor/media.js');
  const mp4 = /mp4/.test(item.mime);
  const writer = await openWriter({ kind: 'clip', title: `${item.title} trimmed`, mime: mp4 ? 'video/mp4' : 'video/webm', room: item.room || '', mode: item.mode || '' });
  const target = writer.onDisk
    ? new M.StreamTarget(new WritableStream({ write: (chunk) => writer.writeAt(chunk.data, chunk.position) }), { chunked: true })
    : new M.BufferTarget();
  const input = new M.Input({ source: item.blob ? new M.BlobSource(item.blob) : new M.UrlSource(item.url), formats: M.ALL_FORMATS });
  try {
    const output = new M.Output({ format: mp4 ? new M.Mp4OutputFormat({ fastStart: false }) : new M.WebMOutputFormat(), target });
    const job = await M.Conversion.init({ input, output, trim: { start: startSec, end: endSec } });
    if (!job.isValid) throw new Error('This file can’t be trimmed here.');
    if (onProgress) job.onProgress = onProgress;
    await job.execute();
    if (target.buffer) await writer.append(new Blob([target.buffer]));
    return await writer.finish({ durationMs: Math.round((endSec - startSec) * 1000), thumbnail: item.thumbnail || '' });
  } catch (err) {
    await writer.discard();
    throw err;
  } finally {
    input.dispose?.();
  }
}
