import type { ReferenceLandingView, WebPoint } from '../assisted-contracts.js';
import type { CartesianPose } from '../contracts.js';
import { sameLandingPlane } from './reference-landing-motion.js';

const CAMERAS = ['overhead', 'side'] as const;
const PARTS = ['tip', 'body'] as const;
const MAX_RESIDUAL = 12;
export const REFERENCE_ENTRY_MIN_MARGIN = 24;
const MIN_PREDICTION_RADIUS = 6;
const VISIBLE_SHAFT_LENGTH = 60;

type ProjectedPoints = Record<(typeof PARTS)[number], WebPoint>;
type EntryPixels = Record<(typeof CAMERAS)[number], ProjectedPoints>;
type CameraScalars = Record<(typeof CAMERAS)[number], number>;

export interface ReferenceEntryFrame {
  pose: CartesianPose;
  epoch: number;
  capturedAt: number;
  pixels: Record<
    (typeof CAMERAS)[number],
    ProjectedPoints & { shaftLength: number }
  >;
}

export type ReferenceEntryAxes = readonly [
  ReferenceEntryFrame,
  ReferenceEntryFrame,
  ReferenceEntryFrame,
];

/** A causal image hint for a shadow read of an ordinary short entry step. */
export interface ReferenceEntryTrackingHint {
  hints: Record<(typeof CAMERAS)[number], { tip: WebPoint; shaft: WebPoint }>;
  mappingEpoch: number;
  /** Timestamp of the overhead image from the preceding model observation. */
  anchorCapturedAt: number;
  stepMm: number;
}

export interface ReferenceEntryCheck {
  capturedAt: number;
  distanceMm: number;
  direction: WebPoint;
  residual: CameraScalars;
  accepted: boolean;
}

/** Diagnostics for a longer hypothetical step and the short step actually run. */
export interface VisualEntryProjection {
  index: number;
  mode: 'shadow';
  reason:
    | 'candidate'
    | 'missing-observation'
    | 'unverified-motion'
    | 'route-limit'
    | 'entry-overshoot'
    | 'frame-margin'
    | 'projection-error';
  from: CartesianPose;
  mappingEpoch?: number;
  capturedAt?: number;
  requestedPose: CartesianPose;
  settledPose?: CartesianPose;
  proposedDistanceMm?: number;
  proposedPose?: CartesianPose;
  actualOutcome?: 'observed' | 'interrupted';
  beforeMargins?: CameraScalars;
  minimumMargins?: CameraScalars;
  endMargins?: CameraScalars;
  predictionRadius?: CameraScalars;
  validation?: ReferenceEntryCheck;
  trackingHintOffered?: true;
}

export function referenceEntrySegment({ tip, shaft }: ReferenceLandingView) {
  if (!tip || !shaft) return;
  if (![tip, shaft].every((p) => margins(p).every((value) => value >= 0)))
    return;
  const dx = shaft.x - tip.x;
  const dy = shaft.y - tip.y;
  const shaftLength = Math.hypot(dx, dy);
  if (shaftLength < VISIBLE_SHAFT_LENGTH) return;
  const fraction = VISIBLE_SHAFT_LENGTH / shaftLength;
  return {
    tip,
    // The model may mark different lengths of the same visible shaft.
    // Measure a consistent near-tip segment at this working height.
    body: { x: tip.x + dx * fraction, y: tip.y + dy * fraction },
    shaftLength,
  };
}

export function referenceEntryPixels(images: {
  overhead?: ReferenceLandingView;
  side?: ReferenceLandingView;
}): ReferenceEntryFrame['pixels'] | undefined {
  const overhead = images.overhead && referenceEntrySegment(images.overhead);
  const side = images.side && referenceEntrySegment(images.side);
  if (overhead && side) return { overhead, side };
}

const margins = ({ x, y }: WebPoint) => [x, 1000 - x, y, 1000 - y];
const xy = (a: CartesianPose, b: CartesianPose) => ({
  x: b.positionMm.x - a.positionMm.x,
  y: b.positionMm.y - a.positionMm.y,
});
const cross = (a: WebPoint, b: WebPoint) => a.x * b.y - a.y * b.x;
const separation = (a: WebPoint, b: WebPoint) =>
  Math.hypot(a.x - b.x, a.y - b.y);

function predictEntryPixels(
  axes: ReferenceEntryAxes,
  current: ReferenceEntryFrame,
  target: CartesianPose,
): EntryPixels | undefined {
  const [start, afterX, afterY] = axes;
  if (
    !axes.every(
      (frame) =>
        frame.epoch === current.epoch &&
        sameLandingPlane(frame.pose, current.pose),
    ) ||
    start.capturedAt >= afterX.capturedAt ||
    afterX.capturedAt >= afterY.capturedAt ||
    afterY.capturedAt > current.capturedAt ||
    !sameLandingPlane(current.pose, target)
  )
    return;

  const first = xy(start.pose, afterX.pose);
  const second = xy(afterX.pose, afterY.pose);
  const determinant = cross(first, second);
  const scale = Math.hypot(first.x, first.y) * Math.hypot(second.x, second.y);
  if (!(scale >= 1 && Math.abs(determinant) >= 0.5 * scale)) return;
  const delta = xy(current.pose, target);
  const u = cross(delta, second) / determinant;
  const v = cross(first, delta) / determinant;
  if (![u, v].every(Number.isFinite)) return;
  const project = (camera: (typeof CAMERAS)[number]) => {
    const shift = (part: (typeof PARTS)[number]) => {
      const anchor = current.pixels[camera][part];
      const a = start.pixels[camera][part];
      const b = afterX.pixels[camera][part];
      const c = afterY.pixels[camera][part];
      return {
        x: anchor.x + u * (b.x - a.x) + v * (c.x - b.x),
        y: anchor.y + u * (b.y - a.y) + v * (c.y - b.y),
      };
    };
    return { tip: shift('tip'), body: shift('body') };
  };
  return { overhead: project('overhead'), side: project('side') };
}

