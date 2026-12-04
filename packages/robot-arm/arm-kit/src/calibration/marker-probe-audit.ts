import type { CalibrationMarkerProbeShadowSummary } from '../assisted-contracts.js';
import type { ProbeObservation } from './camera-envelope.js';
import type { MarkerFrameUse } from './marker-probe-geometry.js';
import {
  type MarkerProbeInput,
  MarkerProbeShadow,
  type ProbeScreenMarkers,
} from './marker-probe.js';
import type { ProbeDerivation } from './probe-derivation.js';

const FINAL_TIP_READ_GRACE_MS = 12_000;

interface ProbeCheckpoint {
  stop: number;
  elapsedMs: number;
  modelRequests?: number;
  readyElapsedMs: number;
  readyModelRequests?: number;
  readyAfterProbe?: true;
}

interface MarkerFrameCheck {
  stop: number;
  use: MarkerFrameUse;
  requestedFor?: ReturnType<MarkerProbeShadow['independentReadPurpose']>;
  independentRead?: 'localized' | 'unavailable';
  tipSkipReason?: ReturnType<MarkerProbeShadow['observe']>;
  tip: ProbeObservation['tip'];
  overhead?: { capturedAt: number; ids: number[] };
  side?: { capturedAt: number; ids: number[] };
}

type MarkerProbeAuditResult = ReturnType<MarkerProbeShadow['report']> & {
  mode: 'shadow';
  stops: number;
  independentStops: number;
  pageRecheckStops: number;
  skippedTipStops: number;
  markerChecks: MarkerFrameCheck[];
  supplementalTipReads: number;
  finalTipReads: number;
  skippedBusy: number;
  markerReads: number;
  markerReadMs: number;
  candidateCheckpoint: ProbeCheckpoint | undefined;
  verifiedCheckpoint: ProbeCheckpoint | undefined;
  evidence: ReturnType<MarkerProbeShadow['evidence']>;
};

/** Ordered observational work. Motion, clearance and storage never await this queue. */
export class MarkerProbeAudit {
  private readonly shadow: MarkerProbeShadow;
  private pending = Promise.resolve();
  private queued = 0;
  private stops = 0;
  private independentStops = 0;
  private supplementalTipReads = 0;
  private finalTipReads = 0;
  private spreadReads = 0;
  private finishing = false;
  private deferredLastSample?: () => void;
  private readonly tipReadController = new AbortController();
  private readonly markerChecks: MarkerFrameCheck[] = [];
  private skippedBusy = 0;
  private markerReadMs = 0;
  private markerReads = 0;
  private candidateAt?: ProbeCheckpoint;
  private verifiedAt?: ProbeCheckpoint;
  private lastExaminedStop = 0;
  fullProbe?: ProbeDerivation;

  constructor(
    input: MarkerProbeInput,
    private readonly readModelRequests: () => number | undefined,
    private readonly startedAt: number,
    private readonly onSummary?: (
      summary: CalibrationMarkerProbeShadowSummary,
    ) => void,
  ) {
    this.shadow = new MarkerProbeShadow(input);
  }

  invalidate(reason: string) {
    this.shadow.invalidate(reason);
    this.tipReadController.abort();
  }

