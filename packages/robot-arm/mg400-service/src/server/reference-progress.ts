import type {
  CalibrationReferencePhase,
  ReferenceObservationDebug,
  SingleReferenceProgress,
  WebPoint,
} from '@midscene/robotics-shared/assisted-contracts';

/**
 * A search that never reported an end (crashed tab, killed process) must not
 * keep feeding a stale observation to the next run.
 */
const STALE_MS = 5 * 60_000;

/**
 * Progress of the single-screen reference search, keyed by screen.
 *
 * The batch flow keeps its guidance on the batch state it already polls. The
 * assisted flow is a long request whose model rounds are otherwise invisible,
 * so the request handler writes them here and the page polls this snapshot.
 */
export class ReferenceProgressStore {
  private readonly entries = new Map<string, SingleReferenceProgress>();

  begin(screenId: string, sessionId: string): SingleReferenceProgress {
    this.prune();
    const now = Date.now();
    const progress: SingleReferenceProgress = {
      screenId,
      sessionId,
      phase: 'preparing',
      updatedAt: now,
      visionRequest: { count: 0 },
    };
    this.entries.set(screenId, progress);
    return progress;
  }

  get(screenId: string): SingleReferenceProgress | undefined {
    return this.entries.get(screenId);
  }

  phase(progress: SingleReferenceProgress, phase: CalibrationReferencePhase) {
    progress.phase = phase;
    progress.updatedAt = Date.now();
  }

  /** Called before each model round so the page can time the open request. */
  requestStarted(progress: SingleReferenceProgress, count: number) {
    progress.visionRequest = { count, startedAt: Date.now() };
    progress.updatedAt = Date.now();
  }

  summarized(
    progress: SingleReferenceProgress,
    summary: { text: string; model: string; request?: number },
  ) {
    progress.modelSummary = {
      ...summary,
      at: new Date().toISOString(),
    };
    progress.updatedAt = Date.now();
  }

  /** Latest reading, so the preview can group the tip, axis and landing overlay. */
  observed(
    progress: SingleReferenceProgress,
    reading: {
      debug?: ReferenceObservationDebug;
      overheadTip?: WebPoint | null;
    },
  ) {
    if (reading.debug) progress.observation = reading.debug;
    progress.overheadTip = reading.overheadTip ?? null;
    progress.updatedAt = Date.now();
  }

  /** Only the search that began an entry may end it. */
  end(screenId: string, sessionId: string) {
    if (this.entries.get(screenId)?.sessionId === sessionId)
      this.entries.delete(screenId);
  }

  private prune() {
    const now = Date.now();
    for (const [screenId, progress] of this.entries)
      if (now - progress.updatedAt > STALE_MS) this.entries.delete(screenId);
  }
}
