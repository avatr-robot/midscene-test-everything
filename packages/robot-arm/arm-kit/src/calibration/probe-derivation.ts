import { createHash } from 'node:crypto';
import {
  applyHomography,
  invertHomography,
  isConvexQuad,
} from '../camera/vision-geometry.js';
import type { CameraCorrection, ScreenPoint } from '../contracts.js';
import {
  type EnvelopeBoundary,
  type ProbeCameraFit,
  type ProbeObservation,
  deriveProbeEnvelope,
  fitProbeCamera,
} from './camera-envelope.js';
import { pageOrderedQuad } from './screen-position.js';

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

/**
 * Turn a finished probe into the motion envelope. The overhead camera's
 * correction gives the page corners in its image; the probe homography sends
 * them to the bench plane, which is all the group envelope needs. The side
 * camera contributes its own measured side, never the overhead one.
 */
export function deriveProbeEnvelopeFromProbe(input: {
  correction: CameraCorrection;
  additionalCorrections?: readonly CameraCorrection[];
  observations: readonly ProbeObservation[];
  cameraIds: { overhead: string; side?: string };
  /** Probe plane height, mm, for the audit trail. */
  probeZmm: number;
  marginMm?: number;
  extensionMm?: number;
}): ProbeDerivation | undefined {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: input.observations,
  });
  if (!overhead) return;
  const side = input.cameraIds.side
    ? fitProbeCamera({ role: 'side', observations: input.observations })
    : undefined;
  if (input.cameraIds.side && !side) return;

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
          observations: input.observations,
          probeZmm: input.probeZmm,
          marginMm,
          extensionMm: input.extensionMm ?? 20,
        }),
      )
      .digest('hex'),
  };
}