export function checkReferenceEntryMotion(
  axes: ReferenceEntryAxes,
  before: ReferenceEntryFrame,
  after: ReferenceEntryFrame,
): ReferenceEntryCheck | undefined {
  const delta = xy(before.pose, after.pose);
  const distanceMm = Math.hypot(delta.x, delta.y);
  if (
    before.epoch !== after.epoch ||
    before.capturedAt >= after.capturedAt ||
    !(distanceMm >= 1 && distanceMm <= 3.5)
  )
    return;
  const expected = predictEntryPixels(axes, before, after.pose);
  if (!expected) return;
  const residualFor = (camera: (typeof CAMERAS)[number]) =>
    Math.max(
      ...PARTS.map((part) =>
        separation(expected[camera][part], after.pixels[camera][part]),
      ),
    );
  const residual = {
    overhead: residualFor('overhead'),
    side: residualFor('side'),
  };
  return {
    capturedAt: after.capturedAt,
    distanceMm,
    direction: { x: delta.x / distanceMm, y: delta.y / distanceMm },
    residual,
    accepted: CAMERAS.every((camera) => residual[camera] <= MAX_RESIDUAL),
  };
}

function verifiedEntryProjection(
  axes: ReferenceEntryAxes,
  current: ReferenceEntryFrame,
  target: CartesianPose,
  validation: ReferenceEntryCheck,
) {
  if (validation.capturedAt !== current.capturedAt || !validation.accepted)
    return;
  const predicted = predictEntryPixels(axes, current, target);
  if (!predicted) return;
  const { x, y } = xy(current.pose, target);
  const distance = Math.hypot(x, y);
  if (
    !(x * validation.direction.x + y * validation.direction.y >= 0.8 * distance)
  )
    return;
  return { predicted, distance };
}

export function referenceEntryTrackingHint(
  axes: ReferenceEntryAxes,
  current: ReferenceEntryFrame,
  settled: CartesianPose,
  validation: ReferenceEntryCheck,
): ReferenceEntryTrackingHint | undefined {
  const projection = verifiedEntryProjection(
    axes,
    current,
    settled,
    validation,
  );
  if (!projection || projection.distance < 1 || projection.distance > 3.5)
    return;
  const hint = (camera: (typeof CAMERAS)[number]) => {
    const { tip, body } = projection.predicted[camera];
    const before = current.pixels[camera];
    if (
      ![tip, body, before.tip, before.body].every((point) =>
        margins(point).every((margin) => margin >= REFERENCE_ENTRY_MIN_MARGIN),
      )
    )
      return;
    // The short segment is the measurement. Give the shaft detector a longer
    // search hint when that much of the shaft was visible in the prior frame.
    const span = separation(tip, body);
    if (span < VISIBLE_SHAFT_LENGTH / 2) return;
    const x = (body.x - tip.x) / span;
    const y = (body.y - tip.y) / span;
    const spanToEdge = (start: number, direction: number) =>
      direction === 0
        ? Number.POSITIVE_INFINITY
        : ((direction < 0 ? 1 : 999) - start) / direction;
    const shaftLength = Math.min(
      before.shaftLength,
      spanToEdge(tip.x, x),
      spanToEdge(tip.y, y),
    );
    return {
      tip,
      shaft: { x: tip.x + x * shaftLength, y: tip.y + y * shaftLength },
    };
  };
  const overhead = hint('overhead');
  const side = hint('side');
  if (overhead && side)
    return {
      hints: { overhead, side },
      mappingEpoch: current.epoch,
      anchorCapturedAt: current.capturedAt,
      stepMm: projection.distance,
    };
}

export function referenceEntryFrameMargins(
  axes: ReferenceEntryAxes,
  current: ReferenceEntryFrame,
  target: CartesianPose,
  validation: ReferenceEntryCheck,
  edgeMargin: number,
) {
  const projection = verifiedEntryProjection(axes, current, target, validation);
  if (!projection) return;
  const { predicted, distance } = projection;
  const scale = distance / validation.distanceMm;
  const assess = (camera: (typeof CAMERAS)[number]) => {
    const radius = Math.max(
      MIN_PREDICTION_RADIUS,
      2 * validation.residual[camera] * scale,
    );
    const before = Math.min(
      ...PARTS.flatMap((part) => margins(current.pixels[camera][part])),
    );
    const end =
      Math.min(...PARTS.flatMap((part) => margins(predicted[camera][part]))) -
      radius;
    const allowed = PARTS.every((part) => {
      const start = margins(current.pixels[camera][part]);
      const finish = margins(predicted[camera][part]);
      // The prediction is affine at this height. A signed edge margin has
      // its minimum at an endpoint when uncertainty grows linearly.
      return start.every((distance, index) => {
        const safeEnd = finish[index] - radius;
        return (
          distance >= REFERENCE_ENTRY_MIN_MARGIN &&
          safeEnd >= (distance < edgeMargin ? distance + 1 : edgeMargin)
        );
      });
    });
    return { radius, before, end, allowed };
  };
  const overhead = assess('overhead');
  const side = assess('side');
  return {
    allowed: overhead.allowed && side.allowed,
    beforeMargins: { overhead: overhead.before, side: side.before },
    minimumMargins: {
      overhead: Math.min(overhead.before, overhead.end),
      side: Math.min(side.before, side.end),
    },
    endMargins: { overhead: overhead.end, side: side.end },
    predictionRadius: { overhead: overhead.radius, side: side.radius },
  };
}
