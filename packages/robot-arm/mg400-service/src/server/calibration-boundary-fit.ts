import type { InstallationEnvelope, Vector3 } from '@midscene/arm-kit';
import {
  type CameraProjectionObservation,
  type ScreenLensFitDiagnostics,
  type ScreenLensFitLimits,
  type StereoCameraSample,
  fitCameraPositionFromScreenProbes,
  postCalibrationScreenLensPreviewLimits,
} from '@midscene/arm-kit/internal/calibration/camera-stereo';
import { refineEnvelopeWithQuads } from '@midscene/arm-kit/internal/calibration/envelope-refinement';
import type { CalibrationMarkerDiagnostics } from '@midscene/robotics-vision/camera/calibration-markers';
import type { BoundaryMotionDiagnostics } from './calibration-boundary-observations.js';

type CameraRole = 'overhead' | 'side';

interface LensFitAttempt extends ScreenLensFitDiagnostics {
  source:
    | 'saved-probe'
    | 'saved-probe-and-reference-motion'
    | 'saved-probe-and-calibration-motion'
    | 'reference-motion'
    | 'reference-and-calibration-motion';
  lowestLensHeightAboveScreenMm?: number;
  lensHeightRejected?: true;
  positionsAccepted?: number;
}

interface ScreenCornerEvidence extends CalibrationMarkerDiagnostics {
  screenId: string;
  /** Corners accepted for projection fitting, out of four per screen. */
  cornerCount: number;
}

export interface BoundaryCameraFitDiagnostics {
  cameraId?: string;
  screens: ScreenCornerEvidence[];
  attempts: LensFitAttempt[];
  previewAttempts?: LensFitAttempt[];
  markerReadIssue?: string;
  lensPositionCount?: number;
  geometryPreview?: { gapMm: number; marginMm: number };
  currentScreenPosePreview?: {
    lensPositionMm: Vector3;
    screenHoldoutMaxErrors: number[];
    screenCornersOnly?: true;
  };
  referenceTipReview?: {
    probeIndex: number;
    status: 'confirmed' | 'refined' | 'unconfirmed' | 'unavailable';
    capture?: { attemptId: string; at: number };
    original: { x: number; y: number };
    measured?: { x: number; y: number };
    reason?: string;
  };
  boundaryResult?:
    | 'lens-fit-unavailable'
    | 'invalid-lens-direction'
    | 'boundary-geometry'
    | 'lens-holdouts-disagree'
    | 'verified';
}

export interface PostCalibrationBoundaryDiagnostics {
  phase: string;
  reason?: string;
  measuredScreenCount?: number;
  expectedScreenCount: number;
  cameraFit: Record<CameraRole, BoundaryCameraFitDiagnostics>;
  referenceWitnesses?: { accepted: number; available: number };
  motionWitnesses?: BoundaryMotionDiagnostics;
  savedProbeWitnessCount?: number;
}

/** Screen corners and measured stylus positions must share the robot base frame. */
export function fitVerifiedScreenLensPositions(
  role: CameraRole,
  primary: readonly StereoCameraSample[],
  screenGroups: readonly (readonly CameraProjectionObservation[])[],
  supplemental: readonly StereoCameraSample[] = [],
  diagnostics?: {
    record: BoundaryCameraFitDiagnostics;
    primarySource: LensFitAttempt['source'];
  },
  limits?: ScreenLensFitLimits,
): readonly Vector3[] {
  const highestCorner = Math.max(
    ...screenGroups.flatMap((group) => group.map(({ tip }) => tip.z)),
  );
  const fit = (
    samples: readonly StereoCameraSample[],
    source: LensFitAttempt['source'],
  ) => {
    const attempt: LensFitAttempt | undefined = diagnostics && { source };
    const positions = fitCameraPositionFromScreenProbes(
      samples.map((sample) => ({ tip: sample.tip, pixel: sample[role] })),
      screenGroups,
      attempt,
      limits,
    );
    const accepted = positions?.every(({ z }) => z > highestCorner);
    if (attempt && diagnostics) {
      if (positions) {
        attempt.lowestLensHeightAboveScreenMm =
          Math.min(...positions.map(({ z }) => z)) - highestCorner;
        if (!accepted) attempt.lensHeightRejected = true;
      }
      attempt.positionsAccepted = accepted ? (positions?.length ?? 0) : 0;
      diagnostics.record.attempts.push(attempt);
    }
    return accepted ? positions : undefined;
  };

  const baseline = fit(
    primary,
    diagnostics?.primarySource ?? 'reference-motion',
  );
  if (!baseline) return [];
  if (!supplemental.length) return baseline;

  const extended = fit(
    [...primary, ...supplemental],
    'saved-probe-and-reference-motion',
  );
  return extended ? [...baseline, ...extended] : baseline;
}

