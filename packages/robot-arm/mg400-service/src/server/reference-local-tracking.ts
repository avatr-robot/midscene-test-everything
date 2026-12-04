import {
  REFERENCE_ENTRY_MIN_MARGIN,
  referenceEntrySegment,
} from '@midscene/arm-kit/internal/calibration/reference-entry-projection';
import type {
  ReferenceEntryTrackingDebug,
  ReferenceEntryTrackingViewDebug,
  ReferenceLandingDebug,
  ReferenceLandingView,
} from '@midscene/robotics-shared/assisted-contracts';
import { pointDistance } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  type StylusAxis,
  trackStylusAxis,
  trackStylusSegment,
} from '@midscene/robotics-vision/camera/stylus-axis';
import { agreesWithStylusScene } from '@midscene/robotics-vision/camera/stylus-scene';
import {
  type ReferenceLandingCheck,
  type ReferenceLandingSession,
  measureLocalReferenceLanding,
  type readSideLandingMarkers,
  referenceLocalMappingStatus,
} from './reference-landing.js';

export type LocalReferenceAxes = Record<'overhead' | 'side', StylusAxis>;

export interface LocalReferenceTrackingAnchor {
  overheadJpeg: Buffer;
  sideJpeg: Buffer;
  mappingEpoch: number;
  axes: LocalReferenceAxes;
}

export type LocalReferenceTrackingResult =
  | { ok: true; landing: ReferenceLandingDebug }
  | {
      ok: false;
      reason:
        | 'model-required'
        | 'missing-baseline'
        | 'missing-prediction'
        | 'mapping-unstable'
        | 'image-edge'
        | 'endpoint-unconfirmed'
        | 'geometry-unstable'
        | 'scene-changed';
      landing?: ReferenceLandingDebug;
    };

const FRAME_MARGIN = 55;

function hasAxis(view?: ReferenceLandingView): view is StylusAxis {
  return Boolean(
    view?.tip &&
      view.shaft &&
      [view.tip, view.shaft].every(
        ({ x, y }) => x >= 0 && x <= 1000 && y >= 0 && y <= 1000,
      ),
  );
}

export function referenceLocalAxes(landing?: ReferenceLandingDebug) {
  return landing && hasAxis(landing.overhead) && hasAxis(landing.side)
    ? { overhead: landing.overhead, side: landing.side }
    : undefined;
}

function awayFromEdge({ tip, shaft }: StylusAxis) {
  const midpoint = { x: (tip.x + shaft.x) / 2, y: (tip.y + shaft.y) / 2 };
  // Match the motion guard: the physical tip and a visible length of shaft
  // must remain in view, even when the far end of the shaft enters from above.
  return [tip, midpoint].every(
    ({ x, y }) => Math.min(x, y, 1000 - x, 1000 - y) >= FRAME_MARGIN,
  );
}

/** Evaluate one stopped, synchronized pair without granting model clearance. */
export async function trackReferenceLocally({
  overheadJpeg,
  sideJpeg,
  check,
  detected,
  session,
  anchor,
  axisHints,
}: {
  overheadJpeg: Buffer;
  sideJpeg: Buffer;
  check: ReferenceLandingCheck;
  detected: Awaited<ReturnType<typeof readSideLandingMarkers>>;
  session?: ReferenceLandingSession;
  anchor?: LocalReferenceTrackingAnchor;
  axisHints?: LocalReferenceAxes;
}): Promise<LocalReferenceTrackingResult> {
  if (check.detail || check.confirmHover)
    return { ok: false, reason: 'model-required' };
  if (!anchor) return { ok: false, reason: 'missing-baseline' };
  const prediction = check.prediction;
  if (
    !axisHints ||
    !prediction ||
    !Number.isFinite(prediction.radius) ||
    prediction.radius <= 0 ||
    !Number.isFinite(prediction.point.x) ||
    !Number.isFinite(prediction.point.y)
  )
    return { ok: false, reason: 'missing-prediction' };
  if (
    !session ||
    anchor.mappingEpoch !== prediction.mappingEpoch ||
    referenceLocalMappingStatus(
      check,
      detected,
      session,
      prediction.mappingEpoch,
    ) !== 'verified'
  )
    return { ok: false, reason: 'mapping-unstable' };
  if (![axisHints.overhead, axisHints.side].every(awayFromEdge))
    return { ok: false, reason: 'image-edge' };

  const [overhead, side] = await Promise.all([
    trackStylusAxis(overheadJpeg, axisHints.overhead),
    trackStylusAxis(sideJpeg, axisHints.side),
  ]);
  if (!overhead || !side) return { ok: false, reason: 'endpoint-unconfirmed' };
  if (![overhead, side].every(awayFromEdge))
    return { ok: false, reason: 'image-edge' };

  const landing = measureLocalReferenceLanding(
    prediction,
    { overhead, side },
    session,
  );
  if (!landing) return { ok: false, reason: 'geometry-unstable' };
  const scenes = await Promise.all([
    agreesWithStylusScene(
      { jpeg: anchor.overheadJpeg, axis: anchor.axes.overhead },
      { jpeg: overheadJpeg, axis: overhead },
    ),
    agreesWithStylusScene(
      { jpeg: anchor.sideJpeg, axis: anchor.axes.side },
      { jpeg: sideJpeg, axis: side },
    ),
  ]);
  if (!scenes.every(Boolean))
    return { ok: false, reason: 'scene-changed', landing };
  return { ok: true, landing };
}

