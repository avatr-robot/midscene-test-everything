import { pointDistance } from '../camera/vision-geometry.js';
import type { ScreenPoint, Vector3 } from '../contracts.js';
import {
  type ProbeObservation,
  insideEnvelope,
  triangleArea,
} from './camera-envelope.js';
import {
  type MarkerObservation,
  type MarkerPageFit,
  type MarkerPlane,
  type MarkerPlaneReference,
  MarkerProbeFailure,
  type MarkerProbeInput,
  type ProbeScreenMarkers,
  cameraRoles,
  centroid,
  compareMarkerPlanes,
  confirmMarkerPage,
  finitePoint,
  fitMarkerPage,
  markerPlane,
  tipErrors,
} from './marker-probe-geometry.js';
import {
  MAX_SCREEN_PROJECTION_SPREAD_MM,
  probePlaneMatchesHeight,
} from './probe-derivation.js';

export type {
  MarkerProbeInput,
  ProbeMarker,
  ProbeMarkerView,
  ProbeScreenMarkers,
} from './marker-probe-geometry.js';

/** Shadow experiment thresholds, not a certified physical error budget. Image units are explicit. */
const MIN_ANCHOR_SPAN_MM = 25;
const MIN_ANCHOR_AREA_MM2 = 300;
const MIN_SPREAD_AREA_GAIN_MM2 = MIN_ANCHOR_AREA_MM2 / 3;
const MIN_POINT_SEPARATION_MM = 4;
const INITIAL_MARKER_STOP_LIMIT = 4;
const MAX_HOLDOUT_ERROR_MM = 3;
const MAX_HOLDOUT_IMAGE_ERROR_1000 = 12;
// Sensitivity to plausible measurement perturbations, not an absolute safety margin.
const MAX_SHADOW_LINE_SPREAD_MM = 15;

interface Reading {
  sample: MarkerObservation;
  frame: ProbeScreenMarkers;
  atObservation: number;
}
type Status = 'collecting' | 'candidate' | 'verified' | 'rejected';
type PagePair = Record<'overhead' | 'side', MarkerPageFit>;
type Holdout = { reading: Reading; errors: ReturnType<typeof tipErrors> };

function anchorCoverage(prior: readonly Reading[], tip: ScreenPoint) {
  let maxArea = 0;
  let pair: { readings: [Reading, Reading]; area: number } | undefined;
  for (let i = 0; i < prior.length; i++) {
    for (let j = i + 1; j < prior.length; j++) {
      const a = prior[i].sample.tip;
      const b = prior[j].sample.tip;
      const c = tip;
      const area = triangleArea(a, b, c);
      maxArea = Math.max(maxArea, area);
      if (area < MIN_ANCHOR_AREA_MM2 || area <= (pair?.area ?? 0)) continue;
      if (
        Math.max(
          pointDistance(a, b),
          pointDistance(b, c),
          pointDistance(c, a),
        ) < MIN_ANCHOR_SPAN_MM
      )
        continue;
      pair = { readings: [prior[i], prior[j]], area };
    }
  }
  return { pair, maxArea };
}

function spreadHoldouts(
  centre: ScreenPoint,
  first: ScreenPoint,
  next: ScreenPoint,
) {
  const lengthA = pointDistance(centre, first);
  const lengthB = pointDistance(centre, next);
  return (
    Math.min(lengthA, lengthB) >= MIN_POINT_SEPARATION_MM &&
    ((first.x - centre.x) * (next.x - centre.x) +
      (first.y - centre.y) * (next.y - centre.y)) /
      (lengthA * lengthB) <=
      Math.cos(Math.PI / 6)
  );
}

/** Ordered, per-probe observation state. It never supplies a motion or storage result. */
export class MarkerProbeShadow {
  private status: Status = 'collecting';
  private reason = 'waiting-for-markers';
  private observed = 0;
  private initialStop = 0;
  private initialMarkerSkips = 0;
  private frameContext?: string;
  private initial?: ProbeScreenMarkers;
  private pages?: PagePair;
  private seen: Reading[] = [];
  private sampledSpan = 0;
  private sampledArea = 0;
  private anchors: Reading[] = [];
  private holdouts: Holdout[] = [];
  private candidate?: MarkerPlane;
  private candidateAt?: number;
  private verifiedAt?: number;
  private lastTipFrames?: { overhead: number; side: number };
  private sensitivity = {
    maxCornerMm: 0,
    maxLineMm: 0,
    maxOverrunMm: 0,
    maxDirectionDegrees: 0,
  };
  private checkedVariants = 0;
  constructor(private readonly input: MarkerProbeInput) {}

