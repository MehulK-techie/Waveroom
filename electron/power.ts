import type { Activity } from './bridge';

interface Blocker { start(type: 'prevent-display-sleep'): number; stop(id: number): unknown; isStarted(id: number): boolean }

/** Keeps the display awake only while a movie is playing or a recording is running. Holds at most one blocker. */
export class DisplayWake {
  private id: number | null = null;
  constructor(private readonly blocker: Blocker) {}

  update(a: Pick<Activity, 'inRoom' | 'watching' | 'recording'>) {
    const want = a.inRoom && (a.watching || a.recording);
    if (want && this.id === null) this.id = this.blocker.start('prevent-display-sleep');
    if (!want) this.release();
  }
  release() {
    if (this.id === null) return;
    if (this.blocker.isStarted(this.id)) this.blocker.stop(this.id);
    this.id = null;
  }
  get active() { return this.id !== null; }
}
