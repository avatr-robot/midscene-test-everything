import { createHash } from 'node:crypto';
import type { CalibrationProbeProjectionDiagnostic } from '../assisted-contracts.js';
import {
  applyHomography,
  invertHomography,
  isConvexQuad,
} from '../camera/vision-geometry.js';
import type {
  CameraCorrection,
  InstallationCameraProbe,
  InstallationCameraSide,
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
  probeCameraStillMatches,
} from './camera-envelope.js';
import { pageOrderedQuad, quadCenter } from './screen-position.js';

export const MAX_SCREEN_PROJECTION_SPREAD_MM = 15;

export function probePlaneMatchesHeight(planeZmm: number, tipZmm: number) {
  return Math.abs(planeZmm - tipZmm) <= 0.5;
}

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

function projectProbePoint(matrix: number[], point: ScreenPoint) {
  if (!(matrix[6] * point.x + matrix[7] * point.y + matrix[8] > 0.1)) return;
  const projected = applyHomography(matrix, point);
  if (Number.isFinite(projected.x) && Number.isFinite(projected.y))
    return projected;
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

  try {
    const inverse = invertHomography(overhead);
    const quad = pageOrderedQuad(correction.points, correction.rotation).map(
      ({ x, y }) =>
        projectProbePoint(inverse, {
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
        const top = projectProbePoint(overhead, position);
        const eye = projectProbePoint(side, position);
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

/** Refit saved camera observations and place the current screen outlines. */
export function deriveProbeEnvelopeFromSavedProbe(
  input: Omit<ProbeEnvelopeGeometry, 'cameraIds' | 'probeZmm'> & {
    probe: InstallationCameraProbe;
  },
): ProbeDerivation | undefined {
  const { probe, ...geometry } = input;
  const { cameraId, sideCameraId, overheadSize, samples, planeZmm } = probe;
  const corrections = [
    geometry.correction,
    ...(geometry.additionalCorrections ?? []),
  ];
  if (
    !cameraId ||
    !sideCameraId ||
    cameraId === sideCameraId ||
    !Number.isFinite(planeZmm) ||
    corrections.some(
      ({ sourceWidth, sourceHeight }) =>
        sourceWidth !== overheadSize.width ||
        sourceHeight !== overheadSize.height,
    )
  )
    return;
  return deriveProbeEnvelopeFromProbe({
    ...geometry,
    cameraIds: { overhead: cameraId, side: sideCameraId },
    observations: samples,
    probeZmm: planeZmm,
  });
}

/** The current observations must independently confirm both saved cameras. */
export function savedProbeMatchesLive(
  derivation: ProbeDerivation,
  observations: readonly ProbeObservation[],
): boolean {
  const { overhead, side, quads } = derivation;
  if (!side) return false;
  const corners = quads.flat();
  return [overhead, side].every((fit) =>
    probeCameraStillMatches(
      fit,
      observations,
      corners,
      MAX_SCREEN_PROJECTION_SPREAD_MM,
    ),
  );
}

/** Persist only the measured camera geometry needed by later operations. */
export function installationCameraSides(
  derivation: ProbeDerivation,
  cameraIds: ProbeEnvelopeGeometry['cameraIds'],
): InstallationCameraSide[] {
  const metadata = (
    fit: ProbeCameraFit,
    cameraId: string | undefined,
  ): InstallationCameraSide => ({
    cameraId,
    role: fit.role,
    towardCamera: fit.towardCamera,
    foreshortening: fit.foreshortening,
    residualPx: fit.residualPx,
    samples: fit.samples,
    probeHomography: fit.homography,
    probeReference: fit.reference,
  });
  const cameras = [metadata(derivation.overhead, cameraIds.overhead)];
  if (derivation.side) cameras.push(metadata(derivation.side, cameraIds.side));
  return cameras;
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

/** Point toward the corner whose position most needs further observations. */
export function probeProjectionGuidance(
  input: Pick<ProbeEnvelopeGeometry, 'correction' | 'additionalCorrections'> & {
    observations: readonly ProbeObservation[];
    requireSide: boolean;
  },
):
  | {
      target: ScreenPoint;
      firstScreenCenter: ScreenPoint;
      diagnostic: CalibrationProbeProjectionDiagnostic;
      rereadCandidates: {
        observation: ProbeObservation;
        screenSpreadMm: number;
      }[];
      frameMarginAt(point: ScreenPoint, current: ProbeObservation): number;
    }
  | undefined {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: input.observations,
  });
  if (!overhead) return;
  const projection = projectProbeScreens(
    [input.correction, ...(input.additionalCorrections ?? [])],
    overhead,
  );
  const corner = projection?.worstCorner;
  if (
    !projection ||
    !corner ||
    corner.spreadMm <= MAX_SCREEN_PROJECTION_SPREAD_MM
  )
    return;
  const side = input.requireSide
    ? fitProbeCamera({ role: 'side', observations: input.observations })
    : undefined;
  if (input.requireSide && !side) return;
  const fits = side ? [overhead, side] : [overhead];
  return {
    target: corner.target,
    firstScreenCenter: quadCenter(projection.quads[0]),
    diagnostic: {
      screenIndex: corner.screenIndex,
      cornerIndex: corner.cornerIndex,
      spreadMm: Number.isFinite(corner.spreadMm) ? corner.spreadMm : null,
      limitMm: MAX_SCREEN_PROJECTION_SPREAD_MM,
    },
    rereadCandidates:
      projection.holdoutSpreadsMm.length === input.observations.length
        ? input.observations
            .map((observation, index) => ({
              observation,
              screenSpreadMm: projection.holdoutSpreadsMm[index],
            }))
            .filter(
              ({ screenSpreadMm }) =>
                screenSpreadMm > MAX_SCREEN_PROJECTION_SPREAD_MM,
            )
            .sort((a, b) => b.screenSpreadMm - a.screenSpreadMm)
        : [],
    frameMarginAt: (point, current) => {
      let margin = Number.POSITIVE_INFINITY;
      for (const fit of fits) {
        const actual = current[fit.role];
        if (!actual) return Number.NEGATIVE_INFINITY;
        for (const matrix of [fit.homography, ...fit.validationHomographies]) {
          const projected = projectProbePoint(matrix, point);
          const anchor = projectProbePoint(matrix, current.tip);
          if (!projected || !anchor) return Number.NEGATIVE_INFINITY;
          const x = actual.x + projected.x - anchor.x;
          const y = actual.y + projected.y - anchor.y;
          margin = Math.min(margin, x, y, 1000 - x, 1000 - y);
        }
      }
      return margin;
    },
  };
}

export function projectProbeScreens(
  corrections: readonly CameraCorrection[],
  overhead: Pick<ProbeCameraFit, 'homography' | 'validationHomographies'>,
) {
  const quads: ScreenPoint[][] = [];
  const holdoutSpreadsMm = overhead.validationHomographies.map(() => 0);
  let worstCorner:
    | {
        target: ScreenPoint;
        screenIndex: number;
        cornerIndex: number;
        spreadMm: number;
      }
    | undefined;
  try {
    const [toBench, ...checks] = [
      overhead.homography,
      ...overhead.validationHomographies,
    ].map(invertHomography);
    for (const [screenIndex, correction] of corrections.entries()) {
      const { points, rotation, sourceWidth, sourceHeight } = correction;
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
      for (const [cornerIndex, point] of image.entries()) {
        const projected = projectProbePoint(toBench, point);
        if (!projected) return;
        // A good fit inside the probe can still diverge at a distant screen.
        // Compare the full and held-out projections in bench units.
        let spreadMm = 0;
        for (const [index, check] of checks.entries()) {
          const alternative = projectProbePoint(check, point);
          const displacement = alternative
            ? Math.hypot(
                alternative.x - projected.x,
                alternative.y - projected.y,
              )
            : Number.POSITIVE_INFINITY;
          holdoutSpreadsMm[index] = Math.max(
            holdoutSpreadsMm[index],
            displacement,
          );
          spreadMm = Math.max(spreadMm, displacement);
        }
        if (!worstCorner || spreadMm > worstCorner.spreadMm)
          worstCorner = {
            target: projected,
            screenIndex,
            cornerIndex,
            spreadMm,
          };
        quad.push(projected);
      }
      if (!isConvexQuad(quad)) return;
      quads.push(quad);
    }
  } catch {
    // Singular projective geometry cannot place the screens on the probe plane.
    return;
  }
  return { quads, worstCorner, holdoutSpreadsMm };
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
  const projection = projectProbeScreens(corrections, overhead);
  if (
    !projection?.worstCorner ||
    projection.worstCorner.spreadMm > MAX_SCREEN_PROJECTION_SPREAD_MM
  )
    return;
  const { quads } = projection;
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