  get needsObservation() {
    return this.status !== 'rejected';
  }

  private eligibleHoldout(tip: ScreenPoint) {
    const centre = centroid(this.anchors.map((a) => a.sample.tip));
    return (
      pointDistance(centre, tip) >= MIN_POINT_SEPARATION_MM &&
      (!this.holdouts[0] ||
        spreadHoldouts(centre, this.holdouts[0].reading.sample.tip, tip))
    );
  }

  /** Choose from actual stops using controller geometry before reading either tip. */
  independentReadPurpose(tip: Vector3) {
    if (
      !this.pages ||
      (this.status !== 'collecting' && this.status !== 'candidate') ||
      !finitePoint(tip) ||
      !Number.isFinite(tip.z) ||
      (this.seen[0] &&
        !probePlaneMatchesHeight(this.seen[0].sample.tip.z, tip.z))
    )
      return;
    const nearest = Math.min(
      ...this.seen.map((p) => pointDistance(p.sample.tip, tip)),
    );
    if (nearest < MIN_POINT_SEPARATION_MM) return;
    if (this.candidate)
      return this.eligibleHoldout(tip) ? 'holdout' : undefined;
    const { pair, maxArea } = anchorCoverage(this.seen, tip);
    if (pair) return 'triangle';
    if (
      nearest >= MIN_ANCHOR_SPAN_MM / 2 &&
      (this.sampledSpan < MIN_ANCHOR_SPAN_MM / 2 ||
        maxArea - this.sampledArea >= MIN_SPREAD_AREA_GAIN_MM2)
    )
      return 'spread';
  }
  invalidate(reason: string) {
    if (this.status === 'rejected') return;
    this.status = 'rejected';
    this.reason = reason;
  }

  private checkFrame(frame: ProbeScreenMarkers | undefined) {
    if (!frame) throw new MarkerProbeFailure('markers-unavailable');
    if (
      !frame.contextKey ||
      !cameraRoles.every(
        (role) =>
          Number.isSafeInteger(frame[role].width) &&
          frame[role].width > 1 &&
          Number.isSafeInteger(frame[role].height) &&
          frame[role].height > 1 &&
          Number.isFinite(frame[role].capturedAt),
      ) ||
      ![
        this.input.correction,
        ...(this.input.additionalCorrections ?? []),
      ].every(
        (c) =>
          c.sourceWidth === frame.overhead.width &&
          c.sourceHeight === frame.overhead.height,
      )
    )
      throw new MarkerProbeFailure('context-changed');
    const context = JSON.stringify([
      frame.contextKey,
      ...cameraRoles.map((role) => [frame[role].width, frame[role].height]),
    ]);
    if (this.frameContext !== undefined && context !== this.frameContext)
      throw new MarkerProbeFailure('context-changed');
    this.frameContext = context;
    if (!this.initial) {
      this.pages = {
        overhead: fitMarkerPage(frame.overhead),
        side: fitMarkerPage(frame.side),
      };
      this.initial = frame;
      this.reason = 'anchor-coverage';
      return { frame, complete: true };
    }
    // Check both views even when the first has only partial coverage.
    const coverage = cameraRoles.map((role) =>
      confirmMarkerPage(frame[role], this.pages![role]),
    );
    return { frame, complete: coverage.every(Boolean) };
  }

  private inspectFrame(frame: ProbeScreenMarkers | undefined, stop?: number) {
    if (!this.needsObservation) return;
    if (!this.initial) {
      this.initialStop = stop ?? this.initialStop + 1;
      if (this.initialStop > INITIAL_MARKER_STOP_LIMIT) {
        this.invalidate(this.reason);
        return;
      }
    }
    try {
      return this.checkFrame(frame);
    } catch (error) {
      const reason =
        error instanceof MarkerProbeFailure ? error.message : 'marker-fit';
      if (
        !this.initial &&
        this.initialStop < INITIAL_MARKER_STOP_LIMIT &&
        error instanceof MarkerProbeFailure &&
        ['marker-coverage', 'markers-unavailable', 'marker-fit'].includes(
          reason,
        )
      ) {
        this.reason = reason;
        this.initialMarkerSkips++;
      } else {
        this.invalidate(reason);
      }
    }
  }

