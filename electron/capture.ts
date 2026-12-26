import { desktopCapturer, type Session, type WebFrameMain } from 'electron';
import type { CaptureSource, PickAnswer, PickRequest, Platform } from './bridge';
import { captureStrategy, loopbackAvailable } from './platform';

type GetSources = typeof desktopCapturer.getSources;
type Streams = Parameters<NonNullable<Parameters<Session['setDisplayMediaRequestHandler']>[0]>>[1] extends (s: infer S) => void ? NonNullable<S> : never;

export interface CaptureDeps {
  platform: Platform;
  osRelease: string;
  wayland: boolean;
  getSources: GetSources;
  /** Shows the in-app picker and resolves with the choice. */
  pick(sources: CaptureSource[], audioAvailable: boolean): Promise<PickAnswer>;
  onError(message: string): void;
  /** True once, right after the page asked to record its own window (for clips of a YouTube movie). */
  takeSelfRequest(): boolean;
}

export interface CaptureRequest { frame: WebFrameMain | null; audioRequested: boolean; videoRequested: boolean }

/** Decides what a getDisplayMedia() call gets. Null means "cancelled", which the page sees as NotAllowedError. */
export async function resolveCapture(req: CaptureRequest, deps: CaptureDeps): Promise<Streams | null> {
  if (deps.takeSelfRequest()) {
    return req.frame ? { video: req.frame, audio: req.frame, enableLocalEcho: true } : null;
  }
  const strategy = captureStrategy(deps.platform, deps);
  const audioOk = req.audioRequested && loopbackAvailable(deps.platform, deps.osRelease);

  if (strategy === 'portal') {
    // This one call opens the desktop's own dialog and returns only what was picked there. Asking for a single type
    // matters: two types would mean two portal sessions, and so two dialogs.
    const sources = await deps.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
    const source = sources[0];
    if (!source) return null; // cancelled in the dialog
    return audioOk ? { video: source, audio: 'loopback' } : { video: source };
  }

  const sources = await deps.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
  if (!sources.length) {
    deps.onError(deps.platform === 'darwin'
      ? 'macOS is blocking screen capture. Allow WaveRoom under Privacy & Security, Screen Recording, then try again.'
      : 'No screen or window is available to share.');
    return null;
  }
  const answer = await deps.pick(
    sources.map((s) => ({ id: s.id, name: s.name, kind: s.id.startsWith('screen:') ? 'screen' : 'window', thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() })),
    audioOk
  );
  const source = sources.find((s) => s.id === answer.sourceId);
  if (!source) return null;
  return audioOk && answer.audio ? { video: source, audio: 'loopback' } : { video: source };
}

export function installCapture(session: Session, isTrusted: (origin: string) => boolean, deps: CaptureDeps) {
  session.setDisplayMediaRequestHandler((request, callback) => {
    const done = (streams: Streams | null) => {
      try { callback(streams as Streams); } catch { /* the frame went away while the picker was open */ }
    };
    if (!isTrusted(request.securityOrigin)) { done(null); return; }
    resolveCapture(request, deps).then(done, (err: Error) => {
      deps.onError(`Screen sharing could not start: ${err.message}`);
      done(null);
    });
  }, { useSystemPicker: captureStrategy(deps.platform, deps) === 'system-picker' });
}

/** Matches picker answers from the page to the capture request that is waiting for them. */
export class PickerQueue {
  private next = 1;
  private readonly waiting = new Map<number, (a: PickAnswer) => void>();
  constructor(private readonly show: (r: PickRequest) => boolean) {}

  ask(sources: CaptureSource[], audioAvailable: boolean): Promise<PickAnswer> {
    this.cancelAll(); // one dialog at a time
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      if (!this.show({ id, sources, audioAvailable })) this.answer(id, { sourceId: null, audio: false });
    });
  }
  answer(id: number, answer: PickAnswer) {
    this.waiting.get(id)?.(answer);
    this.waiting.delete(id);
  }
  cancelAll() { for (const id of [...this.waiting.keys()]) this.answer(id, { sourceId: null, audio: false }); }
}
