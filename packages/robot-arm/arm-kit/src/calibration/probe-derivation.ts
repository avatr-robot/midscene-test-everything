import { createHash } from 'node:crypto';
import {
  applyHomography,
  invertHomography,
  isConvexQuad,
} from '../camera/vision-geometry.js';
import type {
  CameraCorrection,
  InstallationEnvelope,
  ScreenPoint,
} from '../contracts.js';
import {
  type EnvelopeBoundary,
  MIN_PROBE_SAMPLES,
  type ProbeCameraFit,
  type ProbeObservation,
  deriveProbeEnvelope,
  fitProbeCamera,
} from './camera-envelope.js';
import { pageOrderedQuad, quadCenter } from './screen-position.js';

const MAX_SCREEN_PROJECTION_SPREAD_MM = 15;

/** What one probe run resolved: both camera sides and the screen group. */
export interface ProbeDerivation {
  boundaries: EnvelopeBoundary[];
  overhead: ProbeCameraFit;
  side?: ProbeCameraFit;
  /** Screen quads projected onto the probe plane, in bench millimetres. */
  quads: ScreenPoint[][];
  /** Digest of the probe inputs; a changed digest is a different envelope. */
  fingerprint: string;
  /** Standoff from the screen outlines projected onto the probe plane. */
  marginMm: number;
}

/** A search hint and tip projection at the measured travel height. */
export function probeReferenceApproach(
  envelope: InstallationEnvelope | undefined,
  correction: CameraCorrection | undefined,
  sideCameraId: string | undefined,
) {
  const planeZmm = envelope?.probe?.planeZmm;
  const overhead = envelope?.cameras.find(
    (camera) =>
      camera.role === 'overhead' && camera.cameraId === envelope.cameraId,
  )?.probeHomography;
  const side = envelope?.cameras.find(
    (camera) => camera.role === 'side' && camera.cameraId === sideCameraId,
  )?.probeHomography;
  if (
    !envelope ||
    planeZmm === undefined ||
    !Number.isFinite(planeZmm) ||
    !correction ||
    !overhead ||
    !side ||
    [overhead, side].some(
      (matrix) => matrix.length !== 9 || !matrix.every(Number.isFinite),
    )
  )
    return;

  const finiteProjection = (matrix: number[], point: ScreenPoint) => {
    if (!(matrix[6] * point.x + matrix[7] * point.y + matrix[8] > 0.1)) return;
    const projected = applyHomography(matrix, point);
    if (Number.isFinite(projected.x) && Number.isFinite(projected.y))
      return projected;
  };
  try {
    const inverse = invertHomography(overhead);
    const quad = pageOrderedQuad(correction.points, correction.rotation).map(
      ({ x, y }) =>
        finiteProjection(inverse, {
          x: (x * 1000) / correction.sourceWidth,
          y: (y * 1000) / correction.sourceHeight,
        }),
    );
    if (!quad.every((point) => point !== undefined) || !isConvexQuad(quad))
      return;
    return {
      planeZmm,
      center: quadCenter(quad),
      boundaries: envelope.boundaries,
      project: (position: ScreenPoint) => {
        const top = finiteProjection(overhead, position);
        const eye = finiteProjection(side, position);
        if (top && eye) return { overhead: top, side: eye };
      },
    };
  } catch {
    return undefined;
  }
}

interface ProbeEnvelopeGeometry {
  correction: CameraCorrection;
  additionalCorrections?: readonly CameraCorrection[];
  cameraIds: { overhead: string; side?: string };
  /** Probe plane height, mm, for the audit trail. */
  probeZmm: number;
  marginMm?: number;
  extensionMm?: number;
}

interface ProbeCameraFits {
  overhead: ProbeCameraFit;
  side?: ProbeCameraFit;
}