  sample(
    sample: ProbeObservation,
    independent: boolean,
    readMarkers?: () => Promise<ProbeScreenMarkers | undefined>,
    readTips?: (
      signal: AbortSignal,
    ) => Promise<
      Pick<Required<ProbeObservation>, 'overhead' | 'side'> | undefined
    >,
  ) {
    const stop = ++this.stops;
    this.deferredLastSample = undefined;
    if (independent) this.independentStops++;
    if (!this.shadow.needsObservation) return;
    const checkpoint = {
      stop,
      elapsedMs: Math.round(performance.now() - this.startedAt),
      modelRequests: this.readModelRequests(),
    };
    const enqueue = () => {
      this.queued++;
      this.pending = this.pending
        .then(async () => {
          if (!this.shadow.needsObservation) return;
          const started = performance.now();
          let markers: ProbeScreenMarkers | undefined;
          const check: MarkerFrameCheck = {
            stop,
            use: independent ? 'independent-tip' : 'page-recheck',
            tip: sample.tip,
          };
          try {
            if (readMarkers) {
              this.markerReads++;
              markers = await readMarkers();
            }
          } finally {
            this.markerReadMs += performance.now() - started;
            const view = (reading: ProbeScreenMarkers['overhead']) => ({
              capturedAt: reading.capturedAt,
              ids: reading.markers.map((m) => m.id),
            });
            if (markers) {
              check.overhead = view(markers.overhead);
              check.side = view(markers.side);
            }
            this.markerChecks.push(check);
          }
          if (!this.shadow.needsObservation) return;
          this.lastExaminedStop = stop;
          if (independent) {
            check.tipSkipReason = this.shadow.observe(sample, markers, stop);
            if (check.tipSkipReason) check.use = 'page-recheck';
          } else {
            const completeMarkers = this.shadow.recheck(markers, stop);
            const purpose = this.shadow.independentReadPurpose(sample.tip);
            if (
              purpose &&
              readTips &&
              !this.tipReadController.signal.aborted &&
              (!this.finishing ||
                (stop === this.stops && purpose !== 'spread')) &&
              this.supplementalTipReads < 5 &&
              (purpose !== 'spread' || this.spreadReads < 2) &&
              completeMarkers &&
              markers
            ) {
              check.requestedFor = purpose;
              this.supplementalTipReads++;
              if (this.finishing) this.finalTipReads++;
              if (purpose === 'spread') this.spreadReads++;
              const signal = this.tipReadController.signal;
              const reading = await readTips(signal).catch(() => undefined);
              const tips = signal.aborted ? undefined : reading;
              check.independentRead = tips ? 'localized' : 'unavailable';
              if (tips && this.shadow.needsObservation) {
                this.independentStops++;
                check.use = 'independent-tip';
                this.shadow.observe(
                  { tip: sample.tip, ...tips },
                  markers,
                  stop,
                );
              }
            }
          }
          const report = this.shadow.report();
          const ready = {
            ...checkpoint,
            readyElapsedMs: Math.round(performance.now() - this.startedAt),
            readyModelRequests: this.readModelRequests(),
            ...(this.finishing && { readyAfterProbe: true as const }),
          };
          if (report.candidateAt !== undefined && !this.candidateAt)
            this.candidateAt = ready;
          if (report.verifiedAt !== undefined && !this.verifiedAt)
            this.verifiedAt = ready;
          if (report.status === 'collecting' || report.status === 'candidate')
            this.onSummary?.({
              status: report.status,
              reason: report.reason,
              holdoutCount: report.holdoutCount,
            });
        })
        .catch(() => {
          this.invalidate('marker-read-failed');
        })
        .finally(() => {
          this.queued--;
        });
    };
    // Bound frame retention while keeping the latest stop for successful finish.
    if (this.queued >= 2) {
      this.skippedBusy++;
      this.deferredLastSample = enqueue;
    } else {
      enqueue();
    }
  }

  async finish(exitReason?: string): Promise<MarkerProbeAuditResult> {
    this.finishing = true;
    if (exitReason) this.invalidate(exitReason);
    if (this.shadow.needsObservation && this.deferredLastSample) {
      this.skippedBusy--;
      this.deferredLastSample();
    }
    this.deferredLastSample = undefined;
    const timer = this.shadow.needsObservation
      ? setTimeout(
          () => this.tipReadController.abort(),
          FINAL_TIP_READ_GRACE_MS,
        )
      : undefined;
    try {
      await this.pending;
    } finally {
      clearTimeout(timer);
      this.tipReadController.abort();
    }
    if (this.lastExaminedStop < this.stops)
      this.invalidate('last-marker-frame-unchecked');
    const prefix = this.shadow.report();
    if (prefix.status === 'collecting' || prefix.status === 'candidate') {
      this.invalidate(prefix.reason);
    }
    const report = this.shadow.report(this.fullProbe);
    this.onSummary?.({
      status: report.status,
      reason: report.reason,
      holdoutCount: report.holdoutCount,
    });
    return {
      mode: 'shadow',
      ...report,
      stops: this.stops,
      independentStops: this.independentStops,
      pageRecheckStops: this.stops - this.independentStops,
      skippedTipStops: this.markerChecks.filter(
        (check) => check.tipSkipReason === 'incomplete-markers',
      ).length,
      markerChecks: this.markerChecks,
      supplementalTipReads: this.supplementalTipReads,
      finalTipReads: this.finalTipReads,
      skippedBusy: this.skippedBusy,
      markerReads: this.markerReads,
      markerReadMs: Math.round(this.markerReadMs),
      candidateCheckpoint: this.candidateAt,
      verifiedCheckpoint: this.verifiedAt,
      evidence: this.shadow.evidence(),
    };
  }
}