  /** Compared tip readings can check static marker identity, but never train or validate XY. */
  recheck(frame: ProbeScreenMarkers | undefined, stop?: number) {
    return this.inspectFrame(frame, stop)?.complete;
  }

  observe(
    reading: ProbeObservation,
    markers: ProbeScreenMarkers | undefined,
    stop?: number,
  ): 'waiting-for-markers' | 'incomplete-markers' | undefined {
    const checked = this.inspectFrame(markers, stop);
    if (!checked)
      return this.needsObservation ? 'waiting-for-markers' : undefined;
    const { frame, complete } = checked;
    if (!complete) return 'incomplete-markers';
    try {
      this.observed++;
      if (this.status === 'verified') return;
      const { tip, overhead, side } = reading;
      if (
        !finitePoint(tip) ||
        !Number.isFinite(tip.z) ||
        !finitePoint(overhead) ||
        !finitePoint(side) ||
        ![overhead, side].every(
          (p) => p.x >= 0 && p.x <= 1000 && p.y >= 0 && p.y <= 1000,
        )
      )
        throw new MarkerProbeFailure('invalid-observation');
      if (
        this.seen[0] &&
        !probePlaneMatchesHeight(this.seen[0].sample.tip.z, tip.z)
      )
        throw new MarkerProbeFailure('height-changed');
      if (
        this.lastTipFrames &&
        cameraRoles.some((r) => frame[r].capturedAt <= this.lastTipFrames![r])
      )
        return;
      this.lastTipFrames = {
        overhead: frame.overhead.capturedAt,
        side: frame.side.capturedAt,
      };
      if (
        this.seen.some(
          (p) => pointDistance(p.sample.tip, tip) < MIN_POINT_SEPARATION_MM,
        )
      )
        return;
      const next: Reading = {
        sample: { tip, overhead, side },
        frame,
        atObservation: this.observed,
      };
      if (!this.candidate) {
        const { pair, maxArea } = anchorCoverage(this.seen, tip);
        this.sampledArea = Math.max(this.sampledArea, maxArea);
        this.sampledSpan = Math.max(
          this.sampledSpan,
          ...this.seen.map((reading) => pointDistance(reading.sample.tip, tip)),
        );
        this.seen.push(next);
        if (!pair) return;
        this.anchors = [...pair.readings, next];
        this.candidate = this.fit(this.anchors.map((a) => a.sample));
        this.candidateAt = this.observed;
        this.status = 'candidate';
        this.reason = 'awaiting-holdouts';
        return;
      }
      if (!this.eligibleHoldout(tip)) return;
      this.seen.push(next);
      const errors = tipErrors(this.candidate, next.sample);
      this.holdouts.push({ reading: next, errors });
      if (
        !cameraRoles.every(
          (role) =>
            errors[role].benchMm <= MAX_HOLDOUT_ERROR_MM &&
            errors[role].image1000 <= MAX_HOLDOUT_IMAGE_ERROR_1000,
        )
      )
        throw new MarkerProbeFailure('holdout-error');
      if (this.holdouts.length < 2) return;
      this.checkSensitivity();
      if (!insideEnvelope(tip, this.candidate.boundaries))
        throw new MarkerProbeFailure('outside-candidate-envelope');
      this.status = 'verified';
      this.reason = 'local-validation-passed';
      this.verifiedAt = this.observed;
    } catch (error) {
      this.invalidate(
        error instanceof MarkerProbeFailure
          ? error.message
          : 'singular-geometry',
      );
    }
  }

  private fit(
    samples: MarkerObservation[],
    pages = {
      overhead: this.pages!.overhead.matrix,
      side: this.pages!.side.matrix,
    },
  ) {
    return markerPlane(samples, pages, this.initial!, this.input);
  }

