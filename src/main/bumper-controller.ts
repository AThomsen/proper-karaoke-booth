import { randomUUID } from 'node:crypto';

export type BumperTrack = { id: string; name: string; path: string };
export type BumperSnapshot = { status: 'stopped' | 'starting' | 'playing'; trackId: string | null; generation: string | null };
/** The adapter must resolve stop only after the audio element has stopped producing sound. */
export interface BumperOutput {
  start(track: BumperTrack, generation: string, position?: number): Promise<void>;
  stop(options?: { immediate?: boolean }): Promise<void>;
}

/** Owns bumper playback. The karaoke authority MUST await karaokeStarting before starting audio. */
export class BumperController {
  private tail: Promise<unknown> = Promise.resolve();
  private outputAvailable = false;
  private karaokeActive = false;
  private wanted = false;
  private disposed = false;
  private snapshot: BumperSnapshot = { status: 'stopped', trackId: null, generation: null };
  /** Where an interrupted bumper stopped, so a later interlude can resume it. */
  private resumePoint: { trackId: string; position: number } | null = null;
  constructor(private output: BumperOutput, private tracks: () => readonly BumperTrack[], private publish: (state: BumperSnapshot) => void = () => {}, private resumeEnabled: () => boolean = () => true) {}

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => {});
    return next;
  }
  private update(snapshot: BumperSnapshot): void { this.snapshot = snapshot; this.publish({ ...snapshot }); }
  getState(): BumperSnapshot { return { ...this.snapshot }; }
  isOutputAvailable(): boolean { return this.outputAvailable; }
  /** Record where an interrupted bumper stopped; stale generations are ignored. In-memory only. */
  rememberPosition(generation: string, position: number): void {
    if (this.snapshot.generation !== generation || !this.snapshot.trackId || !Number.isFinite(position) || position < 0) return;
    this.resumePoint = { trackId: this.snapshot.trackId, position };
  }
  /** The saved resume point for the next interlude, or null when resume is disabled or nothing was interrupted mid-track. */
  getResumePoint(): { trackId: string; position: number } | null {
    if (!this.resumeEnabled()) return null;
    return this.resumePoint ? { ...this.resumePoint } : null;
  }
  /** Discard the saved point, for example when the operator explicitly picks a different automatic track. */
  clearResumePoint(): void { this.resumePoint = null; }

  /** Explicit host action. Never begins after output loss or while karaoke is active. */
  start(trackId?: string, replacePlaying = false): Promise<boolean> {
    if (this.disposed || this.karaokeActive || !this.outputAvailable) return Promise.resolve(false);
    if (trackId && !this.tracks().some(track => track.id === trackId)) return Promise.resolve(false);
    this.wanted = true;
    return this.enqueue(async () => {
      if (this.snapshot.status !== 'stopped') {
        if (!replacePlaying || this.snapshot.trackId === trackId) return true;
        if (!this.wanted || !this.outputAvailable || this.karaokeActive || this.disposed) return false;
        await this.stopNow();
      }
      return this.playNext(null, trackId);
    });
  }
  stop(): Promise<void> { this.wanted = false; return this.enqueue(() => this.stopNow()); }

  /** Mark unavailable immediately; callers must await the returned stop before changing outputs. */
  setOutputAvailable(available: boolean): Promise<void> {
    this.outputAvailable = available;
    if (available) return Promise.resolve();
    this.wanted = false;
    // Output loss must silence at once, so skip any fade-out.
    return this.enqueue(() => this.stopNow(true));
  }
  /** Call before starting or resuming karaoke; no bumper may start until karaokeEnded. */
  karaokeStarting(): Promise<void> {
    this.karaokeActive = true;
    this.wanted = false;
    return this.enqueue(() => this.stopNow());
  }
  karaokeEnded(): void { this.karaokeActive = false; }
  /** Only the currently active generation may advance to another supplied track. */
  ended(generation: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.snapshot.status !== 'playing' || this.snapshot.generation !== generation) return;
      const previousId = this.snapshot.trackId;
      // A naturally finished track has nothing left to resume.
      if (this.resumePoint && this.resumePoint.trackId === previousId) this.resumePoint = null;
      this.update({ status: 'stopped', trackId: null, generation: null });
      if (this.wanted && this.outputAvailable && !this.karaokeActive && !this.disposed) await this.playNext(previousId);
    });
  }
  /** Removal and player transitions share the same queue to prevent starting a removed track. */
  removeTrack(id: string, remove: () => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.snapshot.trackId === id) { this.wanted = false; await this.stopNow(); }
      // The stop acknowledgement may just have recorded this track.
      const removed = remove();
      if (removed && this.resumePoint?.trackId === id) this.resumePoint = null;
      return removed;
    });
  }
  close(): Promise<void> { this.disposed = true; this.wanted = false; return this.enqueue(() => this.stopNow(true)); }

  private async stopNow(immediate = false): Promise<void> {
    if (this.snapshot.status !== 'stopped') {
      // Do not claim silence if the adapter failed to stop.
      await this.output.stop(immediate ? { immediate: true } : undefined);
      this.update({ status: 'stopped', trackId: null, generation: null });
    }
  }
  private async playNext(previousId: string | null, firstId?: string): Promise<boolean> {
    if (!this.wanted || !this.outputAvailable || this.karaokeActive || this.disposed) return false;
    const tracks = this.tracks();
    if (!tracks.length) { this.wanted = false; return false; }
    const previous = tracks.findIndex(track => track.id === previousId);
    const first = firstId ? tracks.findIndex(track => track.id === firstId) : -1;
    if (firstId && first < 0) { this.wanted = false; return false; }
    const track = tracks[first >= 0 ? first : previous < 0 ? 0 : (previous + 1) % tracks.length];
    const generation = randomUUID();
    // Resume the saved point only when the operator opted in and this selection actually reuses that track.
    const position = this.resumeEnabled() && this.resumePoint && this.resumePoint.trackId === track.id ? this.resumePoint.position : undefined;
    this.update({ status: 'starting', trackId: track.id, generation });
    try { await this.output.start(track, generation, position); }
    catch (error) {
      this.wanted = false;
      await this.output.stop();
      this.update({ status: 'stopped', trackId: null, generation: null });
      throw error;
    }
    if (!this.wanted || !this.outputAvailable || this.karaokeActive || this.disposed) { await this.stopNow(); return false; }
    this.update({ status: 'playing', trackId: track.id, generation });
    return true;
  }
}