/** Fit a display-only candidate while still checking the untrained screen corners. */
export function fitScreenLensPreviewPositions(
  role: CameraRole,
  references: readonly StereoCameraSample[],
  screenGroups: readonly (readonly CameraProjectionObservation[])[],
  extra: readonly StereoCameraSample[],
  record: BoundaryCameraFitDiagnostics,
): readonly Vector3[] {
  const attempts: LensFitAttempt[] = [];
  record.previewAttempts = attempts;
  const preview = { screens: record.screens, attempts };
  const fit = (
    samples: readonly StereoCameraSample[],
    primarySource: LensFitAttempt['source'],
  ) =>
    fitVerifiedScreenLensPositions(
      role,
      samples,
      screenGroups,
      undefined,
      { record: preview, primarySource },
      postCalibrationScreenLensPreviewLimits,
    );
  const estimates = fit(references, 'reference-motion');
  return estimates.length || !extra.length
    ? estimates
    : fit([...references, ...extra], 'reference-and-calibration-motion');
}

/** Build a first envelope from verified lens centres and measured screens. */
export function buildPostCalibrationEnvelope(
  installation: Omit<
    InstallationEnvelope,
    'boundaries' | 'cameras' | 'fidelity' | 'fingerprint'
  >,
  sideCameraId: string,
  quads: readonly (readonly Vector3[])[],
  positions: ReadonlyMap<string, readonly Vector3[]>,
  diagnostics?: PostCalibrationBoundaryDiagnostics['cameraFit'],
) {
  const points = quads.flat();
  if (quads.length < 2 || !points.length) return;
  const center = points.reduce(
    (sum, point) => ({
      x: sum.x + point.x / points.length,
      y: sum.y + point.y / points.length,
      z: sum.z + point.z / points.length,
    }),
    { x: 0, y: 0, z: 0 },
  );
  const cameras = (
    [
      ['overhead', installation.cameraId],
      ['side', sideCameraId],
    ] as const
  ).flatMap(([role, cameraId]) => {
    const record = diagnostics?.[role];
    const estimates = positions.get(cameraId);
    const lens = estimates?.[0];
    if (record) record.lensPositionCount = estimates?.length ?? 0;
    if (!estimates || !lens || estimates.length < 2) {
      if (record) record.boundaryResult = 'lens-fit-unavailable';
      return [];
    }
    const x = lens.x - center.x;
    const y = lens.y - center.y;
    const z = lens.z - center.z;
    const horizontal = Math.hypot(x, y);
    if (!(horizontal > 0 && z > 0)) {
      if (record) record.boundaryResult = 'invalid-lens-direction';
      return [];
    }
    return [
      {
        cameraId,
        role,
        towardCamera: { x: x / horizontal, y: y / horizontal },
        foreshortening: z / Math.hypot(horizontal, z),
      },
    ];
  });
  if (cameras.length !== 2) return;
  const envelope = refineEnvelopeWithQuads({
    envelope: {
      ...installation,
      cameras,
      boundaries: [],
      fidelity: 'calibrated',
      fingerprint: '',
    },
    quads,
    cameraPositions: positions,
  });
  if (diagnostics) {
    for (const { role, cameraId } of cameras) {
      const boundary = envelope?.boundaries.find(
        (candidate) => candidate.cameraId === cameraId,
      );
      diagnostics[role].boundaryResult =
        boundary?.source === 'derived-camera-position'
          ? 'verified'
          : boundary
            ? 'lens-holdouts-disagree'
            : 'boundary-geometry';
    }
  }
  if (
    envelope?.boundaries.length === 2 &&
    envelope.boundaries.every(
      ({ source }) => source === 'derived-camera-position',
    )
  )
    return envelope;
}