  private evaluationPoints() {
    return [
      ...(this.input.workAreaCorners ?? []),
      ...this.anchors.map((a) => a.sample.tip),
      ...this.holdouts.map((h) => h.reading.sample.tip),
    ];
  }
  private checkSensitivity() {
    const samples = this.anchors.map((a) => a.sample);
    const pages = this.pages!;
    const nominal = this.candidate!;
    const points = this.evaluationPoints();
    const check = (alternative: MarkerPlane) => {
      const delta = compareMarkerPlanes(nominal, alternative, points)!;
      this.checkedVariants++;
      this.sensitivity.maxCornerMm = Math.max(
        this.sensitivity.maxCornerMm,
        delta.maxCornerMm,
      );
      for (const line of delta.lines) {
        this.sensitivity.maxLineMm = Math.max(
          this.sensitivity.maxLineMm,
          line.maxAbsoluteMm,
        );
        this.sensitivity.maxOverrunMm = Math.max(
          this.sensitivity.maxOverrunMm,
          line.maxOverrunMm,
        );
        this.sensitivity.maxDirectionDegrees = Math.max(
          this.sensitivity.maxDirectionDegrees,
          line.directionDegrees,
        );
      }
    };
    for (const role of cameraRoles) {
      for (const replacement of pages[role].leaveOneMarkerOut) {
        check(
          this.fit(samples, {
            overhead: pages.overhead.matrix,
            side: pages.side.matrix,
            [role]: replacement,
          }),
        );
      }
    }
    // Probe independent perturbations of each anchor along both axes. Use the larger
    // held-out tip residual as an empirical localization error, with a raw pixel floor.
    for (const [index, sample] of samples.entries()) {
      for (const axis of ['x', 'y'] as const) {
        for (const sign of [-1, 1]) {
          for (const role of cameraRoles) {
            const dimension =
              axis === 'x'
                ? this.initial![role].width
                : this.initial![role].height;
            const delta = Math.max(
              1000 / dimension,
              ...this.holdouts.map((h) => h.errors[role].image1000),
            );
            const adjusted = samples.slice();
            adjusted[index] = {
              ...sample,
              [role]: {
                ...sample[role],
                [axis]: sample[role][axis] + sign * delta,
              },
            };
            check(this.fit(adjusted));
          }
          // Sweep the controller's 0.5 mm probe position tolerance independently of image errors.
          const adjusted = samples.slice();
          adjusted[index] = {
            ...sample,
            tip: { ...sample.tip, [axis]: sample.tip[axis] + sign * 0.5 },
          };
          check(this.fit(adjusted));
        }
      }
    }
    if (this.sensitivity.maxDirectionDegrees > 30)
      throw new MarkerProbeFailure('unstable-direction');
    if (this.sensitivity.maxCornerMm > MAX_SCREEN_PROJECTION_SPREAD_MM)
      throw new MarkerProbeFailure('unstable-screen-projection');
    if (this.sensitivity.maxLineMm > MAX_SHADOW_LINE_SPREAD_MM)
      throw new MarkerProbeFailure('unstable-boundary');
  }

  report(reference?: MarkerPlaneReference) {
    return {
      status: this.status,
      reason: this.reason,
      observations: this.observed,
      initialMarkerStop: this.initial ? this.initialStop : undefined,
      initialMarkerSkips: this.initialMarkerSkips,
      anchorCount: this.anchors.length,
      holdoutCount: this.holdouts.length,
      candidateAt: this.candidateAt,
      verifiedAt: this.verifiedAt,
      markerErrors:
        this.pages &&
        Object.fromEntries(
          cameraRoles.map((role) => [
            role,
            {
              imagePx: this.pages![role].checkImagePx,
              cssPx: this.pages![role].checkCssPx,
            },
          ]),
        ),
      holdoutErrors: this.holdouts.map((h) => h.errors),
      sensitivity: this.checkedVariants
        ? { ...this.sensitivity, variants: this.checkedVariants }
        : undefined,
      referenceDifference:
        reference && this.candidate
          ? compareMarkerPlanes(
              this.candidate,
              reference,
              this.evaluationPoints(),
            )
          : undefined,
    };
  }
  /** Emit once after a run; includes the actual frame-specific corners needed for replay. */
  evidence() {
    return {
      version: 1,
      corrections: [
        this.input.correction,
        ...(this.input.additionalCorrections ?? []),
      ],
      cameraIds: this.input.cameraIds,
      workAreaCorners: this.input.workAreaCorners,
      initial: this.initial,
      anchors: this.anchors,
      holdouts: this.holdouts,
      candidate: this.candidate,
    };
  }
}