/** Fit both cameras from the observed probe positions before placing the screens. */
export function deriveProbeEnvelopeFromProbe(
  input: ProbeEnvelopeGeometry & { observations: readonly ProbeObservation[] },
): ProbeDerivation | undefined {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: input.observations,
  });
  if (!overhead) return;
  const side = input.cameraIds.side
    ? fitProbeCamera({ role: 'side', observations: input.observations })
    : undefined;
  if (input.cameraIds.side && !side) return;
  return projectProbeEnvelope(
    { ...input, overhead, side },
    { observations: input.observations },
  );
}

/** Place the current screen group on the plane of previously validated camera fits. */
export function deriveProbeEnvelopeFromFits(
  input: ProbeEnvelopeGeometry & ProbeCameraFits,
): ProbeDerivation | undefined {
  const { overhead, side } = input;
  if (
    overhead.role !== 'overhead' ||
    overhead.validationHomographies.length < MIN_PROBE_SAMPLES ||
    Boolean(side) !== Boolean(input.cameraIds.side) ||
    (side &&
      (side.role !== 'side' ||
        side.validationHomographies.length < MIN_PROBE_SAMPLES))
  )
    return;
  return projectProbeEnvelope(input, { cameraFits: { overhead, side } });
}

/**
 * The overhead fit places the current page corners on the observed bench
 * plane. Each camera supplies its own measured near-side direction.
 */
function projectProbeEnvelope(
  input: ProbeEnvelopeGeometry & ProbeCameraFits,
  evidence:
    | { observations: readonly ProbeObservation[] }
    | { cameraFits: ProbeCameraFits },
): ProbeDerivation | undefined {
  const { overhead, side } = input;
  const corrections = [
    input.correction,
    ...(input.additionalCorrections ?? []),
  ];
  const quads: ScreenPoint[][] = [];
  try {
    const [toBench, ...checks] = [
      overhead.homography,
      ...overhead.validationHomographies,
    ].map(invertHomography);
    const project = (inverse: number[], point: ScreenPoint) => {
      const inverseDepth =
        inverse[6] * point.x + inverse[7] * point.y + inverse[8];
      if (!(inverseDepth > 0.1)) return;
      const xy = applyHomography(inverse, point);
      return Number.isFinite(xy.x) && Number.isFinite(xy.y) ? xy : undefined;
    };
    for (const { points, rotation, sourceWidth, sourceHeight } of corrections) {
      if (
        ![sourceWidth, sourceHeight].every(
          (size) => Number.isFinite(size) && size > 0,
        )
      )
        return;
      const image = pageOrderedQuad(points, rotation).map(({ x, y }) => ({
        x: (1000 * x) / sourceWidth,
        y: (1000 * y) / sourceHeight,
      }));
      const quad: ScreenPoint[] = [];
      for (const point of image) {
        const projected = project(toBench, point);
        if (!projected) return;
        // A good fit inside the probe can still diverge at a distant screen.
        // Refuse the envelope if held-out fits disagree there in bench units.
        for (const check of checks) {
          const alternative = project(check, point);
          if (
            !alternative ||
            Math.hypot(
              alternative.x - projected.x,
              alternative.y - projected.y,
            ) > MAX_SCREEN_PROJECTION_SPREAD_MM
          )
            return;
        }
        quad.push(projected);
      }
      if (!isConvexQuad(quad)) return;
      quads.push(quad);
    }
  } catch {
    // Singular projective geometry cannot place the screens on the probe plane.
    return;
  }
  const marginMm = input.marginMm ?? 15;
  const boundaries = deriveProbeEnvelope({
    quads,
    fits: side ? [overhead, side] : [overhead],
    cameraIds: input.cameraIds,
    marginMm,
    extensionMm: input.extensionMm ?? 20,
  });
  if (!boundaries) return;
  return {
    boundaries,
    overhead,
    ...(side && { side }),
    quads,
    marginMm,
    fingerprint: createHash('sha256')
      .update(
        JSON.stringify({
          cameraIds: input.cameraIds,
          corrections,
          ...evidence,
          probeZmm: input.probeZmm,
          marginMm,
          extensionMm: input.extensionMm ?? 20,
        }),
      )
      .digest('hex'),
  };
}