function entrySegmentInFrame({
  tip,
  body,
}: NonNullable<ReferenceEntryTrackingViewDebug['local']>) {
  return [tip, body].every(
    ({ x, y }) =>
      Math.min(x, y, 1000 - x, 1000 - y) >= REFERENCE_ENTRY_MIN_MARGIN,
  );
}

async function trackEntryView(
  jpeg: Buffer,
  hint: StylusAxis,
  anchor: { jpeg: Buffer; axis: StylusAxis },
): Promise<ReferenceEntryTrackingViewDebug> {
  const segment = referenceEntrySegment(hint);
  if (!segment || !entrySegmentInFrame(segment))
    return { reason: 'image-edge' };
  const measured = await trackStylusSegment(
    jpeg,
    hint,
    pointDistance(segment.tip, segment.body),
  );
  if (!measured) return { reason: 'endpoint-unconfirmed' };
  if (!measured.shaftSegment) return { reason: 'shaft-unconfirmed' };
  const local = { tip: measured.tip, body: measured.shaftSegment };
  if (!entrySegmentInFrame(local)) return { local, reason: 'image-edge' };
  if (!(await agreesWithStylusScene(anchor, { jpeg, axis: measured })))
    return { local, reason: 'scene-changed' };
  return { local };
}

/** Read both fixed segments as shadow evidence, independently of the landing servo. */
export async function trackReferenceEntryLocally({
  overheadJpeg,
  sideJpeg,
  check,
  detected,
  session,
  anchor,
}: {
  overheadJpeg: Buffer;
  sideJpeg: Buffer;
  check: ReferenceLandingCheck & {
    entryTracking: NonNullable<ReferenceLandingCheck['entryTracking']>;
  };
  detected: Awaited<ReturnType<typeof readSideLandingMarkers>>;
  session?: ReferenceLandingSession;
  anchor: LocalReferenceTrackingAnchor;
}): Promise<Omit<ReferenceEntryTrackingDebug, 'mode' | 'elapsedMs'>> {
  const { hints, mappingEpoch, stepMm } = check.entryTracking;
  if (check.detail || check.confirmHover || !(stepMm >= 1 && stepMm <= 3.5))
    return { result: 'fallback', reason: 'not-short-entry-step' };
  if (
    mappingEpoch !== anchor.mappingEpoch ||
    referenceLocalMappingStatus(check, detected, session, mappingEpoch) !==
      'verified'
  )
    return { result: 'fallback', reason: 'mapping-unstable' };

  const [overhead, side] = await Promise.all([
    trackEntryView(overheadJpeg, hints.overhead, {
      jpeg: anchor.overheadJpeg,
      axis: anchor.axes.overhead,
    }),
    trackEntryView(sideJpeg, hints.side, {
      jpeg: anchor.sideJpeg,
      axis: anchor.axes.side,
    }),
  ]);
  return overhead.reason || side.reason
    ? {
        result: 'fallback',
        reason: 'view-unconfirmed',
        views: { overhead, side },
      }
    : { result: 'candidate', views: { overhead, side } };
}
