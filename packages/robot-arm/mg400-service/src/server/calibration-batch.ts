import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type CalibrationProfile,
  type CartesianPose,
  type InstallationEnvelope,
  type InstallationTeaching,
  RobotArmError,
  type SharedParkingEvidence,
  type Vector3,
  calibrationAccepted,
  isRobotArmError,
  semanticJson,
} from '@midscene/arm-kit';
import { boundaryExcessMm } from '@midscene/arm-kit/internal/application/teaching-constraints';
import { cameraProbeImage } from '@midscene/arm-kit/internal/calibration-server/camera-stereo-observation';
import type { CalibrationHost } from '@midscene/arm-kit/internal/calibration-server/host';
import { insideCameraParkingFootprint } from '@midscene/arm-kit/internal/calibration/camera-avoidance';
import {
  type CameraProjectionObservation,
  type StereoCameraSample,
  estimateCameraImageProjection,
  postCalibrationScreenLensFitLimits,
  postCalibrationScreenLensPreviewLimits,
} from '@midscene/arm-kit/internal/calibration/camera-stereo';
import {
  confirmVisibilityPages,
  verifyScreenVisibility,
} from '@midscene/arm-kit/internal/calibration/camera/visibility';
import { refineEnvelopeWithQuads } from '@midscene/arm-kit/internal/calibration/envelope-refinement';
import {
  screenContactMm,
  screenPoseMm,
} from '@midscene/arm-kit/internal/calibration/geometry';
import { deriveInstallationKeepOuts } from '@midscene/arm-kit/internal/calibration/installation-keep-out';
import {
  sameLayout,
  sameLayoutGeometry,
} from '@midscene/arm-kit/internal/calibration/phone/session';
import {
  deriveProbeEnvelopeFromSavedProbe,
  probePlaneMatchesHeight,
  probeReferenceApproach,
} from '@midscene/arm-kit/internal/calibration/probe-derivation';
import {
  type ScreenPlaneSource,
  calibrationQuad,
  estimateScreenPlane,
  estimatedScreenExclusion,
  insideQuad,
  knownScreenTravelHeight,
  pageOrderedQuad,
  quadCenter,
} from '@midscene/arm-kit/internal/calibration/screen-position';
import { verificationContextKey } from '@midscene/arm-kit/internal/calibration/verification/session-state';
import type { ReferenceCameraWitness } from '@midscene/arm-kit/internal/calibration/workflow';
import { prepareModelFrame } from '@midscene/arm-kit/internal/camera/model-frame';
import type { CameraSession } from '@midscene/arm-kit/internal/camera/session';
import { controllerRuntime } from '@midscene/arm-kit/internal/controller-runtime';
import {
  contactPoint,
  distance,
  flangePose,
  quaternionDistance,
} from '@midscene/arm-kit/internal/domain';
import type { BoundaryPoseObserver } from '@midscene/arm-kit/internal/runtime';
import { atomicJson } from '@midscene/arm-kit/internal/storage/layout';
import {
  type AssistedCalibrationState,
  CALIBRATION_MARKERS,
  type CalibrationBatchPlan,
  type CalibrationBatchSamplingMode,
  type CalibrationBatchState,
  type CalibrationBoundaryPreview,
  type CalibrationMotionPreview,
  type CalibrationPageReply,
  type CalibrationPageUpdate,
  type CalibrationProbeMarkerCoverage,
  type CalibrationProbeStartCheck,
  type CalibrationReferenceGuidance,
  type CalibrationTechnicalCameraReading,
  type CalibrationTechnicalSummary,
  type CalibrationVisionRecovery,
  type ReferenceObservationDebug,
  type WebPoint,
  type WorkstationScreenState,
} from '@midscene/robotics-shared/assisted-contracts';
import {
  applyHomography,
  computeHomography,
  isConvexQuad,
} from '@midscene/robotics-shared/camera/vision-geometry';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { readCalibrationMarkerCorners } from '@midscene/robotics-vision/camera/calibration-markers';
import { jpegSize } from '@midscene/robotics-vision/camera/jpeg-size';
import { agreesWithStationaryScene } from '@midscene/robotics-vision/camera/stylus-scene';
import type { CameraFrame } from '@midscene/robotics-vision/camera/types';
import {
  type BoundaryMarkerFrames,
  archiveBoundaryMarkers,
  mergeBoundaryMarkerPages,
  readBoundaryMarkerPages,
} from './boundary-marker-evidence.js';
import {
  type PostCalibrationBoundaryDiagnostics,
  buildPostCalibrationEnvelope,
  fitScreenLensPreviewPositions,
  fitVerifiedScreenLensPositions,
} from './calibration-boundary-fit.js';
import {
  type BoundaryAttempt,
  BoundaryMotionObservations,
} from './calibration-boundary-observations.js';
import {
  type BoundaryPreviewFrames,
  type BoundaryPreviews,
  adaptiveBoundaryPreviews,
} from './calibration-boundary-preview.js';
import { screenEntranceCandidates } from './calibration-entrance.js';
import {
  CalibrationRecoveryMemory,
  createCalibrationRecoveryAdvisor,
} from './calibration-recovery.js';
import {
  CalibrationTelemetry,
  runWithCalibrationTelemetry,
} from './calibration-telemetry.js';
import type { PlaygroundDevices } from './devices.js';
import { modelFailure } from './model-failure.js';
import { reviewReferenceBoundaryTip } from './reference-boundary-tip-review.js';
import type { ReferenceLandingSession } from './reference-landing.js';
import {
  logReferenceModelTrace,
  logReferenceObservation,
} from './reference-model-log.js';
import {
  type ReferenceTrackingTrial,
  markerProbeTipReader,
  readProbeStartTips,
  verifyReferenceObservation,
} from './reference-observation.js';
import { estimateVerifiedScreenCameraPose } from './twin-current-camera.js';
import {
  type ViewpointModelConfig,
  type VisionTrace,
  classifyCameraViewpoints,
  requireViewpointModel,
} from './viewpoint-classifier.js';

const terminal = (status: string) => ['completed', 'skipped'].includes(status);
const RETRY_CLEARANCE_NOTE =
  'Retry the two-camera clearance check before continuing.';
const RETRY_LANDING_NOTE =
  'Landing point unconfirmed. Retry reference positioning.';
const ENTRANCE_INSET_MM = 5;
const BOUNDARY_POSE_READ_TIMEOUT_MS = 300;

type BoundaryIssue = CalibrationBatchState['postCalibrationBoundaryIssue'];
type BoundaryFitEvidence = {
  retry?: LensFitRetry;
  views?: BoundaryPreviewFrames;
  previewPositions?: ReadonlyMap<string, readonly Vector3[]>;
};
type BoundaryPreviewResult = { previews?: BoundaryPreviews };
type BoundaryRetry = (signal: AbortSignal) => Promise<
  {
    issue: BoundaryIssue;
    diagnostics: PostCalibrationBoundaryDiagnostics;
  } & BoundaryPreviewResult
>;
type LensFitRetry = (
  signal: AbortSignal,
  diagnostics: PostCalibrationBoundaryDiagnostics,
) => Promise<ReadonlyMap<string, readonly Vector3[]>>;
type PostponedBoundaryStart = {
  batchId: string;
  pose: CartesianPose;
  sideCameraId: string;
  stopRevision: number;
};

function pendingBoundaryCamera(
  issue: BoundaryIssue,
  diagnostics: PostCalibrationBoundaryDiagnostics,
): CalibrationBatchState['postCalibrationBoundaryPendingCamera'] {
  if (issue !== 'insufficient-evidence') return;
  const needsReview = (role: 'overhead' | 'side') => {
    const result = diagnostics.cameraFit[role].boundaryResult;
    return result !== undefined && result !== 'verified';
  };
  if (needsReview('overhead') !== needsReview('side'))
    return needsReview('side') ? 'side' : 'overhead';
}

function technicalCameraReadings(
  state: CalibrationBatchState,
  diagnostics: PostCalibrationBoundaryDiagnostics,
  issue: BoundaryIssue,
  previews?: BoundaryPreviews,
): CalibrationTechnicalCameraReading[] {
  const lines = [
    ...(previews?.overhead?.lines ?? []),
    ...(previews?.side?.lines ?? []),
  ];
  return (['overhead', 'side'] as const).map((role) => {
    const fit = diagnostics.cameraFit[role];
    const attempt =
      fit.attempts
        .filter(({ positionsAccepted }) => positionsAccepted)
        .at(-1) ?? fit.attempts.at(-1);
    const holdouts = (attempt?.screenHoldouts ?? []).flatMap(({ maxError }) =>
      maxError === null ? [] : [maxError],
    );
    const verified =
      state.postCalibrationBoundary === 'verified' &&
      fit.boundaryResult === 'verified';
    const hasPreview = lines.some((line) => line.role === role);
    const maxScreenError = holdouts.length ? Math.max(...holdouts) : undefined;
    const other =
      diagnostics.cameraFit[role === 'overhead' ? 'side' : 'overhead'];
    const otherCameraBlocked =
      !fit.boundaryResult &&
      attempt?.positionsAccepted &&
      (other.boundaryResult === 'lens-fit-unavailable' ||
        other.boundaryResult === 'invalid-lens-direction');
    const reason =
      issue && issue !== 'insufficient-evidence'
        ? (diagnostics.reason ?? issue)
        : (attempt?.failure ??
          (attempt?.lensHeightRejected ? 'lens-height' : undefined) ??
          (otherCameraBlocked ? 'other-camera-pending' : undefined) ??
          fit.markerReadIssue ??
          (fit.boundaryResult !== 'verified'
            ? fit.boundaryResult
            : undefined) ??
          diagnostics.reason ??
          issue);
    return {
      role,
      status: verified ? 'verified' : hasPreview ? 'preview' : 'pending',
      reason: verified ? undefined : reason,
      cornerCount: fit.screens.reduce(
        (sum, screen) => sum + screen.cornerCount,
        0,
      ),
      expectedCornerCount: diagnostics.expectedScreenCount * 4,
      sampleCount: attempt?.probeSampleCount,
      heightSpanMm: attempt?.stylusDistribution?.middleHeightSpanMm,
      holdoutRms: attempt?.holdoutRms ?? undefined,
      maxScreenError,
      maxScreenErrorLimit:
        maxScreenError === undefined
          ? undefined
          : postCalibrationScreenLensFitLimits.maxScreenHoldoutError,
    };
  });
}

type BatchMotion = Pick<CalibrationMotionPreview, 'kind' | 'status'> & {
  from: Vector3;
  to: Vector3;
};

function overheadPoint(point: WebPoint, correction: CameraCorrection) {
  const x = (point.x * 1000) / correction.sourceWidth;
  const y = (point.y * 1000) / correction.sourceHeight;
  if (x >= 0 && x <= 1000 && y >= 0 && y <= 1000) return { x, y };
}

function overheadEntranceEdge(
  index: number,
  correction: CameraCorrection,
): [WebPoint, WebPoint] | undefined {
  const corners = pageOrderedQuad(correction.points, correction.rotation);
  if (!corners[index]) return;
  const from = overheadPoint(corners[index], correction);
  const to = overheadPoint(corners[(index + 1) % corners.length], correction);
  if (from && to) return [from, to];
}

function batchStageForAttempt(
  attempt: AssistedCalibrationState,
): CalibrationBatchState['stage'] {
  if (attempt.referenceTravel === 'approach') return 'transferring';
  if (attempt.referenceTravel === 'return') return 'sampling';
  switch (attempt.stage) {
    case 'locating-reference':
      return 'locating-reference';
    case 'collecting':
      return 'sampling';
    case 'verifying':
    case 'verification-failed':
    case 'boundary-review':
    case 'reprobing':
    case 'return-ready':
    case 'positioning-safe':
    case 'returning':
    case 'avoiding-camera':
      return 'verifying-screen';
    case 'review':
      return 'awaiting-acceptance';
  }
}

function overheadEntranceCandidates(
  tip: { x: number; y: number },
  correction: CameraCorrection,
) {
  const quad = pageOrderedQuad(correction.points, correction.rotation);
  const inset =
    Math.min(
      ...quad.map(({ x, y }, i) => {
        const next = quad[(i + 1) % quad.length];
        return Math.hypot(x - next.x, y - next.y);
      }),
    ) * 0.08;
  const pixel = {
    x: (tip.x * correction.sourceWidth) / 1000,
    y: (tip.y * correction.sourceHeight) / 1000,
  };
  return { inset, candidates: screenEntranceCandidates(pixel, quad, inset) };
}
const VISION_RECOVERY_WINDOW_MS = 60_000;
const VISION_RETRY_INTERVAL_MS = 1_000;
const withoutTimestamp = ({ at: _at, ...rest }: ReferenceObservationDebug) =>
  rest;
const isReferenceModelFailure = (error: unknown) =>
  isRobotArmError(error) &&
  error.code === 'VISION_UNAVAILABLE' &&
  typeof error.details?.modelFailure === 'string';

async function readProbeMarkerCoverage(
  jpeg: Buffer,
  fitIds: readonly number[],
  checkIds: readonly number[],
  signal: AbortSignal,
): Promise<CalibrationProbeMarkerCoverage | undefined> {
  try {
    const markers = await readCalibrationMarkerCorners(
      jpeg,
      [...fitIds, ...checkIds],
      signal,
    );
    const detected = new Set(markers.map(({ id }) => id));
    return {
      missingFitIds: fitIds.filter((id) => !detected.has(id)),
      missingCheckIds: checkIds.filter((id) => !detected.has(id)),
    };
  } catch {
    // Keep the other camera's result if this JPEG could not be decoded.
    signal.throwIfAborted();
    return undefined;
  }
}

type SharedParkingDebug = NonNullable<
  CalibrationBatchState['sharedParkingDebug']
>;
/** Original per-screen batch states and confirmations, using the shared Controller queue. */
export class CalibrationBatch {
  private plannedProbeFit?: { key: string; planes: number[] };
  private state?: CalibrationBatchState;
  private telemetry?: CalibrationTelemetry;
  private technicalCameras?: CalibrationTechnicalCameraReading[];
  private abort?: AbortController;
  private sharedParkingDebug?: SharedParkingDebug;
  private task?: Promise<void>;
  private busy = false;
  private starting = false;
  private launchRevision = 0;
  private ownsQueue = false;
  private automaticSharedParking = false;
  private safetyStop?: Promise<void>;
  private stopFailed = false;
  private stopping?: Promise<CalibrationBatchState | null>;
  private choice?: 'retry' | 'skip';
  private writes: Promise<unknown> = Promise.resolve();
  private stopRevision?: number;
  private activeAttempt?: {
    host: CalibrationHost;
    id: string;
    bootstrapPlacement?: true;
  };
  private referenceModel?: ViewpointModelConfig;
  private referenceBackupModel?: ViewpointModelConfig;
  private referenceUsingBackup = false;
  private visionRecoveryChoice?: 'extend' | 'manual';
  private referenceGuidance?: CalibrationReferenceGuidance;
  private motionPreview?: CalibrationMotionPreview;
  private postponedBoundaryPlan?: {
    version: string;
    configuration: string;
    pose: CartesianPose;
  };
  private postponedBoundaryStart?: PostponedBoundaryStart;
  private referenceCameraWitnesses?: {
    batchId: string;
    samples: (ReferenceCameraWitness & BoundaryAttempt)[];
  };
  private retainedBoundaryMotion?: {
    batchId: string;
    observations: BoundaryMotionObservations;
  };
  private boundaryRetry?: {
    batchId: string;
    controller: AbortController;
    done: Promise<void>;
  };
  /** Set once the eye-level model fails, so later screens skip the search. */
  private referenceModelFailed = false;
  private verifiedReferenceStart?: CartesianPose;
  /**
   * Set by a retry that carries the operator's own clearance confirmation, and
   * consumed by the reference search it restarts.
   */
  private operatorClearance?: {
    screenId: string;
    pose: CartesianPose;
    at: number;
  };
  private recoveryMemory?: CalibrationRecoveryMemory;
  constructor(private readonly devices: PlaygroundDevices) {}
  private getRecoveryMemory() {
    if (this.recoveryMemory) return this.recoveryMemory;
    const auditPath = controllerRuntime(this.devices.arm).auditStore?.filePath;
    this.recoveryMemory = new CalibrationRecoveryMemory(
      auditPath
        ? join(dirname(auditPath), 'calibration-recovery.jsonl')
        : undefined,
      (error) =>
        console.warn(
          `calibration recovery memory failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
    );
    void this.recoveryMemory.load();
    return this.recoveryMemory;
  }
  get active() {
    return Boolean(this.task || this.starting || this.stopping || this.busy);
  }
  private get runtime() {
    return controllerRuntime(this.devices.arm);
  }
  read() {
    if (!this.state) {
      const saved = this.runtime.profileStore.list().calibrationBatch;
      if (!saved) return null;
      this.state = structuredClone(saved);
      if (['running', 'waiting', 'stopping'].includes(this.state.status)) {
        this.state.status = 'stopped';
        this.state.revision++;
        this.state.error =
          'The service restarted. Review the screens before retrying.';
        const row = this.state.items[this.state.currentIndex];
        if (row && !terminal(row.status)) row.status = 'stopped';
      }
    }
    if (!this.active) this.restorePendingParking(this.state);
    const snapshot = structuredClone(this.state);
    if (this.parkingRetryNeedsConfirmation(snapshot))
      snapshot.parkingRetryNeedsConfirmation = true;
    if (snapshot.postCalibrationBoundaryPreviews) {
      try {
        if (
          snapshot.status !== 'completed' ||
          !snapshot.cameraId ||
          snapshot.contextVersion !== this.contextVersion(snapshot.cameraId)
        )
          snapshot.postCalibrationBoundaryPreviews = undefined;
      } catch {
        // A removed screen or camera setup cannot place these lines anymore.
        snapshot.postCalibrationBoundaryPreviews = undefined;
      }
    }
    if (
      snapshot.postCalibrationBoundary === 'pending' &&
      this.boundaryRetry?.batchId === snapshot.id &&
      !this.boundaryRetry.controller.signal.aborted
    )
      snapshot.postCalibrationBoundaryReview = 'retrying';
    if (this.sharedParkingDebug)
      snapshot.sharedParkingDebug = structuredClone(this.sharedParkingDebug);
    if (snapshot.status === 'running' && this.automaticSharedParking)
      snapshot.automaticSharedParking = true;
    if (snapshot.status === 'running' && this.motionPreview)
      snapshot.motionPreview = structuredClone(this.motionPreview);
    const guidance = this.referenceGuidance;
    if (
      guidance &&
      snapshot.items[snapshot.currentIndex]?.deviceId === guidance.screenId &&
      (snapshot.status === 'running' ||
        snapshot.status === 'waiting' ||
        (snapshot.status === 'failed' && guidance.phase === 'failed'))
    )
      snapshot.referenceGuidance = structuredClone(guidance);
    return snapshot;
  }
  phoneProgress(deviceId: string): CalibrationPageReply['batchProgress'] {
    const batch = this.state;
    if (!batch || !['running', 'waiting', 'stopping'].includes(batch.status))
      return;
    const index = batch.items.findIndex((item) => item.deviceId === deviceId);
    if (index < 0) return;
    const row = batch.items[index];
    const position = {
      screenIndex: index + 1,
      screenCount: batch.items.length,
    };
    const allFinished = batch.items.every((item) => terminal(item.status));
    if (
      allFinished &&
      (batch.stage === 'returning' ||
        batch.stage === 'checking-visibility' ||
        batch.stage === 'fitting-boundaries')
    )
      return { ...position, phase: 'batch-checks' };
    if (row.status === 'completed' && !allFinished)
      return { ...position, phase: 'screen-complete' };
    if (
      row.status === 'pending' ||
      (index > batch.currentIndex && !terminal(row.status))
    )
      return { ...position, phase: 'queued' };
    if (index === batch.currentIndex && !terminal(row.status)) {
      if (batch.stage === 'locating-reference')
        return { ...position, phase: 'reference' };
      if (batch.stage === 'transferring')
        return { ...position, phase: 'transfer' };
    }
  }
  private restorePendingParking(state: CalibrationBatchState) {
    const { cameraId } = state;
    const row = state.items[state.currentIndex];
    if (
      state.status !== 'stopped' ||
      !state.usesSharedSafePosition ||
      state.sharedSafePositionVerified ||
      state.transfer ||
      !cameraId ||
      row?.status !== 'stopped' ||
      row.calibrationProfileId ||
      !row.runIds.length ||
      !state.items.every(
        (item) => item === row || item.status === 'completed',
      ) ||
      !this.cameraSetups(cameraId).length
    )
      return;

    const selection = this.selection(cameraId);
    if (
      selection.robotProfileId !== state.robotProfileId ||
      selection.toolProfileId !== state.toolProfileId
    )
      return;
    const store = this.runtime.profileStore;
    const teaching = store.installationTeaching(selection);
    if (!teaching) return;
    const tool = store.getTool(selection.toolProfileId);
    const robot = store.getRobot(selection.robotProfileId);
    const minimumTravelTipZMm = contactPoint(
      teaching.referencePose,
      tool.offsetMm,
    ).z;
    const { sessions } = store.list();
    const entries = this.entries(cameraId);
    if (entries.length !== state.items.length) return;
    const byDevice = new Map(entries.map((entry) => [entry.target.id, entry]));
    const profilesCurrent = state.items.every((item) => {
      const entry = byDevice.get(item.deviceId);
      const calibration = entry?.calibration;
      const screen = entry?.screen;
      if (
        !calibration ||
        !screen ||
        calibration.pendingParkingBatchId !== state.id ||
        (item !== row && item.calibrationProfileId !== calibration.id)
      )
        return false;
      const key = verificationContextKey({
        installationTeaching: teaching,
        minimumTravelTipZMm,
        robot,
        tool,
        screen,
      });
      return sessions?.some(
        (session) =>
          session.status === 'completed' &&
          session.auto?.deferParkingBatchId === state.id &&
          session.candidate?.id === calibration.id &&
          session.context?.connectionIdentity === robot.connectionIdentity &&
          session.context.verificationKey === key,
      );
    });
    if (!profilesCurrent) return;

    // Acceptance can reach disk before the queue sees the result. Rebuild only
    // the parking checkpoint; the normal command still validates and moves it.
    state.contextVersion = this.contextVersion(cameraId);
    state.revision++;
    row.status = 'completed';
    row.calibrationProfileId = byDevice.get(row.deviceId)!.calibration!.id;
    row.note = row.error;
    row.error = undefined;
  }
  private update(work: () => void) {
    work();
    this.syncTechnicalStage();
    const state = this.state!;
    if (this.telemetry) {
      const logos = state.items.flatMap(({ logoDetails, screenId }) =>
        logoDetails ? [{ ...logoDetails, screenId }] : [],
      );
      state.technicalSummary = {
        ...this.telemetry.snapshot(),
        cameras: this.technicalCameras,
        ...(logos.length && { logos }),
      };
    }
    state.revision++;
    const snapshot = structuredClone(state);
    this.writes = this.writes.then(() =>
      this.runtime.profileStore.saveCalibrationBatch(snapshot),
    );
    return this.writes;
  }

  private startTelemetry(previous?: CalibrationTechnicalSummary) {
    const telemetry = new CalibrationTelemetry(previous);
    if (this.referenceModel)
      telemetry.registerModel(this.referenceModel, 'primary');
    if (this.referenceBackupModel)
      telemetry.registerModel(this.referenceBackupModel, 'backup');
    this.telemetry = telemetry;
    this.technicalCameras = previous?.cameras;
  }

  private syncTechnicalStage() {
    const state = this.state!;
    const telemetry = this.telemetry;
    if (!telemetry || !state.stage) return;
    if (['completed', 'failed', 'stopped'].includes(state.status)) {
      telemetry.finish();
      return;
    }
    const common =
      state.stage === 'returning' ||
      state.stage === 'checking-visibility' ||
      state.stage === 'fitting-boundaries';
    const row = state.items[state.currentIndex];
    telemetry.transition(
      state.status === 'waiting' ? 'waiting' : state.stage,
      common || row?.status === 'pending' ? undefined : row?.screenId,
    );
  }

  private setStage(
    stage: NonNullable<CalibrationBatchState['stage']>,
    reset = false,
  ) {
    const state = this.state!;
    if (!reset && state.stage === stage) return;
    state.stage = stage;
    state.phaseStartedAt = Date.now();
    this.syncTechnicalStage();
  }

  private motionPreviewPublisher(cameraId: string) {
    let project: ((point: Vector3) => WebPoint | undefined) | undefined;
    let initialized = false;
    return (motion?: BatchMotion) => {
      if (!motion) {
        this.motionPreview = undefined;
        return;
      }
      const heightChangeMm = motion.to.z - motion.from.z;
      const horizontalMm = Math.hypot(
        motion.from.x - motion.to.x,
        motion.from.y - motion.to.y,
      );
      const vertical = horizontalMm <= 0.1 && Math.abs(heightChangeMm) > 0.05;
      const preview: CalibrationMotionPreview = {
        kind:
          vertical && motion.kind === 'sample'
            ? heightChangeMm > 0
              ? 'lift'
              : 'lower'
            : motion.kind,
        status: motion.status,
      };
      if (vertical && (preview.kind === 'lift' || preview.kind === 'lower'))
        preview.heightChangeMm = heightChangeMm;
      if (Math.abs(heightChangeMm) <= 0.5 && horizontalMm > 0.1) {
        try {
          if (!initialized) {
            initialized = true;
            for (const { target, calibration, screen } of this.entries(
              cameraId,
            )) {
              const correction = this.devices.entries
                .get(target.id)
                ?.camera.getCorrection();
              const world =
                calibration && screen && calibrationQuad(calibration, screen);
              if (!correction || !world || !isConvexQuad(world)) continue;
              const image = pageOrderedQuad(
                correction.points,
                correction.rotation,
              );
              if (!isConvexQuad(image)) continue;
              const planeToImage = computeHomography([...world], [...image]);
              // The drawing is the route on the measured work plane. Height-only
              // motion has no justified image coordinates in this projection.
              project = (point) =>
                overheadPoint(applyHomography(planeToImage, point), correction);
              break;
            }
          }
          const from = project?.(motion.from);
          const to = project?.(motion.to);
          if (from && to) preview.overhead = { from, to };
        } catch {
          // Geometric telemetry must never block motion.
        }
      }
      this.motionPreview = preview;
    };
  }
  private cameraSetups(cameraId: string) {
    const { calibrationSetups, screenTargets } =
      this.runtime.profileStore.list();
    return (calibrationSetups ?? []).filter(
      (setup) =>
        setup.cameraId === cameraId &&
        !screenTargets?.some(
          (target) => target.id === setup.deviceId && target.archived,
        ),
    );
  }
  private sharedTool() {
    const { profileStore, id, connectionIdentity } = this.runtime;
    return profileStore.sharedCalibrationTool(id, connectionIdentity);
  }
  private selection(cameraId: string, requireSharedTool = false) {
    const setups = this.cameraSetups(cameraId);
    const input = setups.find((s) => s.deviceId === cameraId) ?? setups.at(-1);
    const shared = this.sharedTool();
    if (shared) return { ...input, ...shared, cameraId };
    if (input && !requireSharedTool) return input;
    throw new RobotArmError(
      'SETUP_REQUIRED',
      'Save tool configuration first',
      409,
    );
  }
  private contextVersion(cameraId: string) {
    const input = this.selection(cameraId);
    const store = this.runtime.profileStore;
    return createHash('sha256')
      .update(
        semanticJson([
          input,
          store.getRobot(input.robotProfileId).geometryRevision,
          store.getTool(input.toolProfileId),
          store.installationTeaching(input)?.id,
          this.entries(cameraId).map((entry) => [
            entry.target.id,
            entry.target.name,
            entry.binding,
            entry.calibration,
            entry.screen,
            this.devices.entries.get(entry.target.id)?.camera.getCorrection(),
          ]),
        ]),
      )
      .digest('hex');
  }
  transferContext(from: string, to: string): CalibrationBatchState | undefined {
    const batch = this.runtime.profileStore.list().calibrationBatch;
    if (
      this.active ||
      batch?.status !== 'completed' ||
      !batch.cameraId ||
      !batch.contextVersion ||
      ![from, to].every((id) =>
        batch.items.some(
          (item) =>
            item.status === 'completed' && item.calibrationProfileId === id,
        ),
      )
    )
      return undefined;
    // Missing setup or a changed camera/geometry invalidates the saved corridor.
    try {
      if (this.contextVersion(batch.cameraId) === batch.contextVersion)
        return batch;
    } catch (error) {
      if (!(error instanceof RobotArmError) || error.code !== 'SETUP_REQUIRED')
        throw error;
    }
  }
  private assertNoScreenCalibration() {
    if (this.devices.hasActiveScreenCalibration)
      throw new RobotArmError(
        'BUSY',
        'Finish the current screen calibration before running a batch',
        409,
      );
  }
  private async assertResumeContext(reconfirmParking = false) {
    this.assertNoScreenCalibration();
    const state = this.state!;
    if (!reconfirmParking) this.confirmedPostponedStart(state);
    this.selection(state.cameraId!, true);
    await this.assertPerspectives(state.cameraId!);
    if (
      !state.contextVersion ||
      state.contextVersion !== this.contextVersion(state.cameraId!)
    )
      throw new RobotArmError(
        'STALE_CONTEXT',
        'Review the calibration plan again before starting.',
        409,
      );
    const toolProfileId =
      state.toolProfileId ?? this.selection(state.cameraId!).toolProfileId;
    const pose = await this.runtime.assertCalibrationMotionReady(toolProfileId);
    if (state.transfer) {
      const tip = contactPoint(
        pose,
        this.runtime.profileStore.getTool(toolProfileId).offsetMm,
      );
      const box = state.transfer.corridor;
      if (
        tip.x < box.minX ||
        tip.x > box.maxX ||
        tip.y < box.minY ||
        tip.y > box.maxY
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Review the calibration plan again before starting.',
          409,
        );
    }
    return pose;
  }

  private parkingRetryNeedsConfirmation(state: CalibrationBatchState) {
    return (
      state.postponeBoundary === true &&
      state.usesSharedSafePosition === true &&
      Boolean(state.cameraId && state.robotProfileId && state.toolProfileId) &&
      ['failed', 'stopped'].includes(state.status) &&
      this.postponedBoundaryStart?.batchId !== state.id &&
      state.items.length > 0 &&
      state.items.every(
        ({ status, calibrationProfileId }) =>
          status === 'completed' && Boolean(calibrationProfileId),
      )
    );
  }

  private async parkingRetryStart(
    state: CalibrationBatchState,
  ): Promise<PostponedBoundaryStart> {
    const stopRevision = this.runtime.stopRevision;
    const cameraId = state.cameraId!;
    const side = await this.devices.dualCameraScreens.sideCamera(cameraId);
    if (
      !side ||
      (state.postCalibrationSideCameraId &&
        side.id !== state.postCalibrationSideCameraId)
    )
      throw new RobotArmError(
        'VISION_UNAVAILABLE',
        'Restore the eye-level camera assignment before resuming parking.',
        409,
      );
    const pose = await this.assertResumeContext(true);
    const entries = this.entries(cameraId);
    if (
      entries.length !== state.items.length ||
      !state.items.every((row) =>
        entries.some(
          ({ target, calibration }) =>
            target.id === row.deviceId &&
            calibration?.id === row.calibrationProfileId &&
            calibrationAccepted(calibration, state.id),
        ),
      )
    )
      throw new RobotArmError(
        'STALE_CONTEXT',
        'The screen group changed during shared parking.',
        409,
      );
    this.runtime.assertStopRevision(stopRevision);
    return { batchId: state.id, pose, sideCameraId: side.id, stopRevision };
  }

  private confirmedPostponedStart(state: CalibrationBatchState) {
    if (!state.postponeBoundary) return;
    const start = this.postponedBoundaryStart;
    if (
      start?.batchId !== state.id ||
      start.stopRevision !== this.runtime.stopRevision
    )
      throw new RobotArmError(
        'CONFIRMATION_REQUIRED',
        'Review and confirm a new batch after the robot stops or restarts.',
        409,
      );
    return start;
  }
  private boundaryObservationContext(cameraId: string) {
    const { robotProfileId, toolProfileId } = this.selection(cameraId);
    const store = this.runtime.profileStore;
    return semanticJson({
      cameraId,
      robotProfileId,
      toolProfileId,
      robotRevision: store.getRobot(robotProfileId).geometryRevision,
      toolRevision: store.getTool(toolProfileId).geometryRevision,
      screens: this.mappedTargets(cameraId)
        .map(({ id }) => ({
          id,
          mapping: store.calibrationMapping(id)?.mapping.vision.fingerprint,
          correction: this.devices.entries.get(id)?.camera.getCorrection(),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  private boundaryMotionCollector(
    state: CalibrationBatchState,
    signal: AbortSignal,
  ) {
    const start = this.postponedBoundaryStart;
    const cameraId = state.cameraId;
    if (!state.postponeBoundary || !cameraId || start?.batchId !== state.id)
      return;
    const { sideCameraId } = start;
    const owner = `batch-motion-evidence:${state.id}:${randomUUID()}`;
    if (this.retainedBoundaryMotion?.batchId !== state.id)
      this.retainedBoundaryMotion = {
        batchId: state.id,
        observations: new BoundaryMotionObservations(),
      };
    const { observations } = this.retainedBoundaryMotion;
    let pending: Promise<void> | undefined;
    let sideCamera: CameraSession | undefined;
    let pendingPose: Promise<CartesianPose | undefined> | undefined;
    let closed = false;
    return {
      observations,
      warmUp: () => {
        if (pending || sideCamera || closed || signal.aborted) return;
        pending = this.devices.cameras
          .acquire(sideCameraId, owner)
          .then(async (camera) => {
            if (closed || signal.aborted) {
              await this.devices.cameras.release(sideCameraId, owner);
              return;
            }
            sideCamera = camera;
          })
          .catch(() => {
            pending = undefined;
          });
      },
      observe: async (
        pose: CartesianPose,
        operationSignal: AbortSignal,
        phase: Parameters<BoundaryPoseObserver>[2],
        attempt?: BoundaryAttempt,
      ) => {
        const side = sideCamera;
        const deviceId = attempt?.deviceId ?? state.items[0]?.deviceId;
        const overhead = deviceId && this.devices.entries.get(deviceId)?.camera;
        if (phase === 'touch' || !side || !overhead) return;
        const current = () =>
          !closed &&
          !signal.aborted &&
          !operationSignal.aborted &&
          this.state === state &&
          this.runtime.stopRevision === start.stopRevision &&
          (!attempt || this.activeAttempt?.id === attempt.attemptId);
        if (!current()) return;
        try {
          const context = this.boundaryObservationContext(cameraId);
          const { toolProfileId } = this.selection(cameraId);
          return await observations.capture({
            phase,
            attempt,
            pose,
            offsetMm: this.runtime.profileStore.getTool(toolProfileId).offsetMm,
            overhead,
            side,
            context,
            current: () =>
              current() &&
              this.boundaryObservationContext(cameraId) === context,
            readStationaryPose: async () => {
              if (pendingPose) return;
              pendingPose = this.runtime
                .state(toolProfileId, { fresh: true })
                .then(({ state: arm, recoveryRequired }) => {
                  if (
                    arm.connected &&
                    !recoveryRequired &&
                    !arm.moving &&
                    !arm.dragMode &&
                    !arm.status?.quality.stale &&
                    !arm.faults.length
                  )
                    return arm.pose;
                })
                .catch(() => undefined)
                .finally(() => {
                  pendingPose = undefined;
                });
              return Promise.race([
                pendingPose,
                delay(BOUNDARY_POSE_READ_TIMEOUT_MS, undefined, {
                  signal: operationSignal,
                  ref: false,
                }).catch(() => undefined),
              ]);
            },
            signal: operationSignal,
          });
        } catch {
          // Optional evidence must not interrupt the motion already authorized.
        }
      },
      close: async () => {
        closed = true;
        if (sideCamera)
          await this.devices.cameras
            .release(sideCameraId, owner)
            .catch(() => undefined);
      },
    };
  }
  private async assertPerspectives(cameraId: string) {
    for (const target of this.devices
      .screens()
      .filter((s) => s.cameraId === cameraId)) {
      const camera = this.devices.entries.get(target.id)?.camera;
      if (camera?.getCorrection()) await camera.assertPerspectiveCurrent();
    }
  }
  private mappedTargets(cameraId: string) {
    return this.devices
      .screens()
      .filter(
        (t) =>
          t.cameraId === cameraId &&
          this.devices.entries.get(t.id)?.camera.getCorrection(),
      );
  }
  private entries(cameraId: string) {
    const data = this.runtime.profileStore.list();
    const input = this.selection(cameraId);
    return this.mappedTargets(cameraId).map((target) => {
      const binding = data.devices?.find((d) => d.deviceId === target.id);
      const c =
        binding &&
        data.calibrations.find((c) => c.id === binding.calibrationProfileId);
      const screen =
        binding && data.screens.find((s) => s.id === binding.screenProfileId);
      const savedCalibration =
        c &&
        screen &&
        binding &&
        calibrationAccepted(c, c.pendingParkingBatchId) &&
        c.robotProfileId === input.robotProfileId &&
        c.toolProfileId === input.toolProfileId &&
        c.robotGeometryRevision ===
          this.runtime.profileStore.getRobot(input.robotProfileId)
            .geometryRevision &&
        c.toolGeometryRevision ===
          this.runtime.profileStore.getTool(input.toolProfileId)
            .geometryRevision &&
        c.screenGeometryRevision === screen.geometryRevision
          ? c
          : undefined;
      const calibration =
        savedCalibration &&
        this.devices.entries
          .get(target.id)!
          .camera.isBindingCurrent(binding!.vision)
          ? savedCalibration
          : undefined;
      const cameraMappingChanged =
        !calibration && calibrationAccepted(savedCalibration);
      return { target, binding, calibration, screen, cameraMappingChanged };
    });
  }
  private estimates(cameraId: string) {
    const entries = this.entries(cameraId);
    const sources: ScreenPlaneSource[] = entries.flatMap((e) => {
      const profile = this.devices.entries
        .get(e.target.id)
        ?.camera.getCorrection();
      const robot =
        e.calibration && e.screen && calibrationQuad(e.calibration, e.screen);
      return profile && robot
        ? [{ image: pageOrderedQuad(profile.points, profile.rotation), robot }]
        : [];
    });
    return new Map(
      entries.flatMap((e) => {
        const profile = this.devices.entries
          .get(e.target.id)
          ?.camera.getCorrection();
        const estimate =
          profile &&
          estimateScreenPlane(
            sources,
            pageOrderedQuad(profile.points, profile.rotation),
          );
        return estimate ? [[e.target.id, estimate] as const] : [];
      }),
    );
  }
  private savedSharedPosition(cameraId: string) {
    const previous =
      this.state ?? this.runtime.profileStore.list().calibrationBatch;
    if (
      previous?.sharedSafePosition &&
      previous.contextVersion === this.contextVersion(cameraId)
    )
      return previous.sharedSafePosition;
    const entries = this.entries(cameraId);
    const pose = entries[0]?.calibration?.observationPose;
    if (
      entries.length < 2 ||
      !pose ||
      !entries.every(
        ({ calibration }) =>
          calibration &&
          calibrationAccepted(calibration) &&
          semanticJson(calibration.observationPose) === semanticJson(pose),
      )
    )
      return undefined;
    const points = entries.flatMap(
      ({ calibration, screen }) =>
        (calibration && screen && calibrationQuad(calibration, screen)) || [],
    );
    const tool = this.runtime.profileStore.getTool(
      this.selection(cameraId).toolProfileId,
    );
    return points.length === entries.length * 4 &&
      !insideCameraParkingFootprint(contactPoint(pose, tool.offsetMm), points)
      ? pose
      : undefined;
  }
  private async visibilityInputs(
    cameraId: string,
    check: () => void,
    resumePages = false,
  ) {
    await this.assertPerspectives(cameraId);
    check();
    const targets = this.mappedTargets(cameraId);
    const phones = await Promise.all(
      targets.map(async (target) => {
        const entry = this.devices.entries.get(target.id)!;
        const host = await this.devices.ensureHost(target.id);
        if (resumePages && host.service.phoneStatus().state !== 'connected') {
          await this.devices.markerCalibration.resumeBoundPage(host);
          const deadline = performance.now() + 3000;
          while (
            host.service.phoneStatus().state !== 'connected' &&
            performance.now() < deadline
          ) {
            check();
            await delay(50);
          }
        }
        const correction = entry.camera.getCorrection();
        if (!correction)
          throw new RobotArmError(
            'VISIBILITY_UNAVAILABLE',
            'A screen mapping is required for visibility verification.',
            409,
          );
        return {
          id: target.id,
          name: target.name,
          points: pageOrderedQuad(correction.points, correction.rotation),
          sourceWidth: correction.sourceWidth,
          sourceHeight: correction.sourceHeight,
          correctionKey: semanticJson(correction),
          show: host.service.showVisibilityProbe.bind(host.service),
          observation: (id: string) => host.service.visibilityObservation(id),
          clear: (id: string) => host.service.clearVisibilityProbe(id),
        };
      }),
    );
    const camera = this.devices.entries.get(targets[0]?.id)?.camera;
    if (!camera)
      throw new RobotArmError(
        'VISIBILITY_UNAVAILABLE',
        'A camera is required for visibility verification.',
        409,
      );
    return {
      phones,
      frame: () => camera.rawFrame(),
      withReducedExposure: camera.withReducedVisibilityExposure?.bind(camera),
      check: () => {
        check();
        if (
          semanticJson(
            this.mappedTargets(cameraId).map((target) => target.id),
          ) !== semanticJson(targets.map((target) => target.id)) ||
          phones.some(
            (phone) =>
              semanticJson(
                this.devices.entries.get(phone.id)?.camera.getCorrection(),
              ) !== phone.correctionKey,
          )
        )
          throw new RobotArmError(
            'VISION_BINDING_CHANGED',
            'The screen group changed during visibility verification.',
            409,
          );
      },
    };
  }
  private async findSharedParking(
    state: CalibrationBatchState,
    signal: AbortSignal,
    options: {
      last?: CalibrationProfile;
      operatorConfirmedParking?: boolean;
      debug?: SharedParkingDebug;
      recheck?: boolean;
      onBoundaryPose?: BoundaryPoseObserver;
      onVisibility?(
        evidence: NonNullable<
          CalibrationBatchState['sharedParkingFailureVisibility']
        >,
      ): void;
    },
  ) {
    const { last, operatorConfirmedParking, debug, recheck, onVisibility } =
      options;
    await this.assertPerspectives(state.cameraId!);
    this.check(signal);
    const selection = this.selection(state.cameraId!);
    const store = this.runtime.profileStore;
    const entries = this.entries(state.cameraId!);
    const profiles = entries.flatMap(({ calibration }) =>
      calibration && calibrationAccepted(calibration, state.id)
        ? [calibration]
        : [],
    );
    const sourceId =
      last?.id ??
      (debug
        ? [...state.items].reverse().find((item) => item.status === 'completed')
            ?.calibrationProfileId
        : undefined);
    const source =
      profiles.find((profile) => profile.id === sourceId) ??
      profiles[0] ??
      last;
    if (!source)
      throw new RobotArmError(
        'CALIBRATION_REQUIRED',
        'A calibrated screen is required for shared parking.',
        409,
      );
    const estimates = this.estimates(state.cameraId!);
    const allMeasured = state.items.every(
      ({ status }) => status === 'completed',
    );
    if (!state.postponeBoundary)
      await this.refineInstallationEnvelope(
        state.cameraId!,
        selection,
        estimates,
        () => this.check(signal),
        !debug && !operatorConfirmedParking && allMeasured ? signal : undefined,
      );
    const otherScreens = entries.filter(
      ({ calibration }) => calibration?.id !== source.id,
    );
    const measuredObstacles = otherScreens.flatMap(
      ({ calibration, screen }) => {
        const quad =
          calibration && screen && calibrationQuad(calibration, screen);
        return quad ? [quad] : [];
      },
    );
    const estimatedObstacles = otherScreens.flatMap(
      ({ target, calibration }) => {
        const quad = !calibration && estimates.get(target.id)?.quad;
        return quad ? [estimatedScreenExclusion(quad)] : [];
      },
    );
    const obstacles = [...measuredObstacles, ...estimatedObstacles];
    const contextVersion = this.contextVersion(state.cameraId!);
    if (contextVersion !== state.contextVersion)
      throw new RobotArmError(
        'STALE_CONTEXT',
        'The screen group changed during shared parking.',
        409,
      );
    const guard = () => {
      this.check(signal);
      if (this.contextVersion(state.cameraId!) !== contextVersion)
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The screen group changed during shared parking.',
          409,
        );
    };
    guard();
    const confirmedCorridor = state.transfer?.corridorConfirmed
      ? state.transfer
      : undefined;
    const publishMotion =
      !debug && this.motionPreviewPublisher(state.cameraId!);
    const parked = await this.runtime.parkScreenGroup(
      source,
      source.id,
      {
        obstacles,
        estimatedObstacles,
        complete: obstacles.length === otherScreens.length,
        preferLateralSide: true,
        corridor: confirmedCorridor?.corridor,
        corridorTravelTipZMm: confirmedCorridor?.travelTipZMm,
      },
      knownScreenTravelHeight(store.list(), selection),
      async (signal, assertStationary) => {
        const { phones, frame, check, withReducedExposure } =
          await this.visibilityInputs(state.cameraId!, () =>
            this.check(signal),
          );
        const evidence = await verifyScreenVisibility(
          phones,
          frame,
          signal,
          check,
          {
            sharedParking: true,
            retainMasks: Boolean(debug),
            withReducedExposure,
            assertStationary,
          },
        );
        if (debug) debug.visibility = evidence;
        onVisibility?.(evidence);
        return evidence;
      },
      guard,
      async () => {
        const { phones, check } = await this.visibilityInputs(
          state.cameraId!,
          () => this.check(signal),
          Boolean(debug),
        );
        await confirmVisibilityPages(phones, signal, check);
      },
      {
        operatorConfirmed: operatorConfirmedParking,
        debug: Boolean(debug),
        contextVersion,
        recheck: recheck
          ? {
              savedVerifiedPose: state.sharedSafePositionVerified
                ? state.sharedSafePosition
                : undefined,
            }
          : undefined,
        clearanceProfileIds: profiles.map(({ id }) => id),
        onBoundaryPose:
          state.postponeBoundary &&
          allMeasured &&
          !debug &&
          !recheck &&
          !operatorConfirmedParking
            ? options.onBoundaryPose
            : undefined,
        ...(publishMotion && {
          onMotionPreview: (motion) => {
            if (motion) this.setStage('returning');
            publishMotion(motion);
          },
          onVisibilityCheck: () => {
            publishMotion();
            this.setStage('checking-visibility');
          },
        }),
        postponeBoundaryBatchId:
          state.postponeBoundary &&
          allMeasured &&
          !debug &&
          !recheck &&
          !operatorConfirmedParking
            ? state.id
            : undefined,
      },
    );
    return { parked, profiles, source, guard };
  }

  private async fitPostCalibrationBoundary(
    batch: CalibrationBatchState,
    signal: AbortSignal,
    diagnostics: PostCalibrationBoundaryDiagnostics,
    motionObservations?: BoundaryMotionObservations,
    deferred?: { retry?: BoundaryRetry } & BoundaryPreviewResult,
  ): Promise<BoundaryIssue> {
    const reject = (
      issue: NonNullable<BoundaryIssue>,
      reason: string,
      record = diagnostics,
    ) => {
      record.reason = reason;
      return issue;
    };
    const start = this.confirmedPostponedStart(batch);
    if (!start || batch.items.some(({ status }) => status !== 'completed'))
      return reject('insufficient-evidence', 'incomplete-batch');
    const cameraId = batch.cameraId!;
    diagnostics.cameraFit.side.cameraId = start.sideCameraId;
    const store = this.runtime.profileStore;
    const { robotProfileId, toolProfileId } = this.selection(cameraId);
    const scope = { robotProfileId, toolProfileId, cameraId };
    const previous = store.installationEnvelope(scope);
    const entries = this.entries(cameraId);
    const expectedContext = batch.contextVersion;
    const checkContext = (operationSignal: AbortSignal) => {
      this.check(operationSignal);
      const current = store.installationEnvelope(scope);
      if (
        this.state !== batch ||
        this.contextVersion(cameraId) !== expectedContext ||
        current?.id !== previous?.id ||
        current?.fingerprint !== previous?.fingerprint
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The camera settings or screen mapping changed',
          409,
        );
    };
    const guard = () => checkContext(signal);
    if (entries.length !== batch.items.length)
      return reject('context-changed', 'screen-count-changed');
    const mappedTargets = new Set(entries.map(({ target }) => target.id));
    if (
      store
        .list()
        .screenTargets?.some(
          (target) =>
            target.cameraId === cameraId &&
            !target.pending &&
            !target.archived &&
            !mappedTargets.has(target.id),
        )
    )
      return reject('context-changed', 'unmapped-screen');
    const measured = entries.flatMap(
      ({ target, binding, calibration, screen }) => {
        const fingerprint = store.calibrationMapping(target.id)?.mapping.vision
          .fingerprint;
        const width = screen?.physicalWidthMm;
        const height = screen?.physicalHeightMm;
        if (
          calibration?.geometryFrame !== 'screen' ||
          !fingerprint ||
          fingerprint !== binding?.vision.fingerprint ||
          !width ||
          !height ||
          !batch.items.some(
            (item) =>
              item.deviceId === target.id &&
              item.calibrationProfileId === calibration.id,
          )
        )
          return [];
        const glass = { ...calibration, surface: undefined };
        const quad = [
          { x: 0, y: 0 },
          { x: width, y: 0 },
          { x: width, y: height },
          { x: 0, y: height },
        ].map((corner) => screenContactMm(glass, corner));
        return [{ id: target.id, fingerprint, quad }];
      },
    );
    diagnostics.measuredScreenCount = measured.length;
    if (measured.length !== entries.length || measured.length < 2)
      return reject('insufficient-evidence', 'measured-screen-geometry');
    const quads = measured.map(({ quad }) => quad);
    const pending: BoundaryFitEvidence = {};

    const publish = async (
      positions: ReadonlyMap<string, readonly Vector3[]>,
      record: PostCalibrationBoundaryDiagnostics,
      check: () => void,
      result: BoundaryPreviewResult,
      recheckScene?: () => Promise<boolean>,
    ): Promise<BoundaryIssue> => {
      check();
      const bothLensesFitted = Boolean(
        positions.get(cameraId)?.length &&
          positions.get(start.sideCameraId)?.length,
      );
      if (bothLensesFitted) record.phase = 'envelope';
      const tool = store.getTool(toolProfileId);
      const envelope = buildPostCalibrationEnvelope(
        {
          ...scope,
          id: previous?.id ?? randomUUID(),
          derivedAt: new Date().toISOString(),
          robotGeometryRevision:
            store.getRobot(robotProfileId).geometryRevision,
          toolGeometryRevision: tool.geometryRevision,
          screenIds: measured.map(({ id }) => id),
          screenMappingFingerprints: Object.fromEntries(
            measured.map(({ id, fingerprint }) => [id, fingerprint]),
          ),
        },
        start.sideCameraId,
        quads,
        positions,
        record.cameraFit,
      );
      const unverified = () =>
        reject(
          'insufficient-evidence',
          record.reason ??
            (bothLensesFitted ? 'envelope-unverified' : 'lens-fit-unverified'),
          record,
        );
      if (!envelope && !pending.views) return unverified();
      if (envelope) record.phase = 'perspectives';
      await this.assertPerspectives(cameraId);
      if (recheckScene && !(await recheckScene()))
        return reject(
          'context-changed',
          'camera-scene-changed-during-retry',
          record,
        );
      check();
      if (pending.views) {
        const previewPositions = pending.previewPositions?.size
          ? new Map([...positions, ...pending.previewPositions])
          : positions;
        result.previews = adaptiveBoundaryPreviews(
          pending.views,
          quads.flat(),
          previewPositions,
          record,
        );
      }
      if (!envelope) return unverified();
      record.phase = 'parking-validation';
      const { state } = await this.runtime.state(toolProfileId, {
        fresh: true,
      });
      if (
        this.runtime.current()?.status === 'running' ||
        !state.connected ||
        state.moving ||
        state.dragMode ||
        state.status?.quality.stale ||
        state.faults.length ||
        !state.pose
      )
        return reject('context-changed', 'robot-state', record);
      const parked = batch.sharedSafePosition;
      if (
        recheckScene &&
        (!parked ||
          distance(state.pose.positionMm, parked.positionMm) > 0.3 ||
          quaternionDistance(state.pose.orientation, parked.orientation) > 0.01)
      )
        return reject(
          'context-changed',
          'parking-pose-changed-during-retry',
          record,
        );
      if (
        !(
          boundaryExcessMm(
            contactPoint(state.pose, tool.offsetMm),
            envelope.boundaries,
          ) <= 0
        )
      )
        return reject('context-changed', 'parking-outside-envelope', record);
      check();
      record.phase = 'persistence';
      await store.saveInstallationEnvelope(envelope, undefined, check);
      if (this.state === batch)
        await this.update(() => {
          batch.postCalibrationBoundary = 'verified';
          batch.postCalibrationBoundaryIssue = undefined;
          batch.postCalibrationBoundaryPendingCamera = undefined;
        });
      record.phase = 'completed';
      return undefined;
    };

    diagnostics.phase = 'camera-frames';
    const owner = `batch-boundary:${batch.id}`;
    const sideSession = await this.devices.cameras
      .acquire(start.sideCameraId, owner)
      .catch(() => undefined);
    if (!sideSession)
      return reject('camera-unavailable', 'side-camera-acquisition');
    try {
      const overheadStream = this.devices.entries.get(entries[0].target.id)
        ?.camera.stream;
      const [overheadFrame, sideFrame] = await Promise.all([
        overheadStream
          ?.getFrame({ fresh: true, timeoutMs: 1500 })
          .catch(() => undefined),
        sideSession.stream
          .getFrame({ fresh: true, timeoutMs: 1500 })
          .catch(() => undefined),
      ]);
      guard();
      if (!sideFrame?.capture || !overheadFrame?.capture)
        return reject(
          'camera-unavailable',
          !sideFrame?.capture ? 'side-frame-missing' : 'overhead-frame-missing',
        );
      if (
        sideFrame.capture.deviceId !== start.sideCameraId ||
        overheadFrame.capture.deviceId !== cameraId
      )
        return reject('context-changed', 'frame-camera-changed');
      guard();
      diagnostics.phase = 'lens-fit';
      const positions = await this.boundaryLensPositions(scope, entries, {
        envelope: previous,
        signal,
        sideSession,
        diagnostics,
        motionObservations,
        pending,
      });
      if (!positions)
        return reject(
          'insufficient-evidence',
          diagnostics.reason ?? 'lens-observations-unavailable',
        );
      const issue = await publish(
        positions,
        diagnostics,
        guard,
        deferred ?? {},
      );
      const retry = pending.retry;
      if (issue === 'insufficient-evidence' && deferred && retry) {
        deferred.retry = async (retrySignal) => {
          const check = () => {
            checkContext(retrySignal);
            if (
              batch.status !== 'completed' ||
              this.active ||
              this.runtime.current()?.status === 'running'
            )
              throw new RobotArmError(
                'STALE_CONTEXT',
                'The calibration setup is in use.',
                409,
              );
          };
          check();
          const record = structuredClone(diagnostics);
          record.reason = undefined;
          record.phase = 'lens-fit';
          const retried = await retry(retrySignal, record);
          check();
          const preview: BoundaryPreviewResult = {};
          const issue = await publish(retried, record, check, preview, () =>
            this.matchesBoundaryRetryScene(
              start.sideCameraId,
              entries[0].target.id,
              [overheadFrame, sideFrame],
              retrySignal,
            ),
          );
          return { issue, diagnostics: record, ...preview };
        };
      }
      return issue;
    } finally {
      await this.devices.cameras.release(start.sideCameraId, owner);
    }
  }

  private async matchesBoundaryRetryScene(
    sideCameraId: string,
    screenId: string,
    baseline: readonly [CameraFrame, CameraFrame],
    signal: AbortSignal,
  ) {
    if (Math.abs(baseline[0].capturedAt - baseline[1].capturedAt) > 300)
      return false;
    signal.throwIfAborted();
    const overhead = this.devices.entries.get(screenId)?.camera.stream;
    if (!overhead) return false;
    const owner = `batch-boundary-review:${randomUUID()}`;
    const side = await this.devices.cameras
      .acquire(sideCameraId, owner)
      .catch(() => undefined);
    if (!side) return false;
    try {
      const frames = await Promise.all([
        overhead.getFrame({ fresh: true, timeoutMs: 1200 }),
        side.stream.getFrame({ fresh: true, timeoutMs: 1200 }),
      ]).catch(() => undefined);
      signal.throwIfAborted();
      if (
        !frames ||
        Math.abs(frames[0].capturedAt - frames[1].capturedAt) > 300 ||
        frames.some(
          (frame, index) =>
            frame.capturedAt <= baseline[index].capturedAt ||
            semanticJson(frame.capture) !==
              semanticJson(baseline[index].capture),
        )
      )
        return false;
      const same = await Promise.all(
        frames.map((frame, index) =>
          agreesWithStationaryScene(baseline[index].jpeg, frame.jpeg),
        ),
      );
      signal.throwIfAborted();
      return same.every(Boolean);
    } finally {
      await this.devices.cameras.release(sideCameraId, owner);
    }
  }

  private reviewCompletedBoundary(
    batch: CalibrationBatchState,
    retry: BoundaryRetry,
  ) {
    this.boundaryRetry?.controller.abort();
    const controller = new AbortController();
    const job = { batchId: batch.id, controller, done: Promise.resolve() };
    const completedTask = this.task;
    const telemetry = this.telemetry;
    const audit = this.runtime.auditStore;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(60_000),
    ]);
    this.boundaryRetry = job;
    job.done = (async () => {
      const started = performance.now();
      try {
        await completedTask;
        signal.throwIfAborted();
        telemetry?.startBoundaryReview();
        const review = () => retry(signal);
        const { issue, diagnostics, previews } = await (telemetry
          ? runWithCalibrationTelemetry(telemetry, review)
          : review());
        telemetry?.finishBoundaryReview();
        if (
          this.state === batch &&
          batch.status === 'completed' &&
          !signal.aborted
        )
          await this.update(() => {
            batch.postCalibrationBoundaryPreviews = previews;
            this.technicalCameras = technicalCameraReadings(
              batch,
              diagnostics,
              issue,
              previews,
            );
            if (issue) {
              batch.postCalibrationBoundaryIssue = issue;
              batch.postCalibrationBoundaryPendingCamera =
                pendingBoundaryCamera(issue, diagnostics);
            }
          });
        await audit?.record({
          kind: 'calibration',
          id: batch.id,
          outcome: issue ? 'failed' : 'completed',
          detail: {
            stage: 'post-calibration-boundary-retry',
            issue,
            durationMs: Math.round(performance.now() - started),
            lensFitLimits: postCalibrationScreenLensFitLimits,
            lensPreviewLimits: postCalibrationScreenLensPreviewLimits,
            ...diagnostics,
          },
        });
      } catch (error) {
        telemetry?.finishBoundaryReview();
        await audit?.record({
          kind: 'calibration',
          id: batch.id,
          outcome: controller.signal.aborted ? 'stopped' : 'failed',
          detail: {
            stage: 'post-calibration-boundary-retry',
            reason: isRobotArmError(error)
              ? error.code
              : signal.aborted
                ? 'retry-cancelled-or-expired'
                : 'retry-exception',
            durationMs: Math.round(performance.now() - started),
          },
        });
      } finally {
        if (this.boundaryRetry === job) this.boundaryRetry = undefined;
        if (
          telemetry &&
          this.telemetry === telemetry &&
          this.state === batch &&
          batch.status === 'completed'
        )
          await this.update(() => {});
      }
    })();
  }

  private async recordSharedParking(
    pose: CartesianPose,
    evidence: SharedParkingEvidence,
    profiles: CalibrationProfile[],
    guard: () => void,
  ) {
    const state = this.state!;
    guard();
    if (profiles.length)
      await this.runtime.profileStore.saveBatchParking(
        state.id,
        profiles.map(({ id, revision }) => ({ id, revision })),
        pose,
        evidence,
        guard,
      );
    await this.update(() => {
      state.sharedSafePosition = pose;
      const manual = 'operatorConfirmedAt' in evidence;
      state.sharedVisibility = manual ? undefined : evidence;
      state.sharedParkingOperatorConfirmedAt = manual
        ? evidence.operatorConfirmedAt
        : undefined;
      state.sharedSafePositionVerified = true;
      state.contextVersion = this.contextVersion(state.cameraId!);
    });
  }
  screens(cameraId: string): WorkstationScreenState[] {
    const setups = this.cameraSetups(cameraId);
    const shared = this.sharedTool();
    if (!setups.length && !shared) return [];
    const entries = this.entries(cameraId);
    const estimates = this.estimates(cameraId);
    return entries.map((e) => {
      const hostSetup = this.devices.entries
        .get(e.target.id)
        ?.host?.service.setup();
      const setup =
        shared &&
        hostSetup?.selection &&
        (hostSetup.selection.robotProfileId !== shared.robotProfileId ||
          hostSetup.selection.toolProfileId !== shared.toolProfileId)
          ? undefined
          : hostSetup;
      const prepared =
        setup?.prepared ??
        Boolean(
          shared ||
            e.binding ||
            setups.some((saved) => saved.deviceId === e.target.id),
        );
      const quad =
        e.calibration && e.screen && calibrationQuad(e.calibration, e.screen);
      const center = quad
        ? quadCenter(quad)
        : estimates.get(e.target.id)?.center;
      return {
        cameraId,
        screenId: e.target.id,
        name: e.target.name,
        screenProfileId: e.screen?.id,
        calibrationProfileId: e.calibration?.id,
        selected: false,
        ready: Boolean(
          calibrationAccepted(e.calibration) &&
            setup?.mapping &&
            setup.phoneConnected,
        ),
        status: !prepared
          ? 'unconfigured'
          : e.cameraMappingChanged
            ? 'camera-mapping-changed'
            : !setup?.phoneConnected || !setup.mapping
              ? 'mapping-required'
              : calibrationAccepted(e.calibration)
                ? 'ready'
                : 'calibration-required',
        expectedCenterMm: center,
        expectedSource: quad ? 'calibration' : center ? 'estimate' : undefined,
      };
    });
  }
  /**
   * Create the batch start from the first calibration. Installations that
   * already ran the probe use its measured envelope for the horizontal limit.
   */
  private async ensureInstallationTeaching(
    cameraId: string,
    input: ReturnType<CalibrationBatch['selection']>,
    estimates: ReturnType<CalibrationBatch['estimates']>,
  ): Promise<InstallationTeaching> {
    const store = this.runtime.profileStore;
    const existing = store.installationTeaching(input);
    if (existing) return existing;
    const entries = this.entries(cameraId);
    const calibrated = entries.find(
      (entry) =>
        entry.calibration &&
        entry.screen &&
        calibrationAccepted(entry.calibration),
    );
    if (!calibrated?.calibration || !calibrated.screen)
      throw new RobotArmError(
        'INSTALLATION_TEACHING_REQUIRED',
        'Calibrate the first screen before starting a batch.',
        409,
      );
    const tool = store.getTool(input.toolProfileId);
    const robot = store.getRobot(input.robotProfileId);
    const reference = calibrated.calibration.observationPose;
    const teaching: InstallationTeaching = {
      ...input,
      id: randomUUID(),
      recordedAt: new Date().toISOString(),
      referenceDeviceId: calibrated.target.id,
      referencePurpose: 'safe-start',
      robotGeometryRevision: robot.geometryRevision,
      toolGeometryRevision: tool.geometryRevision,
      referencePose: reference,
      poses: { reference },
      corridorConfirmed: true,
    };
    if (!store.installationEnvelope(input)) {
      const quads = entries.flatMap((entry) => {
        const measured =
          entry.calibration &&
          entry.screen &&
          calibrationQuad(entry.calibration, entry.screen);
        if (measured) return [measured];
        const estimate = estimates.get(entry.target.id);
        return estimate ? [estimate.quad] : [];
      });
      const side = await this.devices.dualCameraScreens.sideCamera(cameraId);
      const derived = deriveInstallationKeepOuts({
        quads,
        axis: {
          x: calibrated.calibration.xAxis.x,
          y: calibrated.calibration.xAxis.y,
        },
        primaryCameraId: cameraId,
        sideCameraId: side?.id,
      });
      if (!derived)
        throw new RobotArmError(
          'INSTALLATION_TEACHING_REQUIRED',
          'The calibrated screen group cannot define the camera keep-out yet.',
          409,
        );
      const tipZ = contactPoint(reference, tool.offsetMm).z;
      const at = (point: { x: number; y: number }) =>
        flangePose({ ...point, z: tipZ }, reference.orientation, tool.offsetMm);
      teaching.poses.cameraBoundary = at(derived.primary.start);
      teaching.poses.cameraBoundaryEnd = at(derived.primary.end);
      teaching.cameraBoundary = {
        point: derived.primary.point,
        normal: derived.primary.normal,
      };
      teaching.cameraKeepOuts = derived.keepOuts;
    }
    await store.saveInstallationTeaching(teaching);
    return store.installationTeaching(input) ?? teaching;
  }
  private async readSideScreenCorners(
    entries: ReturnType<CalibrationBatch['entries']>,
    overheadCameraId: string,
    sideCameraId: string,
    frameKey: string,
    signal: AbortSignal,
    sideSession?: CameraSession,
    diagnostics?: PostCalibrationBoundaryDiagnostics['cameraFit'],
    archive?: { directory: string; onFailure(): Promise<void> | undefined },
  ) {
    const sideEvidence = diagnostics?.side;
    const screens = entries.flatMap(({ target }, i) => {
      const entry = this.devices.entries.get(target.id);
      const service = entry?.host?.service;
      const correction = entry?.camera.getCorrection();
      const setup = service?.setup();
      const mapping = setup?.mapping;
      if (entry && service && correction && setup?.phoneConnected && mapping)
        return [{ entry, service, correction, mapping }];
      const evidence = sideEvidence?.screens[i];
      if (evidence) evidence.failure = 'marker-page-unavailable';
      return [];
    });
    const overheadStream = screens[0]?.entry.camera.stream;
    const sideStream = (
      sideSession ?? this.devices.entries.get(sideCameraId)?.camera
    )?.stream;
    if (screens.length !== entries.length || !overheadStream || !sideStream) {
      if (sideEvidence)
        sideEvidence.markerReadIssue = 'marker-pages-unavailable';
      return;
    }
    signal.throwIfAborted();
    const requests: string[] = [];
    const observePages = () =>
      screens.flatMap(({ service, mapping, entry, correction }, i) => {
        const page = service.markerObservation(requests[i]);
        return page &&
          sameLayoutGeometry(mapping.layout, page.layout) &&
          entry.camera.isBindingCurrent(mapping.vision) &&
          semanticJson(correction) ===
            semanticJson(entry.camera.getCorrection())
          ? [page]
          : [];
      });

    const matchFrames = (
      [overhead, side]: [
        BoundaryMarkerFrames['overhead'],
        BoundaryMarkerFrames['side'],
      ],
      startedAt: number,
      pages: CalibrationPageUpdate[],
    ): BoundaryMarkerFrames | undefined => {
      const currentPages = observePages();
      const overheadSize = cameraProbeImage(overhead);
      const sideSize = cameraProbeImage(side);
      if (
        currentPages.length !== pages.length ||
        currentPages.some(
          (page, i) =>
            page.pageId !== pages[i].pageId ||
            page.browserInstanceId !== pages[i].browserInstanceId ||
            !sameLayout(page.layout, pages[i].layout),
        ) ||
        Math.min(overhead.capturedAt, side.capturedAt) < startedAt ||
        Math.abs(overhead.capturedAt - side.capturedAt) > 300 ||
        overhead.capture?.deviceId !== overheadCameraId ||
        side.capture?.deviceId !== sideCameraId ||
        !overheadSize ||
        !sideSize ||
        semanticJson({ overheadSize, sideSize }) !== frameKey
      )
        return;
      return { overhead, side, overheadSize, sideSize };
    };

    let pages: CalibrationPageUpdate[];
    let frames: BoundaryMarkerFrames;
    let repeatFrames: BoundaryMarkerFrames | undefined;
    try {
      if (sideEvidence) sideEvidence.markerReadIssue = 'marker-page-response';
      for (const { service } of screens)
        requests.push(service.requestMarkerDisplay());
      const deadline = performance.now() + 1500;
      pages = observePages();
      while (pages.length !== screens.length && performance.now() < deadline) {
        await delay(50, undefined, { signal });
        pages = observePages();
      }
      if (pages.length !== screens.length) return;
      if (sideEvidence) sideEvidence.markerReadIssue = 'marker-frame-capture';
      // Wait for the painted marks to reach both camera streams.
      await delay(150, undefined, { signal });
      const startedAt = Date.now();
      const captured = await Promise.all([
        overheadStream.getFrame({ fresh: true, timeoutMs: 1000 }),
        sideStream.getFrame({ fresh: true, timeoutMs: 1000 }),
      ]);
      signal.throwIfAborted();
      const primary = matchFrames(captured, startedAt, pages);
      if (!primary) {
        if (sideEvidence)
          sideEvidence.markerReadIssue = 'marker-frame-mismatch';
        return;
      }
      frames = primary;
      const after = Math.max(
        primary.overhead.capturedAt,
        primary.side.capturedAt,
      );
      const pair = await Promise.all([
        overheadStream.getFrame({ fresh: true, timeoutMs: 250 }),
        sideStream.getFrame({ fresh: true, timeoutMs: 250 }),
      ]).catch(() => undefined);
      signal.throwIfAborted();
      if (pair) {
        const repeat = matchFrames(pair, after + 1, pages);
        if (
          repeat &&
          (['overhead', 'side'] as const).every(
            (view) =>
              repeat[view].capturedAt - primary[view].capturedAt <= 500 &&
              semanticJson(repeat[view].capture) ===
                semanticJson(primary[view].capture),
          )
        )
          repeatFrames = repeat;
      }
    } finally {
      requests.forEach((request, i) =>
        screens[i].service.finishMarkerDisplay(request, true),
      );
    }

    if (sideEvidence) sideEvidence.markerReadIssue = 'marker-decode';
    const decodeSignal = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const layouts = screens.map(({ correction }, i) => ({
      screenId: entries[i].target.id,
      layout: pages[i].layout,
      correction,
    }));
    const primaryReadings = await readBoundaryMarkerPages(
      frames,
      layouts,
      decodeSignal,
      Boolean(diagnostics || archive || repeatFrames),
    );
    const repeatReadings =
      repeatFrames && primaryReadings.some(({ sideCorners }) => !sideCorners)
        ? await readBoundaryMarkerPages(
            repeatFrames,
            layouts,
            AbortSignal.any([signal, AbortSignal.timeout(2500)]),
            true,
          ).catch(() => undefined)
        : undefined;
    signal.throwIfAborted();
    const readings = repeatReadings
      ? mergeBoundaryMarkerPages(
          layouts,
          primaryReadings,
          repeatReadings,
          frames.sideSize,
        )
      : primaryReadings;
    if (archive)
      void archiveBoundaryMarkers(
        archive.directory,
        layouts,
        frames,
        primaryReadings,
        repeatFrames,
        repeatReadings,
        readings.some((reading, i) => reading !== primaryReadings[i])
          ? readings
          : undefined,
      ).catch(() => archive.onFailure());
    const corners = readings.map(
      ({ diagnostics: markers, sideCorners, failure }, i) => {
        const overhead = diagnostics?.overhead.screens[i];
        const side = sideEvidence?.screens[i];
        const summary = ({
          detectedCorners,
          ...readout
        }: NonNullable<typeof markers>['overhead'] = {}) => readout;
        if (overhead) Object.assign(overhead, summary(markers?.overhead));
        if (side) {
          side.expectedMarkerCount = layouts[i].layout.markers.length;
          Object.assign(side, summary(markers?.side));
          if (sideCorners) side.cornerCount = sideCorners.length;
          else side.failure ??= failure;
        }
        return sideCorners;
      },
    );
    if (corners.every((group) => group !== undefined)) {
      if (sideEvidence) sideEvidence.markerReadIssue = undefined;
      return corners;
    }
    if (sideEvidence)
      sideEvidence.markerReadIssue = 'screen-corners-incomplete';
  }

  private async boundaryLensPositions(
    scope: Pick<
      InstallationEnvelope,
      'robotProfileId' | 'toolProfileId' | 'cameraId'
    >,
    entries: ReturnType<CalibrationBatch['entries']>,
    options: {
      envelope?: InstallationEnvelope;
      signal?: AbortSignal;
      sideSession?: CameraSession;
      diagnostics?: PostCalibrationBoundaryDiagnostics;
      motionObservations?: BoundaryMotionObservations;
      pending?: BoundaryFitEvidence;
    } = {},
  ) {
    const {
      envelope,
      signal: sideMarkerSignal,
      sideSession,
      diagnostics,
      motionObservations,
      pending,
    } = options;
    const lensFitLimits = pending
      ? postCalibrationScreenLensFitLimits
      : undefined;
    const planeZmm = envelope?.probe?.planeZmm;
    const sideCameraId =
      sideSession?.camera.id ??
      envelope?.cameras.find(({ role }) => role === 'side')?.cameraId;
    if (!sideCameraId || entries.length < 2) {
      if (diagnostics) diagnostics.reason = 'missing-camera-or-screen-group';
      return null;
    }

    const groups: CameraProjectionObservation[][] = [];
    let frame: { width: number; height: number } | undefined;
    if (diagnostics) {
      for (const role of ['overhead', 'side'] as const) {
        diagnostics.cameraFit[role].screens = entries.map(({ target }) => ({
          screenId: target.id,
          cornerCount: 0,
        }));
      }
    }
    for (const [i, { target, calibration, screen }] of entries.entries()) {
      const overheadEvidence = diagnostics?.cameraFit.overhead.screens[i];
      const correction = this.devices.entries
        .get(target.id)
        ?.camera.getCorrection();
      const width = screen?.physicalWidthMm;
      const height = screen?.physicalHeightMm;
      if (
        calibration?.geometryFrame !== 'screen' ||
        width === undefined ||
        height === undefined ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0 ||
        !correction ||
        !(correction.sourceWidth > 1 && correction.sourceHeight > 1) ||
        (frame &&
          (frame.width !== correction.sourceWidth ||
            frame.height !== correction.sourceHeight))
      ) {
        if (diagnostics) diagnostics.reason = 'overhead-screen-geometry';
        if (overheadEvidence)
          overheadEvidence.failure = 'invalid-geometry-or-overhead-mapping';
        return null;
      }

      const image = pageOrderedQuad(correction.points, correction.rotation);
      const glass = { ...calibration, surface: undefined };
      groups.push(
        [
          { x: 0, y: 0 },
          { x: width, y: 0 },
          { x: width, y: height },
          { x: 0, y: height },
        ].map((corner, index) => ({
          tip: screenContactMm(glass, corner),
          pixel: {
            x: (image[index].x * 1000) / correction.sourceWidth,
            y: (image[index].y * 1000) / correction.sourceHeight,
          },
        })),
      );
      if (overheadEvidence) overheadEvidence.cornerCount = image.length;
      frame ??= {
        width: correction.sourceWidth,
        height: correction.sourceHeight,
      };
    }
    if (!frame) return null;

    const side = await this.devices.dualCameraScreens.sideCamera(
      scope.cameraId,
    );
    if (!side) {
      if (diagnostics) diagnostics.reason = 'side-camera-unavailable';
      return;
    }
    const incompatible = new Map<string, readonly Vector3[]>([
      [scope.cameraId, []],
      [sideCameraId, []],
    ]);
    if (side.id !== sideCameraId) {
      if (diagnostics) diagnostics.reason = 'side-camera-changed';
      return incompatible;
    }
    const overheadCamera = this.devices.entries.get(
      entries[0].target.id,
    )?.camera;
    const overheadFrame = overheadCamera?.stream.currentFrame;
    const sideFrame =
      sideSession?.stream.currentFrame ??
      this.devices.entries.get(sideCameraId)?.camera.stream.currentFrame;
    if (!overheadFrame?.capture || !sideFrame?.capture) {
      if (diagnostics)
        diagnostics.reason = !overheadFrame?.capture
          ? 'overhead-frame-missing'
          : 'side-frame-missing';
      return;
    }
    const overheadSize = cameraProbeImage(overheadFrame);
    const sideSize = cameraProbeImage(sideFrame);
    if (
      !overheadSize ||
      !sideSize ||
      overheadFrame.capture.deviceId !== scope.cameraId ||
      sideFrame.capture.deviceId !== sideCameraId ||
      overheadSize.width !== frame.width ||
      overheadSize.height !== frame.height
    ) {
      if (diagnostics) diagnostics.reason = 'camera-frame-incompatible';
      return incompatible;
    }
    const probe = this.runtime.profileStore
      .installationCameraProbes({
        robotProfileId: scope.robotProfileId,
        toolProfileId: scope.toolProfileId,
        cameraId: scope.cameraId,
        sideCameraId,
        overheadSize,
        sideSize,
      })
      .find(
        ({ planeZmm: saved }) =>
          planeZmm !== undefined && probePlaneMatchesHeight(planeZmm, saved),
      );

    const frameKey = semanticJson({ overheadSize, sideSize });
    if (pending)
      pending.views = {
        overhead: { cameraId: scope.cameraId, ...overheadSize, groups },
      };
    const witnesses = this.referenceCameraWitnesses;
    const referenceWitnesses =
      witnesses && witnesses.batchId === this.state?.id
        ? witnesses.samples.filter(
            (observation) =>
              (observation.envelopeId === undefined ||
                observation.envelopeId === envelope?.id) &&
              observation.sideCameraId === sideCameraId &&
              semanticJson(observation.frames) === frameKey &&
              (!motionObservations ||
                this.state?.items.some(
                  (row) =>
                    row.deviceId === observation.deviceId &&
                    row.status === 'completed' &&
                    row.runIds.at(-1) === observation.attemptId,
                )),
          )
        : [];
    const normalMotion = referenceWitnesses.map(({ sample }) => sample);
    let sideReferences = referenceWitnesses;
    let reviewedSideTip = false;
    const referenceSamples = (role: 'overhead' | 'side') =>
      role === 'overhead'
        ? normalMotion
        : sideReferences.map(({ sample }) => sample);
    const fitPreview = (
      role: 'overhead' | 'side',
      screenGroups: readonly (readonly CameraProjectionObservation[])[],
      extra: readonly StereoCameraSample[],
      record: PostCalibrationBoundaryDiagnostics['cameraFit']['overhead'],
    ) => {
      const positions = fitScreenLensPreviewPositions(
        role,
        referenceSamples(role),
        screenGroups,
        extra,
        record,
      );
      if (
        positions.length ||
        role !== 'overhead' ||
        !/c922/i.test(overheadCamera?.camera.name ?? '')
      )
        return positions;

      // The C922's nominal focal length lets the current screen pairs supply
      // a preview even when the free projection lacks off-plane witnesses.
      const fit = estimateVerifiedScreenCameraPose(
        screenGroups,
        [],
        overheadSize,
      );
      if (!fit) return positions;
      record.currentScreenPosePreview = {
        lensPositionMm: fit.pose.positionMm,
        screenHoldoutMaxErrors: fit.screenHoldoutMaxErrors,
        screenCornersOnly: true,
      };
      return fit.lensPositions;
    };
    if (diagnostics) {
      diagnostics.referenceWitnesses = {
        accepted: normalMotion.length,
        available:
          witnesses?.batchId === this.state?.id
            ? (witnesses?.samples.length ?? 0)
            : 0,
      };
      diagnostics.savedProbeWitnessCount = probe?.samples.length ?? 0;
    }
    if (!probe && !normalMotion.length && !motionObservations) {
      if (diagnostics) diagnostics.reason = 'no-compatible-stylus-witnesses';
      return planeZmm === undefined ? undefined : incompatible;
    }
    const fit = (
      role: 'overhead' | 'side',
      screenGroups: CameraProjectionObservation[][],
    ) => {
      const samples = referenceSamples(role);
      if (!probe && !samples.length) return [];
      const record = diagnostics?.cameraFit[role];
      const primarySource = probe ? 'saved-probe' : 'reference-motion';
      let positions = fitVerifiedScreenLensPositions(
        role,
        probe?.samples ?? samples,
        screenGroups,
        probe ? samples : undefined,
        record && { record, primarySource },
        lensFitLimits,
      );
      if (!positions.length && probe)
        positions = fitVerifiedScreenLensPositions(
          role,
          samples,
          screenGroups,
          undefined,
          record && { record, primarySource: 'reference-motion' },
          lensFitLimits,
        );
      if (record) record.lensPositionCount = positions.length;
      return positions;
    };
    const positions = new Map([[scope.cameraId, fit('overhead', groups)]]);
    if (sideMarkerSignal) {
      const batchId = motionObservations ? this.state?.id : undefined;
      const auditStore = this.runtime.auditStore;
      const auditFile = auditStore?.filePath;
      const archive = auditFile && batchId ? { auditFile, batchId } : undefined;
      const archiveDirectory =
        archive &&
        join(dirname(archive.auditFile), 'boundary-motion', archive.batchId);
      const sideCorners = await this.readSideScreenCorners(
        entries,
        scope.cameraId,
        sideCameraId,
        frameKey,
        sideMarkerSignal,
        sideSession,
        diagnostics?.cameraFit,
        archive && archiveDirectory
          ? {
              directory: archiveDirectory,
              onFailure: () =>
                auditStore?.record({
                  kind: 'calibration',
                  id: archive.batchId,
                  outcome: 'failed',
                  detail: { stage: 'boundary-marker-replay-archive' },
                }),
            }
          : undefined,
      ).catch(() => undefined);
      sideMarkerSignal.throwIfAborted();
      if (sideCorners) {
        const sideGroups = sideCorners.map((corners, i) =>
          corners.map((pixel, j) => ({ tip: groups[i][j].tip, pixel })),
        );
        if (pending?.views)
          pending.views.side = {
            cameraId: sideCameraId,
            ...sideSize,
            groups: sideGroups,
          };
        positions.set(sideCameraId, fit('side', sideGroups));
        if (motionObservations && diagnostics) {
          const reviewSideTip = async (
            record: PostCalibrationBoundaryDiagnostics['cameraFit']['side'],
            signal: AbortSignal,
          ) => {
            const attempt = record.attempts.at(-1);
            const point = attempt?.worstFoldPoint;
            if (
              reviewedSideTip ||
              attempt?.failure !== 'fold-error' ||
              !attempt.source.startsWith('reference-') ||
              point?.source !== 'probe'
            )
              return false;
            const witness = sideReferences[point.probeIndex];
            if (!witness) return false;
            reviewedSideTip = true;
            const review = await reviewReferenceBoundaryTip(
              auditFile,
              witness,
              signal,
            );
            record.referenceTipReview = {
              probeIndex: point.probeIndex,
              status: review.status,
              capture: witness.capture,
              original: witness.sample.side,
              measured: review.measured,
              reason: 'reason' in review ? review.reason : undefined,
            };
            if (review.status === 'unconfirmed') {
              sideReferences = sideReferences.filter(
                (entry) => entry !== witness,
              );
              return true;
            }
            if (review.status === 'refined') {
              sideReferences = sideReferences.map((entry) =>
                entry === witness
                  ? {
                      ...entry,
                      sample: { ...entry.sample, side: review.point },
                    }
                  : entry,
              );
              return true;
            }
            return false;
          };
          if (
            !positions.get(sideCameraId)?.length &&
            (await reviewSideTip(diagnostics.cameraFit.side, sideMarkerSignal))
          )
            positions.set(sideCameraId, fit('side', sideGroups));
          const needsMoreEvidence =
            !positions.get(scope.cameraId)?.length ||
            !positions.get(sideCameraId)?.length;
          const referenceModel = this.referenceUsingBackup
            ? (this.referenceBackupModel ?? this.referenceModel)
            : this.referenceModel;
          const anchors = [
            ...(probe?.samples ?? []),
            ...referenceSamples('side'),
          ];
          const sideAttempt = diagnostics.cameraFit.side.attempts.at(-1);
          let failedScreenIndex = sideAttempt?.failedScreenIndex;
          let failedCorner = sideAttempt?.screenHoldouts?.find(
            (group) => group.screenIndex === failedScreenIndex,
          )?.worstCornerIndex;
          if (
            !positions.get(sideCameraId)?.length &&
            failedCorner === undefined
          ) {
            // A failed fold can stop before whole-screen holdouts. Rank by
            // the largest lateral gap relative to independently known pixels.
            let largestGap = 0;
            for (const [index, group] of sideGroups.entries()) {
              const xs = [
                ...anchors.map(({ side }) => side.x),
                ...sideGroups
                  .filter((_, i) => i !== index)
                  .flat()
                  .map(({ pixel }) => pixel.x),
              ];
              const min = Math.min(...xs);
              const max = Math.max(...xs);
              for (const [corner, { pixel }] of group.entries()) {
                const gap = Math.max(min - pixel.x, pixel.x - max);
                if (gap <= largestGap) continue;
                largestGap = gap;
                failedScreenIndex = index;
                failedCorner = corner;
              }
            }
          }
          const targetX =
            failedScreenIndex !== undefined && failedCorner !== undefined
              ? sideGroups[failedScreenIndex]?.[failedCorner]?.pixel.x
              : undefined;
          const trainingCorners =
            failedScreenIndex === undefined
              ? []
              : sideGroups
                  .filter((_, index) => index !== failedScreenIndex)
                  .flat();
          const measuredSide = anchors.map(({ tip, side: pixel }) => ({
            tip,
            pixel,
          }));
          const project =
            targetX === undefined
              ? undefined
              : (estimateCameraImageProjection([
                  ...measuredSide,
                  ...trainingCorners,
                ]) ??
                estimateCameraImageProjection([
                  ...measuredSide,
                  ...sideGroups.flat(),
                ]));
          const {
            witnesses: extra,
            diagnostics: motionDiagnostics,
            retry,
          } = await motionObservations.read({
            context: this.boundaryObservationContext(scope.cameraId),
            frameKey,
            anchors,
            sideSelection: project && {
              project,
              referencePixels: trainingCorners.map(({ pixel }) => pixel),
              targetX,
            },
            isAccepted: ({ deviceId, attemptId }) =>
              this.state?.items.some(
                (row) =>
                  row.deviceId === deviceId &&
                  row.status === 'completed' &&
                  row.runIds.at(-1) === attemptId,
              ) === true,
            model: needsMoreEvidence ? referenceModel : undefined,
            signal: sideMarkerSignal,
            archive,
          });
          diagnostics.motionWitnesses = motionDiagnostics;
          const saveInputs = (
            supplementalSamples: StereoCameraSample[],
            retry = false,
          ) => {
            if (!archive || !archiveDirectory) return;
            const replay = {
              version: 1,
              batchId: archive.batchId,
              frameKey,
              cameraIds: { overhead: scope.cameraId, side: sideCameraId },
              screenIds: entries.map(({ target }) => target.id),
              screenGroups: { overhead: groups, side: sideGroups },
              referenceWitnesses,
              sideReferenceWitnesses: sideReferences,
              savedProbeSamples: probe?.samples ?? [],
              supplementalSamples,
              limits: postCalibrationScreenLensFitLimits,
              previewLimits: postCalibrationScreenLensPreviewLimits,
            };
            void atomicJson(
              join(
                archiveDirectory,
                retry ? 'fit-inputs-after-retry.json' : 'fit-inputs.json',
              ),
              replay,
            ).catch(() =>
              auditStore?.record({
                kind: 'calibration',
                id: archive.batchId,
                outcome: 'failed',
                detail: { stage: 'boundary-fit-replay-archive' },
              }),
            );
          };
          const fitExtra = async (
            updates: Map<string, readonly Vector3[]>,
            extra: StereoCameraSample[],
            record: PostCalibrationBoundaryDiagnostics,
            signal: AbortSignal,
          ) => {
            if (!extra.length) return;
            for (const [role, cameraId, observations] of [
              ['overhead', scope.cameraId, groups],
              ['side', sideCameraId, sideGroups],
            ] as const) {
              if (updates.get(cameraId)?.length) continue;
              const cameraFit = record.cameraFit[role];
              cameraFit.boundaryResult = undefined;
              const withExtras = () => {
                const added = [...referenceSamples(role), ...extra];
                const withProbe =
                  probe &&
                  fitVerifiedScreenLensPositions(
                    role,
                    [...probe.samples, ...added],
                    observations,
                    undefined,
                    {
                      record: cameraFit,
                      primarySource: 'saved-probe-and-calibration-motion',
                    },
                    lensFitLimits,
                  );
                return withProbe?.length
                  ? withProbe
                  : fitVerifiedScreenLensPositions(
                      role,
                      added,
                      observations,
                      undefined,
                      {
                        record: cameraFit,
                        primarySource: 'reference-and-calibration-motion',
                      },
                      lensFitLimits,
                    );
              };
              let evidence = withExtras();
              if (
                role === 'side' &&
                !evidence.length &&
                (await reviewSideTip(cameraFit, signal))
              )
                evidence = withExtras();
              cameraFit.lensPositionCount = evidence.length;
              updates.set(cameraId, evidence);
            }
          };
          const updatePosePreviews = (
            fitted: ReadonlyMap<string, readonly Vector3[]>,
            record: PostCalibrationBoundaryDiagnostics,
            extra: readonly StereoCameraSample[],
          ) => {
            if (!pending) return;
            const preview = new Map<string, readonly Vector3[]>();
            record.cameraFit.overhead.currentScreenPosePreview = undefined;
            if (/c922/i.test(side.name)) {
              const references = referenceSamples('side');
              const fit =
                estimateVerifiedScreenCameraPose(
                  sideGroups,
                  references,
                  sideSize,
                ) ??
                (extra.length
                  ? estimateVerifiedScreenCameraPose(
                      sideGroups,
                      [...references, ...extra],
                      sideSize,
                    )
                  : undefined);
              if (fit) preview.set(sideCameraId, fit.lensPositions);
              record.cameraFit.side.currentScreenPosePreview = fit && {
                lensPositionMm: fit.pose.positionMm,
                screenHoldoutMaxErrors: fit.screenHoldoutMaxErrors,
              };
            }
            for (const [role, cameraId, observations] of [
              ['overhead', scope.cameraId, groups],
              ['side', sideCameraId, sideGroups],
            ] as const) {
              const cameraFit = record.cameraFit[role];
              cameraFit.previewAttempts = undefined;
              if (preview.has(cameraId) || fitted.get(cameraId)?.length)
                continue;
              const candidate = fitPreview(
                role,
                observations,
                extra,
                cameraFit,
              );
              if (candidate.length) preview.set(cameraId, candidate);
            }
            pending.previewPositions = preview;
          };
          await fitExtra(positions, extra, diagnostics, sideMarkerSignal);
          updatePosePreviews(positions, diagnostics, extra);
          saveInputs(extra);
          if (pending && retry) {
            pending.retry = async (signal, record) => {
              const recovered = await retry(signal);
              record.motionWitnesses = recovered.diagnostics;
              const updated = new Map(positions);
              if (recovered.witnesses.length > extra.length)
                await fitExtra(updated, recovered.witnesses, record, signal);
              updatePosePreviews(updated, record, recovered.witnesses);
              saveInputs(recovered.witnesses, true);
              return updated;
            };
          }
        }
      }
    }
    if (
      pending &&
      diagnostics &&
      !pending.previewPositions &&
      !positions.get(scope.cameraId)?.length
    ) {
      const candidate = fitPreview(
        'overhead',
        groups,
        [],
        diagnostics.cameraFit.overhead,
      );
      if (candidate.length)
        pending.previewPositions = new Map([[scope.cameraId, candidate]]);
    }
    if (
      diagnostics &&
      !probe &&
      !normalMotion.length &&
      diagnostics.motionWitnesses?.compatible === 0
    )
      diagnostics.reason = 'no-compatible-stylus-witnesses';
    return positions;
  }
  /**
   * Recompute the probe envelope from the measured screen group. Measured
   * quads win; screens that are only mapped keep their shared-plane estimate.
   */
  private async refineInstallationEnvelope(
    cameraId: string,
    input: ReturnType<CalibrationBatch['selection']>,
    estimates: ReturnType<CalibrationBatch['estimates']>,
    check?: () => void,
    sideMarkerSignal?: AbortSignal,
  ) {
    const store = this.runtime.profileStore;
    const scope = {
      robotProfileId: input.robotProfileId,
      toolProfileId: input.toolProfileId,
      cameraId,
    };
    const envelope = store.installationEnvelope(scope);
    if (!envelope) return;
    const entries = this.entries(cameraId);
    const mappedIds = new Set(entries.map(({ target }) => target.id));
    if (
      Object.keys(envelope.screenMappingFingerprints ?? {}).some(
        (id) => !mappedIds.has(id),
      )
    )
      return;
    const quads = entries.flatMap((entry) => {
      const measured =
        entry.calibration && entry.screen
          ? calibrationQuad(entry.calibration, entry.screen)
          : undefined;
      if (measured) return [measured];
      const estimate = estimates.get(entry.target.id);
      return estimate ? [estimate.quad] : [];
    });
    if (!quads.length || quads.length !== entries.length) return;
    const lensPositions = await this.boundaryLensPositions(scope, entries, {
      envelope,
      signal: sideMarkerSignal,
    });
    const hadVerifiedDirection = envelope.boundaries.some(
      ({ source }) => source === 'derived-camera-position',
    );
    if (lensPositions === undefined && hadVerifiedDirection) return;
    const waitingForScreenMeasurement =
      entries.length > 1 &&
      envelope.cameras.some(({ role }) => role === 'side') &&
      (entries.some(({ calibration }) => !calibration) ||
        (this.state?.cameraId === cameraId &&
          this.state.status === 'running' &&
          this.state.items.some(({ status }) => !terminal(status))));
    // Keep the verified preview separate from the provisional motion limits.
    let previewBoundariesWhileRefining: InstallationEnvelope['previewBoundariesWhileRefining'];
    if (waitingForScreenMeasurement) {
      const previous =
        envelope.previewBoundariesWhileRefining ??
        (hadVerifiedDirection ? envelope.boundaries : []);
      const scopedToScreenGroup =
        envelope.screenIds?.length === entries.length &&
        entries.every(
          ({ target, cameraMappingChanged }) =>
            !cameraMappingChanged &&
            envelope.screenMappingFingerprints?.[target.id],
        );
      const side =
        scopedToScreenGroup && previous.length
          ? await this.devices.dualCameraScreens
              .sideCamera(cameraId)
              .catch(() => undefined)
          : undefined;
      previewBoundariesWhileRefining =
        side &&
        envelope.cameras.some(
          ({ cameraId, role }) => role === 'side' && cameraId === side.id,
        )
          ? previous
          : [];
    }
    const refined = refineEnvelopeWithQuads({
      envelope,
      quads,
      cameraPositions: lensPositions ?? new Map([[cameraId, []]]),
    });
    if (
      !refined ||
      (envelope.fidelity === refined.fidelity &&
        envelope.fingerprint === refined.fingerprint &&
        semanticJson(envelope.previewBoundariesWhileRefining) ===
          semanticJson(previewBoundariesWhileRefining))
    )
      return;
    const changesVerifiedBoundary =
      hadVerifiedDirection ||
      refined.boundaries.some(
        ({ source }) => source === 'derived-camera-position',
      );
    if (changesVerifiedBoundary) {
      const { state } = await this.runtime.state(input.toolProfileId, {
        fresh: true,
      });
      if (
        this.runtime.current()?.status === 'running' ||
        !state.connected ||
        state.moving ||
        state.dragMode ||
        state.status?.quality.stale ||
        state.faults.length ||
        !state.pose
      )
        return;
      const tip = contactPoint(
        state.pose,
        store.getTool(input.toolProfileId).offsetMm,
      );
      if (!(boundaryExcessMm(tip, refined.boundaries) <= 0)) return;
    }
    const updated = { ...refined, previewBoundariesWhileRefining };
    await store.saveInstallationEnvelope(updated, undefined, () => {
      check?.();
      const current = store.installationEnvelope(scope);
      const currentEntries = this.entries(cameraId);
      if (
        current?.id !== envelope.id ||
        current.fingerprint !== envelope.fingerprint ||
        semanticJson(current.previewBoundariesWhileRefining) !==
          semanticJson(envelope.previewBoundariesWhileRefining) ||
        (changesVerifiedBoundary &&
          this.runtime.current()?.status === 'running') ||
        currentEntries.length !== entries.length ||
        entries.some(({ target, calibration }, index) => {
          const next = currentEntries[index];
          return (
            next.target.id !== target.id ||
            next.calibration?.id !== calibration?.id ||
            next.calibration?.revision !== calibration?.revision
          );
        })
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The camera-side boundary changed while refining the screen group.',
          409,
        );
    });
  }
  /** @deprecated Preview for the legacy pre-calibration camera boundary probe. */
  private async boundaryPreview(
    input: { cameraId: string; robotProfileId: string; toolProfileId: string },
    mappedIds: string[],
    currentTipZmm: number,
    referenceSource?: 'calibration' | 'estimate',
  ): Promise<CalibrationBoundaryPreview> {
    if (referenceSource)
      return {
        path: 'screen-geometry',
        reason:
          referenceSource === 'calibration'
            ? 'The first screen has a current calibration.'
            : 'A calibrated screen supplies the first screen’s reference position.',
      };

    const side = await this.devices.dualCameraScreens.sideCamera(
      input.cameraId,
    );
    if (!side)
      return {
        path: 'missing-camera',
        reason: 'Assign one eye-level camera to check the boundary.',
      };
    const store = this.runtime.profileStore;
    const corrections = mappedIds.flatMap(
      (id) => this.devices.entries.get(id)?.camera.getCorrection() ?? [],
    );
    const [correction, ...additionalCorrections] = corrections;
    if (!correction || corrections.length !== mappedIds.length)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Apply the screen perspective results first',
        409,
      );
    const { envelope, reason: storedBoundaryReason } =
      store.installationEnvelopeStatus(input);
    const fullProbe = (reason: string): CalibrationBoundaryPreview => ({
      path: 'full-probe',
      markerProbeCheck: 'pending',
      reason,
      storedBoundaryReason,
    });
    const approach = probeReferenceApproach(envelope, correction, side.id);
    if (envelope) {
      if (
        !envelope.screenIds?.length ||
        !envelope.screenIds.every(
          (id) => envelope.screenMappingFingerprints?.[id],
        )
      )
        return fullProbe(
          'The saved boundary lacks verified mappings for the whole screen group.',
        );
      if (!approach)
        return fullProbe(
          'The saved boundary lacks a usable probe plane or projection for this camera pair.',
        );
    }
    const data = store.list();
    const activeScreens = (data.screenTargets ?? []).filter(
      (s) => s.cameraId === input.cameraId && !s.pending && !s.archived,
    );
    if (
      !envelope &&
      (!activeScreens.length ||
        activeScreens.length !== mappedIds.length ||
        !activeScreens.every(
          (s) =>
            mappedIds.includes(s.id) &&
            data.calibrationMappings?.[s.id]?.mapping.vision.fingerprint,
        ))
    )
      return fullProbe(
        'The current screen group has incomplete mapping fingerprints.',
      );
    const history = data.installationCameraProbes ?? [];
    if (!history.length)
      return fullProbe('No fixed-camera probe observations have been saved.');
    const pair = history.filter(
      (p) => p.cameraId === input.cameraId && p.sideCameraId === side.id,
    );
    if (!pair.length)
      return fullProbe(
        'No saved probe used this overhead and eye-level camera pair.',
      );
    const robot = store.getRobot(input.robotProfileId);
    const tool = store.getTool(input.toolProfileId);
    const probes = pair.filter(
      (p) =>
        p.robotProfileId === robot.id &&
        p.toolProfileId === tool.id &&
        p.robotGeometryRevision === robot.geometryRevision &&
        p.toolGeometryRevision === tool.geometryRevision,
    );
    if (!probes.length)
      return fullProbe(
        'The saved probes use a different robot or tool geometry.',
      );
    const [overheadPrefs, sidePrefs] = await Promise.all(
      [input.cameraId, side.id].map((id) =>
        this.devices.cameras.cameraPreferences(id),
      ),
    );
    const captures =
      overheadPrefs && sidePrefs
        ? store.installationCameraProbes({
            ...input,
            sideCameraId: side.id,
            overheadSize: overheadPrefs,
            sideSize: sidePrefs,
          })
        : probes;
    if (!captures.length)
      return fullProbe(
        'The configured camera resolutions or flip settings differ from the saved probes.',
      );
    if (approach) {
      if (
        !captures.some((p) =>
          probePlaneMatchesHeight(p.planeZmm, approach.planeZmm),
        )
      )
        return fullProbe(
          'No matching camera probe was saved at the boundary’s probe height.',
        );
      return {
        path: 'stored-envelope',
        reason:
          'The saved screen group and camera projections match. Tip position, capture settings and travel clearance still need a live check.',
        probeHeights: { currentTipZmm, savedPlanesZmm: [approach.planeZmm] },
      };
    }
    const sizesMatch = captures.filter((p) =>
      corrections.every(
        (c) =>
          c.sourceWidth === p.overheadSize.width &&
          c.sourceHeight === p.overheadSize.height,
      ),
    );
    if (!sizesMatch.length)
      return fullProbe('The overhead image size differs from the saved probe.');
    // Plans refresh while idle. Refit only when the saved samples or screen outlines change.
    const key = semanticJson([sizesMatch, correction, additionalCorrections]);
    if (this.plannedProbeFit?.key !== key) {
      this.plannedProbeFit = {
        key,
        planes: sizesMatch
          .filter((probe) =>
            deriveProbeEnvelopeFromSavedProbe({
              probe,
              correction,
              additionalCorrections,
            }),
          )
          .map((probe) => probe.planeZmm),
      };
    }
    return this.plannedProbeFit.planes.length
      ? {
          path: 'fixed-camera',
          storedBoundaryReason,
          reason:
            'Saved camera geometry fits the current screen outlines. Capture settings, probe height and independent tip observations still need a live check.',
          probeHeights: {
            currentTipZmm,
            savedPlanesZmm: this.plannedProbeFit.planes,
          },
        }
      : fullProbe(
          'The saved observations cannot reliably project all current screen corners.',
        );
  }

  async plan(
    cameraId: string,
    firstScreenId?: string,
    postponeBoundary = false,
    options: {
      reviewed?: CalibrationBatch['postponedBoundaryPlan'];
      previewOnly?: true;
    } = {},
  ): Promise<CalibrationBatchPlan> {
    const { reviewed, previewOnly } = options;
    if (this.task || this.stopping || this.busy)
      throw new RobotArmError(
        'BUSY',
        'A calibration batch is already active',
        409,
      );
    const input = this.selection(cameraId, true);
    await this.assertPerspectives(cameraId);
    const entries = this.entries(cameraId);
    const estimates = this.estimates(cameraId);
    if (!entries.length)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Apply the screen perspective results first',
        409,
      );
    const teaching = postponeBoundary
      ? this.runtime.profileStore.installationTeaching(input)
      : await this.ensureInstallationTeaching(cameraId, input, estimates);
    if (!postponeBoundary)
      await this.refineInstallationEnvelope(cameraId, input, estimates);
    const measured = (
      await this.runtime.state(input.toolProfileId, { fresh: true })
    ).state;
    if (
      !measured.connected ||
      !measured.pose ||
      measured.status?.quality.stale ||
      measured.moving ||
      measured.faults.length
    )
      throw new RobotArmError(
        'NOT_READY',
        'Hold the robot still with current pose feedback before reviewing the calibration plan',
        409,
      );
    const tip = contactPoint(
      measured.pose,
      this.runtime.profileStore.getTool(input.toolProfileId).offsetMm,
    );
    entries.sort((a, b) =>
      a.calibration && b.calibration
        ? a.calibration.origin.x - b.calibration.origin.x ||
          a.calibration.origin.y - b.calibration.origin.y
        : a.calibration
          ? -1
          : b.calibration
            ? 1
            : a.target.name.localeCompare(b.target.name),
    );
    const selected = firstScreenId
      ? entries.findIndex((entry) => entry.target.id === firstScreenId)
      : -1;
    const current = entries.findIndex((e) => {
      const quad =
        e.calibration && e.screen && calibrationQuad(e.calibration, e.screen);
      return quad && insideQuad(tip, quad, 0);
    });
    const reference = entries.findIndex(
      (e) => e.target.id === teaching?.referenceDeviceId && !e.calibration,
    );
    const first = selected >= 0 ? selected : current >= 0 ? current : reference;
    if (first > 0) entries.unshift(...entries.splice(first, 1));
    const configuration = createHash('sha256')
      .update(
        semanticJson([
          cameraId,
          teaching?.id,
          postponeBoundary,
          entries.map((e) => [
            e.target,
            e.calibration,
            e.screen,
            this.devices.entries.get(e.target.id)?.camera.getCorrection(),
          ]),
          input,
          this.runtime.stopRevision,
        ]),
      )
      .digest('hex');
    const version = !postponeBoundary
      ? configuration
      : reviewed?.configuration === configuration
        ? reviewed.version
        : randomUUID();
    if (postponeBoundary && !reviewed && !previewOnly)
      this.postponedBoundaryPlan = {
        configuration,
        version,
        pose: measured.pose,
      };
    return {
      cameraId,
      version,
      envelopeFingerprint:
        this.runtime.profileStore.installationEnvelope(input)?.fingerprint,
      ...(postponeBoundary
        ? { postponeBoundary: true as const }
        : {
            boundaryPreview: await this.boundaryPreview(
              input,
              entries.map((e) => e.target.id),
              tip.z,
              entries[0].calibration
                ? 'calibration'
                : estimates.has(entries[0].target.id)
                  ? 'estimate'
                  : undefined,
            ),
          }),
      screens: entries.map((e, index) => {
        const quad =
          e.calibration && e.screen && calibrationQuad(e.calibration, e.screen);
        const expected = quad
          ? quadCenter(quad)
          : estimates.get(e.target.id)?.center;
        const previous = entries[index - 1];
        const previousQuad =
          previous?.calibration &&
          previous.screen &&
          calibrationQuad(previous.calibration, previous.screen);
        const from =
          index === 0 ? tip : previousQuad && quadCenter(previousQuad);
        const entry =
          postponeBoundary &&
          quad &&
          from &&
          screenEntranceCandidates(from, quad, ENTRANCE_INSET_MM)[0]?.target;
        return {
          screenId: e.target.id,
          name: e.target.name,
          calibrated: Boolean(e.calibration),
          ...(e.cameraMappingChanged ? { cameraMappingChanged: true } : {}),
          startsHere: Boolean(index === 0 && quad && insideQuad(tip, quad, 0)),
          expectedCenterMm: expected,
          ...(entry && { expectedEntryMm: entry }),
          expectedSource: quad
            ? 'calibration'
            : expected
              ? 'estimate'
              : undefined,
        };
      }),
    };
  }
  async start(input: {
    cameraId: string;
    planVersion: string;
    firstScreenId?: string;
    /** Use false only for the deprecated pre-calibration boundary probe. */
    postponeBoundary?: boolean;
    routeClearConfirmed?: boolean;
    horizontalConfirmed: boolean;
    compliantSetupConfirmed?: boolean;
    samplingMode?: CalibrationBatchSamplingMode;
    acceptance?: 'manual' | 'automatic';
    drawLogo?: boolean;
    referenceModel?: ViewpointModelConfig;
    referenceBackupModel?: ViewpointModelConfig;
    startWithBackup?: boolean;
  }) {
    if (this.active)
      throw new RobotArmError(
        'BUSY',
        'A calibration batch is already active',
        409,
      );
    this.starting = true;
    const launchRevision = this.launchRevision;
    try {
      const postponeBoundary = input.postponeBoundary === true;
      const reviewed = this.postponedBoundaryPlan;
      if (postponeBoundary && input.routeClearConfirmed !== true)
        throw new RobotArmError(
          'CONFIRMATION_REQUIRED',
          'Confirm the approach, transfer and return paths for this batch.',
          409,
        );
      if (postponeBoundary && reviewed?.version !== input.planVersion)
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Review the calibration plan again before starting.',
          409,
        );
      const { samplingMode = 'standard' } = input;
      if (samplingMode !== 'standard' && samplingMode !== 'slide')
        throw new RobotArmError('INVALID_ARGUMENT', 'Unknown sampling mode');
      if (input.drawLogo !== undefined && typeof input.drawLogo !== 'boolean')
        throw new RobotArmError(
          'INVALID_ARGUMENT',
          'drawLogo must be a boolean',
        );
      this.assertNoScreenCalibration();
      const plan = await this.plan(
        input.cameraId,
        input.firstScreenId,
        postponeBoundary,
        { reviewed: postponeBoundary ? reviewed : undefined },
      );
      if (input.planVersion !== plan.version)
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Review the calibration plan again before starting.',
          409,
        );
      if (
        input.horizontalConfirmed !== true ||
        (samplingMode === 'slide' && input.compliantSetupConfirmed !== true)
      )
        throw new RobotArmError(
          'CONFIRMATION_REQUIRED',
          'Confirm fixed screens and a compliant tip for Fast before starting',
          409,
        );
      const selected = this.selection(input.cameraId);
      const referenceModel =
        input.referenceModel === undefined
          ? undefined
          : requireViewpointModel(input.referenceModel);
      const referenceBackupModel =
        input.referenceBackupModel === undefined
          ? undefined
          : requireViewpointModel(input.referenceBackupModel);
      if (postponeBoundary && !referenceModel)
        throw new RobotArmError(
          'VISION_UNAVAILABLE',
          'Complete the VLM model settings first.',
          409,
        );
      if (
        (referenceBackupModel && !referenceModel) ||
        (input.startWithBackup && !referenceBackupModel)
      )
        throw new RobotArmError(
          'INVALID_ARGUMENT',
          'Set up the primary and backup vision models before starting.',
          409,
        );
      const side = referenceModel
        ? await this.devices.dualCameraScreens.sideCamera(input.cameraId)
        : undefined;
      if (referenceModel && !side)
        throw new RobotArmError(
          'VISION_UNAVAILABLE',
          'Set the screen camera to Overhead and assign exactly one Eye-level camera.',
          409,
        );
      const pose = await this.runtime.assertCalibrationMotionReady(
        selected.toolProfileId,
      );
      if (
        postponeBoundary &&
        (!reviewed ||
          reviewed.version !== plan.version ||
          distance(reviewed.pose.positionMm, pose.positionMm) > 0.5 ||
          quaternionDistance(reviewed.pose.orientation, pose.orientation) >
            Math.PI / 360)
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The starting pose changed. Review the calibration plan again.',
          409,
        );
      const contextVersion = this.contextVersion(input.cameraId);
      const sharedSafePosition = this.savedSharedPosition(input.cameraId);
      this.assertLaunchCurrent(launchRevision);
      this.stopRevision = this.runtime.stopRevision;
      this.referenceModel = referenceModel;
      this.referenceBackupModel = referenceBackupModel;
      this.referenceUsingBackup = input.startWithBackup === true;
      this.visionRecoveryChoice = undefined;
      this.operatorClearance = undefined;
      this.referenceModelFailed = false;
      this.verifiedReferenceStart = undefined;
      this.referenceGuidance = undefined;
      this.motionPreview = undefined;
      const startedAt = Date.now();
      this.startTelemetry();
      this.state = {
        id: randomUUID(),
        revision: 0,
        cameraId: input.cameraId,
        robotProfileId: selected.robotProfileId,
        toolProfileId: selected.toolProfileId,
        status: 'running',
        startedAt,
        stage: 'preparing',
        phaseStartedAt: startedAt,
        currentIndex: 0,
        samplingMode,
        ...(postponeBoundary && {
          postponeBoundary: true as const,
          postCalibrationSideCameraId: side?.id,
          postCalibrationBoundary: 'pending' as const,
        }),
        automaticReference: referenceModel ? true : undefined,
        compliantSetupConfirmed: samplingMode === 'slide' ? true : undefined,
        usesSharedSafePosition: true,
        sharedSafePosition,
        acceptance: input.acceptance ?? 'automatic',
        drawLogo: input.drawLogo,
        planVersion: plan.version,
        contextVersion,
        items: plan.screens.map((s) => ({
          deviceId: s.screenId,
          screenId: s.screenId,
          name: s.name,
          status: 'pending',
          attempts: 0,
          runIds: [],
          ...(input.drawLogo === true && {
            logoDetails: { status: 'not-started' as const },
          }),
        })),
      };
      const batchId = this.state.id;
      this.postponedBoundaryStart =
        postponeBoundary && side
          ? {
              batchId,
              pose,
              sideCameraId: side.id,
              stopRevision: this.stopRevision,
            }
          : undefined;
      this.postponedBoundaryPlan = undefined;
      this.retainedBoundaryMotion = undefined;
      await this.update(() => {});
      if (postponeBoundary) {
        try {
          this.assertLaunchCurrent(launchRevision);
          await this.runtime.authorizePostponedBoundaryBatch(batchId, pose);
        } catch (error) {
          await this.update(() => {
            if (this.state?.id !== batchId || this.state.status !== 'running')
              return;
            this.state.status = 'failed';
            this.state.error =
              error instanceof Error ? error.message : String(error);
          });
          throw error;
        }
      }
      this.launch(launchRevision);
      return this.read();
    } finally {
      this.starting = false;
    }
  }
  private async capturePreviewFrame(cameraId: string) {
    const owner = `model-check:${randomUUID()}`;
    const camera = await this.devices.cameras.acquire(cameraId, owner);
    try {
      const jpeg = await camera.rawFrame();
      return { jpeg, capturedAt: Date.now() };
    } finally {
      await this.devices.cameras.release(cameraId, owner);
    }
  }

  async checkProbeStart(
    cameraId: string,
    sideCameraId: string,
    value: unknown,
    signal: AbortSignal,
    screenId?: string,
  ): Promise<CalibrationProbeStartCheck> {
    this.assertNoScreenCalibration();
    if (this.active)
      throw new RobotArmError(
        'BUSY',
        'Stop the batch before checking the model.',
        409,
      );
    if (
      screenId &&
      !this.devices
        .screens()
        .some(
          (screen) => screen.id === screenId && screen.cameraId === cameraId,
        )
    )
      throw new RobotArmError(
        'STALE_CONTEXT',
        'Refresh the screen selection before checking the screen entry.',
        409,
      );
    const markerIds = screenId ? this.devices.markerCodes(screenId) : undefined;
    let model: ViewpointModelConfig | undefined;
    let modelError: RobotArmError | undefined;
    try {
      model = requireViewpointModel(value);
    } catch (error) {
      if (!markerIds || !isRobotArmError(error)) throw error;
      modelError = error;
    }
    const side = await this.devices.dualCameraScreens.sideCamera(cameraId);
    if (!side || side.id !== sideCameraId)
      throw new RobotArmError(
        'STALE_CONTEXT',
        'Refresh the eye-level preview before checking the screen entry.',
        409,
      );
    const [overhead, eyeLevel] = await Promise.all([
      this.capturePreviewFrame(cameraId),
      this.capturePreviewFrame(side.id),
    ]);
    const capturedAt = new Date(
      Math.max(overhead.capturedAt, eyeLevel.capturedAt),
    ).toISOString();
    signal.throwIfAborted();
    const markerCoverage = async () => {
      if (!markerIds) return;
      const fitIds = markerIds.filter(
        (_, i) => CALIBRATION_MARKERS[i]?.purpose === 'fit',
      );
      const checkIds = markerIds.filter(
        (_, i) => CALIBRATION_MARKERS[i]?.purpose === 'check',
      );
      const [overheadCoverage, sideCoverage] = await Promise.all(
        [overhead, eyeLevel].map(({ jpeg }) =>
          readProbeMarkerCoverage(jpeg, fitIds, checkIds, signal),
        ),
      );
      return { fitIds, overhead: overheadCoverage, side: sideCoverage };
    };
    const readTips = async () => {
      if (!model) return { error: modelError };
      // Leave time to return the local marker reading if the model stalls.
      const tipSignal = markerIds
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : signal;
      try {
        const frames = await Promise.all(
          [overhead, eyeLevel].map(({ jpeg }) => prepareModelFrame(jpeg)),
        );
        return { tips: await readProbeStartTips(frames, model, tipSignal) };
      } catch (error) {
        return { error: modelFailure(error) };
      }
    };
    const [coverage, observation] = await Promise.all([
      markerCoverage(),
      readTips(),
    ]);
    signal.throwIfAborted();
    if (observation.error && !coverage) throw observation.error;
    const overheadTip = observation.tips?.overheadTip;
    const frame = overheadTip && jpegSize(overhead.jpeg);
    const entrances =
      overheadTip && frame
        ? this.mappedTargets(cameraId).flatMap((target) => {
            const correction = this.devices.entries
              .get(target.id)
              ?.camera.getCorrection();
            if (
              !correction ||
              correction.sourceWidth !== frame.width ||
              correction.sourceHeight !== frame.height
            )
              return [];
            const nearest = overheadEntranceCandidates(overheadTip, correction)
              .candidates[0];
            return nearest
              ? [
                  {
                    screenId: target.id,
                    name: target.name,
                    edgeIndex: nearest.edgeIndex,
                    edge: nearest.edge,
                    target: nearest.target,
                  },
                ]
              : [];
          })
        : [];
    return {
      capturedAt,
      ...(observation.tips ?? { overheadTip: null, sideTip: null }),
      ...(observation.error && { tipError: observation.error.message }),
      ...(coverage && { markerCoverage: coverage }),
      ...(frame &&
        entrances.length && {
          entrancePreview: { ...frame, screens: entrances },
        }),
    };
  }

  /**
   * A real two-image check before the batch owns the workstation. A broken
   * key, model name or endpoint must stop the run here, not on screen three.
   */
  async checkReferenceModel(
    cameraId: string,
    value: unknown,
    signal: AbortSignal,
    backupValue?: unknown,
  ) {
    signal.throwIfAborted();
    if (this.active)
      throw new RobotArmError(
        'BUSY',
        'Stop the batch before checking the model.',
        409,
      );
    const model = requireViewpointModel(value);
    const backup =
      backupValue === undefined
        ? undefined
        : requireViewpointModel(backupValue);
    const dualCheckSignal = backup
      ? AbortSignal.any([signal, AbortSignal.timeout(40_000)])
      : signal;
    const side = await this.devices.dualCameraScreens.sideCamera(cameraId);
    if (!side)
      throw new RobotArmError(
        'VISION_UNAVAILABLE',
        'Assign exactly one Eye-level camera before checking the model.',
        409,
      );
    const frames: { cameraId: string; jpeg: Buffer }[] = [];
    for (const id of [cameraId, side.id]) {
      if (signal.aborted) throw modelFailure(signal.reason);
      const captured = await this.capturePreviewFrame(id);
      const { jpeg } = await prepareModelFrame(captured.jpeg);
      frames.push({
        cameraId: `camera-${frames.length + 1}`,
        jpeg,
      });
    }
    const checkModel = (
      candidate: ViewpointModelConfig,
      checkSignal: AbortSignal,
    ) =>
      classifyCameraViewpoints({
        frames,
        model: candidate,
        signal: checkSignal,
        retrySocketFailure: true,
        onTrace: (trace) =>
          logReferenceModelTrace(
            `batch=${this.state?.id ?? '-'} camera=${cameraId}`,
            trace,
          ),
      });
    try {
      if (!backup) {
        await checkModel(model, signal);
        signal.throwIfAborted();
        return { ok: true as const };
      }
      const [primary, standby] = await Promise.allSettled(
        [model, backup].map((candidate) =>
          checkModel(candidate, dualCheckSignal),
        ),
      );
      signal.throwIfAborted();
      if (primary.status === 'rejected' && standby.status === 'rejected')
        return {
          ok: false as const,
          primaryError: modelFailure(primary.reason).message,
          backupError: modelFailure(standby.reason).message,
        };
      return {
        ok: true as const,
        backupReady: standby.status === 'fulfilled',
        usingBackup: primary.status === 'rejected',
        ...(standby.status === 'rejected' && {
          backupError: modelFailure(standby.reason).message,
        }),
      };
    } catch (error) {
      throw modelFailure(error);
    }
  }
  /** Names the attempt that the `Reference positioning timing` line keys on. */
  private logReferenceModel(screenId: string, trace: VisionTrace) {
    logReferenceModelTrace(
      `batch=${this.state?.id ?? '-'} screen=${screenId} attempt=${this.activeAttempt?.id ?? '-'}`,
      trace,
    );
  }
  private attachRecoveryAdvisor(host: CalibrationHost, deviceId: string) {
    if (typeof host.service.setRecoveryAdvisor !== 'function') return;
    const model = this.referenceUsingBackup
      ? (this.referenceBackupModel ?? this.referenceModel)
      : this.referenceModel;
    if (!model) {
      host.service.setRecoveryAdvisor();
      return;
    }
    const camera = this.devices.entries.get(deviceId)?.camera;
    host.service.setRecoveryAdvisor(
      createCalibrationRecoveryAdvisor({
        model,
        memory: this.getRecoveryMemory(),
        captureOverheadFrame: async () =>
          camera?.rawFrame().catch(() => undefined),
        onTrace: (trace) =>
          logReferenceModelTrace(
            `batch=${this.state?.id ?? '-'} screen=${deviceId} recovery`,
            trace,
          ),
        onError: (error) =>
          console.warn(
            `calibration recovery planner failed for ${deviceId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
      }),
    );
  }
  private assertLaunchCurrent(revision: number) {
    if (revision !== this.launchRevision)
      throw new RobotArmError('STALE_CONTEXT', 'The batch was stopped.', 409);
  }
  private launch(
    revision: number,
    mode: 'automatic' | 'manual' | 'debug' | 'recheck' = 'automatic',
    restoredParkingStart?: PostponedBoundaryStart,
  ) {
    this.assertLaunchCurrent(revision);
    this.boundaryRetry?.controller.abort();
    const state = this.state!;
    const telemetry = this.telemetry;
    this.abort = new AbortController();
    this.choice = undefined;
    this.safetyStop = undefined;
    this.stopFailed = false;
    const debug: SharedParkingDebug | undefined =
      mode === 'debug' || mode === 'recheck'
        ? { status: 'running' }
        : undefined;
    this.sharedParkingDebug = debug;
    this.task = this.devices.arm
      .calibrationBatchForDevices(
        state.id,
        async (signal) => {
          this.ownsQueue = true;
          try {
            await this.assertPerspectives(state.cameraId!);
            if (!restoredParkingStart) this.check(signal);
            if (state.contextVersion !== this.contextVersion(state.cameraId!))
              throw new RobotArmError(
                'STALE_CONTEXT',
                'Review the calibration plan again before starting.',
                409,
              );
            if (restoredParkingStart) {
              signal.throwIfAborted();
              const actual = await this.runtime.assertCalibrationMotionReady(
                state.toolProfileId!,
              );
              signal.throwIfAborted();
              this.runtime.assertStopRevision(
                restoredParkingStart.stopRevision,
              );
              if (
                distance(
                  actual.positionMm,
                  restoredParkingStart.pose.positionMm,
                ) > 0.5 ||
                quaternionDistance(
                  actual.orientation,
                  restoredParkingStart.pose.orientation,
                ) >
                  Math.PI / 360
              )
                throw new RobotArmError(
                  'STALE_CONTEXT',
                  'The arm moved. Reconfirm the parking path.',
                  409,
                );
              this.runtime.authorizePostponedBoundaryBatch(
                state.id,
                restoredParkingStart.pose,
              );
              this.postponedBoundaryStart = restoredParkingStart;
              this.check(signal);
            }
            if (debug) {
              const { parked, guard } = await this.findSharedParking(
                state,
                signal,
                {
                  debug,
                  recheck: mode === 'recheck',
                },
              );
              guard();
              debug.pose = parked.pose;
              if ('screens' in parked.visibility)
                debug.visibility = parked.visibility;
              debug.status = 'completed';
              return { value: undefined };
            }
            const run = () => this.run(signal, mode === 'manual');
            const last = await (telemetry
              ? runWithCalibrationTelemetry(telemetry, run)
              : run());
            return { value: undefined, lastCalibration: last };
          } finally {
            try {
              await this.safetyStop;
            } finally {
              this.ownsQueue = false;
            }
          }
        },
        this.abort.signal,
      )
      .catch(async (error) => {
        if (debug) {
          if (debug.status === 'running') {
            const stopped =
              this.abort?.signal.aborted ||
              this.runtime.stopRevision !== this.stopRevision;
            debug.status = stopped ? 'stopped' : 'failed';
            if (!stopped)
              debug.error =
                error instanceof Error ? error.message : String(error);
          }
          return;
        }
        await this.update(() => {
          state.status = this.stopFailed ? 'failed' : 'stopped';
          state.error = error instanceof Error ? error.message : String(error);
          const row = state.items[state.currentIndex];
          if (row && !terminal(row.status)) row.status = 'stopped';
        });
      })
      .finally(() => {
        this.task = undefined;
        this.abort = undefined;
      });
  }
  private check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.state) this.confirmedPostponedStart(this.state);
    const attempt = this.activeAttempt;
    if (
      this.runtime.stopRevision !== this.stopRevision &&
      attempt?.host.service.followsAutomaticSamplingStop?.(
        attempt.id,
        this.stopRevision!,
      )
    )
      this.stopRevision = this.runtime.stopRevision;
    this.runtime.assertStopRevision(this.stopRevision!);
  }
  private async wait(signal: AbortSignal) {
    this.check(signal);
    await delay(150, undefined, { signal });
    this.check(signal);
  }
  private async waitForPhone(host: CalibrationHost, signal: AbortSignal) {
    const state = this.state!;
    const row = state.items[state.currentIndex];
    if (!host.service.setup().prepared)
      throw new RobotArmError(
        'SETUP_REQUIRED',
        'Save tool configuration first',
        409,
      );
    if (!host.service.setup().phoneConnected)
      await this.devices.markerCalibration.resumeBoundPage(host);
    const deadline = performance.now() + 15_000;
    while (!host.service.setup().phoneConnected && !this.choice) {
      if (performance.now() >= deadline)
        throw new RobotArmError(
          'PHONE_UNAVAILABLE',
          'Open the phone page and retry this step',
          409,
        );
      if (row.status !== 'awaiting-mapping')
        await this.update(() => {
          state.status = 'waiting';
          row.status = 'awaiting-mapping';
          row.note = 'Keep the phone page visible and fullscreen';
        });
      await this.wait(signal);
    }
    this.check(signal);
  }
  private async ensureBatchMapping(host: CalibrationHost, signal: AbortSignal) {
    const state = this.state!;
    if (state.status === 'waiting')
      await this.update(() => {
        const row = state.items[state.currentIndex];
        state.status = 'running';
        row.status = 'preparing';
        row.note = undefined;
      });
    this.check(signal);
    if (!host.service.setup().mapping) {
      await host.alignForBatch(signal, state.samplingMode === 'slide', {
        reuseAppliedPerspective: true,
      });
      this.check(signal);
      const contextVersion = this.contextVersion(state.cameraId!);
      if (state.transfer && contextVersion !== state.contextVersion)
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Review the calibration plan again before starting.',
          409,
        );
      state.contextVersion = contextVersion;
    }
    const setup = host.service.setup();
    if (!setup.phoneConnected || !setup.mapping)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Keep the phone page visible and fullscreen',
        409,
      );
  }
  private async prepareCamera(signal: AbortSignal) {
    const state = this.state!;
    const cameraId = state.cameraId!;
    const prepared: CalibrationHost[] = [];
    for (let index = 0; index < state.items.length; index++) {
      this.check(signal);
      const row = state.items[index];
      if (terminal(row.status)) continue;
      await this.update(() => {
        state.currentIndex = index;
        state.status = 'running';
        row.status = 'preparing';
      });
      const host = await this.devices.ensureHost(row.deviceId);
      this.attachRecoveryAdvisor(host, row.deviceId);
      await this.waitForPhone(host, signal);
      const choice = this.choice;
      this.choice = undefined;
      if (choice === 'retry') {
        index--;
        continue;
      }
      if (!choice) {
        await this.ensureBatchMapping(host, signal);
        prepared.push(host);
      }
      await this.update(() => {
        state.status = 'running';
        row.status = choice === 'skip' ? 'skipped' : 'pending';
        row.note = undefined;
      });
    }
    if (!prepared.length) return;
    await this.update(() => {
      state.currentIndex = state.items.findIndex(
        (row) => !terminal(row.status),
      );
    });
    this.check(signal);
    for (const host of prepared) {
      const setup = host.service.setup();
      if (!setup.phoneConnected || !setup.mapping)
        throw new RobotArmError(
          'MAPPING_REQUIRED',
          'Keep the phone page visible and fullscreen',
          409,
        );
    }
    await this.update(() => {
      const row = state.items[state.currentIndex];
      row.status = 'preparing';
      row.note = 'Optimizing camera image quality';
    });
    this.check(signal);
    await this.ensureBatchImaging(
      cameraId,
      state.items
        .filter((row) => !terminal(row.status))
        .map((row) => row.deviceId),
    );
    this.check(signal);
  }
  private async ensureBatchImaging(
    cameraId: string,
    deviceIds: readonly string[],
  ) {
    const missing: string[] = [];
    for (const deviceId of deviceIds) {
      const host = await this.devices.ensureHost(deviceId);
      const imaging = host.service.setup().imaging;
      if (!imaging || !['ready', 'unsupported'].includes(imaging.state))
        missing.push(deviceId);
    }
    if (missing.length)
      await this.devices.calibrateCameraImaging(cameraId, missing);
  }

  private async locateReference(
    host: CalibrationHost,
    attemptId: string,
    signal: AbortSignal,
    guidance: CalibrationReferenceGuidance,
  ) {
    const state = this.state!;
    const cameraId = state.cameraId!;
    const postponedStart = this.confirmedPostponedStart(state);
    const primary = requireViewpointModel(this.referenceModel);
    const backup = this.referenceBackupModel;
    let model = this.referenceUsingBackup && backup ? backup : primary;
    guidance.usingBackupModel = model === backup ? true : undefined;
    // Marker decoding can finish after this row has advanced to another screen.
    const row = state.items[state.currentIndex];
    const attemptNumber = row.attempts;
    const selection = this.selection(cameraId);
    const store = this.runtime.profileStore;
    const teaching = store.installationTeaching(selection);
    if (!teaching && !postponedStart)
      throw new RobotArmError(
        'INSTALLATION_TEACHING_REQUIRED',
        'Save the installation safe start and camera-side boundary.',
        409,
      );
    const deviceId = host.deviceId;
    const confirmed = this.operatorClearance;
    this.operatorClearance = undefined;
    const correction = this.devices.entries
      .get(deviceId)
      ?.camera.getCorrection();
    if (!correction)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Apply the screen perspective results first',
        409,
      );
    const entries = this.entries(cameraId);
    const entry = entries.find(({ target }) => target.id === deviceId);
    const tool = store.getTool(selection.toolProfileId);
    const saved = entry?.calibration &&
      entry.screen && {
        centerContact: screenPoseMm(
          entry.calibration,
          tool,
          {
            x: entry.screen.physicalWidthMm / 2,
            y: entry.screen.physicalHeightMm / 2,
          },
          0,
        ),
        widthMm: entry.screen.physicalWidthMm,
        heightMm: entry.screen.physicalHeightMm,
      };
    const startPositions = [
      postponedStart?.pose,
      teaching?.referencePose,
      state.sharedSafePosition,
      this.verifiedReferenceStart,
      ...entries.map(({ calibration }) => calibration?.observationPose),
    ].filter((pose) => pose !== undefined);
    const firstFit = entries.find(
      ({ calibration }) => calibration,
    )?.calibration;
    const estimate =
      !saved && firstFit ? this.estimates(cameraId).get(deviceId) : undefined;
    const estimated =
      teaching &&
      estimate &&
      firstFit &&
      (() => {
        const [tl, tr, br, bl] = estimate.quad;
        const length = (a: typeof tl, b: typeof tl) =>
          Math.hypot(a.x - b.x, a.y - b.y);
        return {
          centerContact: flangePose(
            { ...estimate.center, z: firstFit.origin.z },
            teaching.referencePose.orientation,
            tool.offsetMm,
          ),
          widthMm: (length(tl, tr) + length(bl, br)) / 2,
          heightMm: (length(tl, bl) + length(tr, br)) / 2,
        };
      })();
    const outline = {
      outline: pageOrderedQuad(correction.points, correction.rotation).map(
        ({ x, y }) => ({
          x: (1000 * x) / correction.sourceWidth,
          y: (1000 * y) / correction.sourceHeight,
        }),
      ),
    };
    const source = postponedStart ? outline : (saved ?? (estimated || outline));
    const geometryKey = semanticJson(correction);
    const associations = this.devices.dualCameraScreens;
    let views = await associations.read(cameraId);
    if (
      !views.screens.some(
        (screen) =>
          screen.screenId === deviceId && screen.status === 'associated',
      )
    )
      views = await associations.associate(cameraId, [deviceId], signal, () =>
        this.check(signal),
      );
    this.check(signal);
    const observed = views.screens.find(
      ({ screenId }) => screenId === deviceId,
    );
    if (!views.sideCamera || observed?.status !== 'associated')
      throw new RobotArmError(
        'VISION_UNAVAILABLE',
        'The screen needs a verified eye-level association before locating its reference.',
        409,
        { screenId: deviceId, association: observed?.status },
      );
    const sideId = views.sideCamera.id;
    if (postponedStart && postponedStart.sideCameraId !== sideId)
      throw new RobotArmError(
        'STALE_CONTEXT',
        'The camera settings or screen mapping changed',
        409,
      );
    const owner = `batch-reference:${state.id}:${attemptId}`;
    const side = await this.devices.cameras.acquire(sideId, owner);
    const bootstrap = Boolean(postponedStart) || (!saved && !estimated);
    let modelRequestCount = 0;
    const activeVisionRequests = new Map<symbol, number>();
    const updateVisionRequest = () => {
      if (!modelRequestCount || this.referenceGuidance !== guidance) return;
      guidance.visionRequest = {
        count: modelRequestCount,
        startedAt: activeVisionRequests.size
          ? Math.min(...activeVisionRequests.values())
          : undefined,
      };
    };
    const visionRequestStarted = (request: symbol) => {
      modelRequestCount++;
      activeVisionRequests.set(request, Date.now());
      updateVisionRequest();
    };
    const visionRequestFinished = (request: symbol) => {
      if (activeVisionRequests.delete(request)) updateVisionRequest();
    };
    let visionReadSucceeded = false;
    const landingSession: ReferenceLandingSession = {};
    const trackingMode = process.env.MIDSCENE_ARM_REFERENCE_TRACKING;
    const trackingTrial: ReferenceTrackingTrial | undefined =
      postponedStart && trackingMode !== 'off'
        ? {
            mode: trackingMode === 'single-step' ? 'single-step' : 'shadow',
            onRecheck: () => {
              if (!signal.aborted && this.referenceGuidance === guidance)
                guidance.phase = 'checking-tracking-scene';
            },
          }
        : undefined;
    const recoverVision = async (
      reason: 'timeout' | 'network',
      observationSignal: AbortSignal,
    ) => {
      const recoverySignal = AbortSignal.any([signal, observationSignal]);
      this.check(recoverySignal);
      const now = Date.now();
      const recovery: CalibrationVisionRecovery = guidance.visionRecovery ?? {
        status: 'retrying',
        reason,
        attempt: 0,
        deadlineAt: now + VISION_RECOVERY_WINDOW_MS,
      };
      recovery.reason = reason;
      guidance.visionRecovery = recovery;
      if (now >= recovery.deadlineAt) {
        await this.update(() => {
          recovery.status = 'waiting';
          state.status = 'waiting';
        });
        while (!this.visionRecoveryChoice) await this.wait(recoverySignal);
        this.check(recoverySignal);
        const choice = this.visionRecoveryChoice;
        if (choice === 'manual') return false;
        await this.update(() => {
          recovery.status = 'retrying';
          recovery.deadlineAt = Date.now() + VISION_RECOVERY_WINDOW_MS;
          state.status = 'running';
        });
        this.visionRecoveryChoice = undefined;
      }
      if (recovery.attempt > 0 && backup && model === primary) {
        model = backup;
        guidance.usingBackupModel = true;
      }
      recovery.attempt++;
      recovery.usingBackup = model === backup;
      await delay(
        Math.min(
          VISION_RETRY_INTERVAL_MS,
          Math.max(0, recovery.deadlineAt - Date.now()),
        ),
        undefined,
        { signal: recoverySignal },
      );
      this.check(recoverySignal);
      const current = await associations.read(cameraId);
      const currentScreen = current.screens.find(
        ({ screenId }) => screenId === deviceId,
      );
      if (
        current.sideCamera?.id !== sideId ||
        currentScreen?.status !== 'associated' ||
        semanticJson(currentScreen.region) !== semanticJson(observed.region)
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The camera settings or screen mapping changed',
          409,
        );
      this.check(recoverySignal);
      return true;
    };
    /*
     * The eye-level reading drives the search, but it is also the only evidence
     * of what the model saw. Keep the latest attempt for the live preview so a
     * failure can be read from the image it judged instead of a bare message.
     */
    const inspect: Parameters<CalibrationHost['locateReference']>[2] = async (
      observation,
    ) => {
      if (
        trackingTrial?.mode === 'shadow' &&
        observation.landingCheck?.localTracking &&
        guidance.phase === 'tracking-landing'
      )
        guidance.phase = 'locating-landing';
      const updateDebug = !observation.overheadTipDetail?.only;
      const previousTip = guidance.overheadTip;
      const entrance =
        observation.clearanceCheck && !observation.clearanceLift && previousTip
          ? overheadEntranceCandidates(previousTip, correction)
          : undefined;
      const [nearest, next] = entrance?.candidates ?? [];
      if (nearest && guidance.entryPreview?.status !== 'selected') {
        const target = overheadPoint(nearest.target, correction);
        if (target)
          guidance.entryPreview = {
            edgeIndex: nearest.edgeIndex,
            status: 'candidate',
            target,
            edge: overheadEntranceEdge(nearest.edgeIndex, correction),
          };
      }
      const ambiguous =
        entrance && next && next.distance - nearest.distance <= entrance.inset
          ? entrance.candidates
          : [];
      const deadline = guidance.visionRecovery?.deadlineAt;
      const remaining =
        deadline === undefined ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0)
        throw modelFailure(new Error('Vision recovery timed out.'));
      const budget =
        remaining === undefined ? undefined : AbortSignal.timeout(remaining);
      const modelObservation = {
        ...observation,
        localReferenceTracking: trackingTrial,
        ...(budget && {
          signal: AbortSignal.any([observation.signal, budget]),
        }),
        ...(ambiguous.length && {
          entryCandidates: ambiguous.map(({ id, target }) => ({
            id,
            overhead: {
              x: (target.x * 1000) / correction.sourceWidth,
              y: (target.y * 1000) / correction.sourceHeight,
            },
          })),
        }),
      };
      let requestedModel = false;
      let requestNumber = 0;
      const observationModel = model;
      const visionRequest = Symbol();
      try {
        const outcome = await logReferenceObservation(
          {
            auditFile: this.runtime.auditStore?.filePath,
            attemptId,
            screenId: deviceId,
          },
          modelObservation,
          verifyReferenceObservation(
            modelObservation,
            observationModel,
            observed.region,
            fetch,
            (trace) => this.logReferenceModel(deviceId, trace),
            landingSession,
            () => {
              visionRequestStarted(visionRequest);
              requestNumber = modelRequestCount;
              requestedModel = true;
            },
            (text) => {
              if (
                modelObservation.signal.aborted ||
                this.referenceGuidance !== guidance ||
                this.activeAttempt?.id !== attemptId ||
                requestNumber < (guidance.modelSummary?.request ?? 0)
              )
                return;
              guidance.modelSummary = {
                at: new Date().toISOString(),
                model: observationModel.modelName,
                request: requestNumber,
                text: text.replaceAll(
                  observationModel.apiKey.trim(),
                  '[REDACTED]',
                ),
              };
            },
          ),
        );
        visionRequestFinished(visionRequest);
        budget?.throwIfAborted();
        if (updateDebug) {
          visionReadSucceeded = requestedModel;
          const currentTip = outcome.overheadTip;
          const sameEntranceArea =
            entrance &&
            previousTip &&
            currentTip &&
            Math.hypot(
              ((currentTip.x - previousTip.x) * correction.sourceWidth) / 1000,
              ((currentTip.y - previousTip.y) * correction.sourceHeight) / 1000,
            ) <= entrance.inset;
          guidance.entryAssessment = sameEntranceArea
            ? outcome.entryAssessment?.flatMap(({ id, status }) => {
                const candidate = ambiguous.find((entry) => entry.id === id);
                return candidate
                  ? [{ edgeIndex: candidate.edgeIndex, status }]
                  : [];
              })
            : undefined;
          await this.recordReferenceDebug(guidance, outcome.debug, observation);
        }
        return outcome;
      } catch (error) {
        if (trackingTrial) trackingTrial.anchor = undefined;
        if (budget?.aborted && !observation.signal.aborted)
          throw modelFailure(budget.reason);
        if (updateDebug && !signal.aborted) {
          const debug = isRobotArmError(error)
            ? (error.details?.referenceObservation as
                | ReferenceObservationDebug
                | undefined)
            : undefined;
          await this.recordReferenceDebug(
            guidance,
            debug ?? {
              at: new Date().toISOString(),
              model: model.modelName,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
            observation,
          );
        }
        throw error;
      } finally {
        visionRequestFinished(visionRequest);
      }
    };
    try {
      return await host.locateReference(
        attemptId,
        side,
        inspect,
        signal,
        () => {
          this.check(signal);
          if (
            semanticJson(
              this.devices.entries.get(deviceId)?.camera.getCorrection(),
            ) !== geometryKey
          )
            return undefined;
          return { ...source, key: geometryKey, startPositions };
        },
        // The first uncalibrated screen has no taught corridor yet: the
        // operator placed it and the eye-level search starts from there.
        {
          bootstrap,
          localReferenceTracking: Boolean(trackingTrial),
          onEntry: ({ edgeIndex, target: pagePoint }) => {
            if (this.referenceGuidance !== guidance || signal.aborted) return;
            try {
              const page = [
                { x: 0, y: 0 },
                { x: 1000, y: 0 },
                { x: 1000, y: 1000 },
                { x: 0, y: 1000 },
              ];
              const image = pageOrderedQuad(
                correction.points,
                correction.rotation,
              );
              const pixel = applyHomography(
                computeHomography(page, [...image]),
                pagePoint,
              );
              const target = overheadPoint(pixel, correction);
              if (target)
                guidance.entryPreview = {
                  edgeIndex,
                  status: 'selected',
                  target,
                  edge: overheadEntranceEdge(edgeIndex, correction),
                };
            } catch {
              guidance.entryPreview = undefined;
            }
          },
          onVisionFailure: recoverVision,
          preferredEntryEdge: () =>
            guidance.entryAssessment?.find(({ status }) => status === 'visible')
              ?.edgeIndex,
          blockedEntryEdges: () =>
            guidance.entryAssessment?.flatMap(({ status, edgeIndex }) =>
              status === 'blocked' ? [edgeIndex] : [],
            ) ?? [],
          onVisionReadSucceeded: () => {
            if (!visionReadSucceeded) return;
            guidance.visionRecovery = undefined;
            this.referenceUsingBackup = model === backup;
          },
          readModelRequestCount: () => modelRequestCount,
          onProbeProgress: (progress) => {
            if (
              !signal.aborted &&
              this.state === state &&
              this.activeAttempt?.id === attemptId &&
              this.referenceGuidance === guidance
            )
              guidance.probeProgress = progress;
          },
          onReferenceCameraWitness: (witness) => {
            if (
              signal.aborted ||
              this.state !== state ||
              this.activeAttempt?.id !== attemptId
            )
              return;
            if (this.referenceCameraWitnesses?.batchId !== state.id)
              this.referenceCameraWitnesses = {
                batchId: state.id,
                samples: [],
              };
            const samples = this.referenceCameraWitnesses.samples.filter(
              (sample) =>
                sample.deviceId !== deviceId || sample.attemptId === attemptId,
            );
            samples.push({ ...witness, deviceId, attemptId });
            if (samples.length > 16) samples.shift();
            this.referenceCameraWitnesses.samples = samples;
          },
          onProbeProjection: (diagnostic) => {
            guidance.probeProjection = diagnostic;
            if (!diagnostic && guidance.probeSupplement)
              guidance.probeSupplement = {
                ...guidance.probeSupplement,
                completed: true,
              };
          },
          onProbeSupplement: (progress) => {
            if (
              signal.aborted ||
              this.state !== state ||
              this.activeAttempt?.id !== attemptId ||
              this.referenceGuidance !== guidance
            )
              return;
            guidance.probeSupplement = progress;
          },
          readMarkerProbeTips: async (frames, tipSignal) => {
            const visionRequest = Symbol();
            try {
              return await markerProbeTipReader(model, () => {
                visionRequestStarted(visionRequest);
              })(frames, tipSignal);
            } finally {
              visionRequestFinished(visionRequest);
            }
          },
          onMarkerProbeShadow: (summary) => {
            if (
              signal.aborted ||
              this.state !== state ||
              row.attempts !== attemptNumber ||
              row.status === 'stopped' ||
              row.status === 'skipped' ||
              row.status === 'pending' ||
              state.status === 'stopping' ||
              state.status === 'stopped'
            )
              return;
            if (this.activeAttempt?.id === attemptId)
              guidance.markerProbeShadow = { ...summary };
            if (
              summary.status === 'verified' ||
              summary.status === 'rejected'
            ) {
              const result = { ...summary };
              row.markerProbeShadow = result;
              const snapshot = structuredClone(state);
              // Keep an optional late result ordered with queue writes, including
              // the final batch snapshot. A telemetry write must not stop motion.
              this.writes = this.writes.then(async () => {
                if (this.state !== state || row.markerProbeShadow !== result)
                  return;
                try {
                  await this.runtime.profileStore.saveCalibrationBatch(
                    snapshot,
                  );
                } catch (error) {
                  console.warn(
                    'Could not save the marker probe comparison:',
                    error,
                  );
                }
              });
              // Errors from a preceding required write still propagate to its caller.
              void this.writes.catch(() => undefined);
            }
          },
          ...(bootstrap &&
            confirmed?.screenId === deviceId &&
            Date.now() - confirmed.at < 60_000 && {
              operatorClearancePose: confirmed.pose,
            }),
          onPhase: (phase) => {
            guidance.phase = phase;
            if (phase === 'probing-camera-sides') {
              guidance.probeProgress = undefined;
              guidance.probeProjection = undefined;
              guidance.probeSupplement = undefined;
            }
            if (phase === 'moving' || phase === 'lifting') {
              guidance.observation = undefined;
              guidance.overheadTip = undefined;
            }
          },
        },
      );
    } catch (error) {
      const clearanceUnknown =
        isRobotArmError(error) &&
        ((error.code === 'VISION_UNAVAILABLE' &&
          error.details?.travelClearance === 'unknown') ||
          (error.code === 'PROBE_INCOMPLETE' &&
            error.details?.probeReason === 'clearance-unconfirmed' &&
            error.details.clearance !== 'too-low'));
      const landingUnknown =
        isRobotArmError(error) &&
        error.code === 'VISION_UNAVAILABLE' &&
        error.details?.referenceLanding === 'unconfirmed';
      const sceneUnconfirmed = clearanceUnknown || landingUnknown;
      if (
        !state.automaticReference ||
        (!sceneUnconfirmed && !isReferenceModelFailure(error))
      )
        throw error;
      this.check(signal);
      const reason = isRobotArmError(error)
        ? error.details?.modelFailure
        : undefined;
      if (!sceneUnconfirmed && reason !== 'timeout' && reason !== 'network')
        this.referenceModelFailed = true;
      if (bootstrap && this.activeAttempt?.id === attemptId)
        this.activeAttempt.bootstrapPlacement = true;
      guidance.phase = 'manual-placement';
      const needsClearanceRetry =
        clearanceUnknown || (state.postponeBoundary && !landingUnknown);
      let note =
        'Automatic reference positioning is unavailable. Place the stylus above the screen by hand, then confirm the placement.';
      if (state.postponeBoundary)
        note = needsClearanceRetry ? RETRY_CLEARANCE_NOTE : RETRY_LANDING_NOTE;
      else if (clearanceUnknown)
        note =
          'Travel clearance is uncertain. Retry at this pose, or confirm clearance after inspecting all screens and the travel area.';
      else if (landingUnknown)
        note =
          'The model could not locate the screen reference. Place the stylus above the center of the selected screen by hand, then confirm the placement.';
      await this.update(() => {
        const fallback = this.state!.items[this.state!.currentIndex];
        fallback.status = 'awaiting-placement';
        fallback.note = note;
        fallback.placementFallback = needsClearanceRetry
          ? 'clearance'
          : 'reference';
        this.state!.status = 'waiting';
      });
      const current = host.service.status();
      if (!current) throw error;
      return current;
    } finally {
      guidance.visionRecovery = undefined;
      this.visionRecoveryChoice = undefined;
      await this.devices.cameras.release(sideId, owner);
    }
  }
  /** Keep the latest evidence available while the search uses both observation modes. */
  private async recordReferenceDebug(
    guidance: CalibrationReferenceGuidance,
    debug: ReferenceObservationDebug,
    {
      tipOnly = false,
      trackOverheadTip,
    }: {
      tipOnly?: boolean;
      trackOverheadTip: boolean;
    },
  ) {
    if (!this.state) return;
    const next = { ...debug, screenId: guidance.screenId };
    guidance.observation = next;
    if (tipOnly || trackOverheadTip)
      guidance.overheadTip = next.overheadTip ?? null;
    if (!tipOnly) guidance.eyeLevel = next;
    const previous = this.state.referenceDebug;
    if (
      previous &&
      semanticJson(withoutTimestamp(previous)) ===
        semanticJson(withoutTimestamp(next))
    )
      return;
    await this.update(() => {
      if (this.state) this.state.referenceDebug = next;
    });
  }

  private async run(
    signal: AbortSignal,
    operatorConfirmedParking: boolean,
  ): Promise<CalibrationProfile | undefined> {
    const state = this.state!;
    this.setStage('preparing');
    const motionCollector = this.boundaryMotionCollector(state, signal);
    let last: CalibrationProfile | undefined;
    let sharedParkingVisibility: CalibrationBatchState['sharedParkingFailureVisibility'];
    try {
      if (
        !state.items.some(
          (row) => row.runIds.length || row.status === 'completed',
        )
      )
        await this.prepareCamera(signal);
      for (; state.currentIndex < state.items.length; state.currentIndex++) {
        const row = state.items[state.currentIndex];
        if (terminal(row.status)) continue;
        let retry = true;
        while (retry) {
          retry = false;
          this.check(signal);
          this.referenceGuidance = undefined;
          await this.update(() => {
            this.setStage('preparing', true);
            state.status = 'running';
            row.status = 'preparing';
            row.attempts++;
            row.markerProbeShadow = undefined;
            row.calibrationProfileId = undefined;
            row.placementFallback = undefined;
            row.progress = undefined;
            row.note = undefined;
            row.error = undefined;
            state.referenceDebug = undefined;
          });
          const host = await this.devices.ensureHost(row.deviceId);
          let attemptId: string | undefined;
          try {
            await this.assertPerspectives(state.cameraId!);
            this.check(signal);
            await this.waitForPhone(host, signal);
            if (this.choice) throw new Error('Batch screen changed');
            await this.ensureBatchMapping(host, signal);
            let imaging = host.service.setup().imaging?.state;
            if (imaging !== 'ready' && imaging !== 'unsupported') {
              await this.ensureBatchImaging(state.cameraId!, [row.deviceId]);
              this.check(signal);
              imaging = host.service.setup().imaging?.state;
              if (imaging !== 'ready' && imaging !== 'unsupported')
                throw new RobotArmError(
                  'VISION_UNAVAILABLE',
                  'Camera imaging is not ready for this screen.',
                  409,
                );
            }
            if (imaging === 'ready') {
              const applied = await this.devices.activateCameraImaging(
                state.cameraId!,
                row.deviceId,
              );
              const active =
                applied.state === 'ready' &&
                applied.screenId === row.deviceId &&
                applied.active === true;
              void this.runtime.auditStore?.record({
                kind: 'calibration',
                id: state.id,
                outcome: active ? 'completed' : 'failed',
                detail: {
                  stage: 'camera-imaging-activation',
                  deviceId: row.deviceId,
                  attempt: row.attempts,
                  imaging: applied,
                },
              });
              if (!active)
                throw new RobotArmError(
                  'VISION_UNAVAILABLE',
                  applied.state === 'error' && applied.message
                    ? applied.message
                    : 'Could not activate camera imaging for this screen.',
                  409,
                );
            }
            this.check(signal);
            const selection = this.selection(state.cameraId!);
            const estimates = this.estimates(state.cameraId!);
            // A completed screen supplies a glass-plane reference for the
            // entire group. Publish it before the next attempt pins its limits.
            if (!state.postponeBoundary)
              await this.refineInstallationEnvelope(
                state.cameraId!,
                selection,
                estimates,
                () => this.check(signal),
              );
            this.check(signal);
            let session = await host.service.create({
              batch: true,
              drawLogo: state.drawLogo,
              automaticReference: state.automaticReference,
            });
            attemptId = session.id;
            this.activeAttempt = { host, id: attemptId };
            if (state.postponeBoundary) {
              host.service.setBoundaryPostponedBatch(state.id);
              if (motionCollector) {
                motionCollector.warmUp();
                const attempt = {
                  deviceId: row.deviceId,
                  attemptId: session.id,
                };
                host.service.setBatchBoundaryPose(
                  (pose, operationSignal, phase) =>
                    motionCollector.observe(
                      pose,
                      operationSignal,
                      phase,
                      attempt,
                    ),
                );
              }
              const publishMotion = this.motionPreviewPublisher(
                state.cameraId!,
              );
              host.service.setBatchMotionPreview?.((motion) => {
                if (signal.aborted || this.activeAttempt?.id !== attemptId)
                  return;
                if (motion?.kind === 'sample') this.setStage('sampling');
                publishMotion(motion);
              });
            }
            const readAttempt = () => {
              const status = host.service.status();
              if (!status || status.id !== attemptId)
                throw new RobotArmError(
                  'STALE_CONTEXT',
                  'The screen calibration attempt changed',
                  409,
                );
              return status;
            };
            host.service.setBatchTravelHeight(state.transfer?.travelTipZMm);
            if (state.usesSharedSafePosition)
              host.service.setBatchParking(state.id);
            // The first measured screen anchors subsequent transfers. From a
            // neighbouring screen the arm can obscure the next screen's markers.
            const estimate = estimates.get(row.deviceId);
            const previousMeasured = state.postponeBoundary
              ? state.items
                  .slice(0, state.currentIndex)
                  .reverse()
                  .find(({ status }) => status === 'completed')
              : undefined;
            if (
              state.automaticReference &&
              !this.referenceModelFailed &&
              (state.postponeBoundary ? !previousMeasured : !estimate)
            ) {
              const guidance: CalibrationReferenceGuidance = {
                screenId: row.deviceId,
                phase: 'preparing',
              };
              this.referenceGuidance = guidance;
              this.setStage('locating-reference');
              /*
               * The operator placed the stylus for this screen, so the current
               * pose is this batch's verified start. Without this the visual
               * search still demanded the old taught safe start.
               */
              try {
                await this.update(() => {
                  row.note = 'Finding the screen reference position';
                });
                this.verifiedReferenceStart =
                  await this.runtime.assertCalibrationMotionReady(
                    selection.toolProfileId,
                  );
                session = await this.locateReference(
                  host,
                  session.id,
                  signal,
                  guidance,
                );
                if (session.referencePosition) guidance.phase = 'ready';
              } catch (error) {
                guidance.phase = 'failed';
                throw error;
              }
            } else if (!session.referencePosition && previousMeasured) {
              const source = this.entries(state.cameraId!).find(
                ({ target, calibration }) =>
                  target.id === previousMeasured.deviceId &&
                  calibration?.id === previousMeasured.calibrationProfileId,
              )?.calibration;
              if (!estimate || !source)
                throw new RobotArmError(
                  'VISION_UNAVAILABLE',
                  'The measured screen geometry could not locate the next screen. Check its overhead mapping and retry.',
                  409,
                );
              const store = this.runtime.profileStore;
              const tool = store.getTool(selection.toolProfileId);
              const pose = await this.runtime.assertCalibrationMotionReady(
                selection.toolProfileId,
              );
              this.check(signal);
              const z = Math.max(
                contactPoint(pose, tool.offsetMm).z,
                source.origin.z + 30,
                knownScreenTravelHeight(store.list(), selection),
                state.transfer?.travelTipZMm ?? Number.NEGATIVE_INFINITY,
              );
              host.service.setBatchReference(
                flangePose(
                  { ...estimate.center, z },
                  pose.orientation,
                  tool.offsetMm,
                ),
                { geometricTransfer: true },
              );
              session = readAttempt();
              this.referenceGuidance = {
                screenId: row.deviceId,
                phase: 'checking-transfer',
              };
              this.setStage('transferring');
            } else if (!session.referencePosition && !state.postponeBoundary) {
              const source = this.entries(state.cameraId!).find(
                (e) => e.calibration,
              )?.calibration;
              const teaching =
                this.runtime.profileStore.installationTeaching(selection);
              if (estimate && source && teaching) {
                const tool = this.runtime.profileStore.getTool(
                  selection.toolProfileId,
                );
                const z = Math.max(
                  contactPoint(teaching.referencePose, tool.offsetMm).z,
                  source.origin.z + 30,
                  state.transfer?.travelTipZMm ?? Number.NEGATIVE_INFINITY,
                );
                host.service.setBatchReference(
                  flangePose(
                    { ...estimate.center, z },
                    teaching.referencePose.orientation,
                    tool.offsetMm,
                  ),
                );
                session = readAttempt();
                if (
                  session.referencePosition &&
                  state.items
                    .slice(0, state.currentIndex)
                    .some(({ status }) => status === 'completed')
                )
                  this.referenceGuidance = {
                    screenId: row.deviceId,
                    phase: 'checking-transfer',
                  };
                if (this.referenceGuidance?.phase === 'checking-transfer')
                  this.setStage('transferring');
              }
            }
            while (!session.referencePosition) {
              if (row.status !== 'awaiting-placement')
                await this.update(() => {
                  row.status = 'awaiting-placement';
                  row.note = state.postponeBoundary
                    ? RETRY_CLEARANCE_NOTE
                    : `Place the stylus 2–5 cm above "${row.name}" and confirm its page mapping`;
                  state.status = 'waiting';
                });
              await this.wait(signal);
              if (this.choice) break;
              session = readAttempt();
            }
            if (this.choice) throw new Error('Batch screen changed');
            this.check(signal);
            if (
              (await this.runtime.state(selection.toolProfileId)).state.dragMode
            )
              await this.runtime.exitDragMode();
            await this.runtime.assertCalibrationMotionReady(
              selection.toolProfileId,
            );
            this.check(signal);
            if (this.referenceGuidance?.phase === 'manual-placement')
              this.referenceGuidance = undefined;
            await this.update(() => {
              if (state.stage !== 'transferring') this.setStage('sampling');
              state.status = 'running';
              row.status = 'preparing';
              row.runIds.push(session.id);
              row.note = undefined;
              row.qualityWarnings = undefined;
            });
            motionCollector?.warmUp();
            this.attachRecoveryAdvisor(host, row.deviceId);
            await host.service.command(
              session.id,
              state.samplingMode === 'slide'
                ? 'start-slide'
                : 'start-automatic',
              true,
            );
            let deadline = Date.now() + 15 * 60_000;
            let checkedAcceptance = false;
            while (true) {
              this.check(signal);
              if (this.choice) break;
              const current = readAttempt();
              const stage = batchStageForAttempt(current);
              if (stage) this.setStage(stage);
              if (
                this.referenceGuidance?.phase === 'checking-transfer' &&
                (current.capture?.index ?? 0) > 0 &&
                !current.referenceTravel
              )
                this.referenceGuidance = undefined;
              if (current.stage === 'completed' && current.result) {
                last = current.result;
                if (state.automaticReference)
                  this.verifiedReferenceStart =
                    await this.runtime.assertCalibrationMotionReady(
                      selection.toolProfileId,
                    );
                await this.update(() => {
                  row.status = 'completed';
                  row.calibrationProfileId = current.result!.id;
                  state.contextVersion = this.contextVersion(state.cameraId!);
                  row.logoDetails = current.logoDetails ?? row.logoDetails;
                  row.note = current.logo?.error;
                  row.error = undefined;
                });
                break;
              }
              if (current.automaticRecovery) {
                const recovery = current.automaticRecovery;
                const progress = {
                  phase:
                    recovery.kind === 'phone'
                      ? 'recovering-phone'
                      : recovery.kind === 'verification'
                        ? 'retrying-verification'
                        : `retrying-${recovery.scope ?? 'screen'}`,
                  message: recovery.reason,
                  index: recovery.attempt,
                  total: 2,
                };
                if (semanticJson(row.progress) !== semanticJson(progress))
                  await this.update(() => {
                    state.status = 'running';
                    row.status = 'exploring';
                    row.progress = progress;
                  });
                if (Date.now() > deadline)
                  throw new RobotArmError(
                    'AUTO_MOVE_TIMEOUT',
                    'Screen exploration exceeded the batch time limit',
                    409,
                  );
                await this.wait(signal);
                continue;
              }
              if (
                ['cancelled', 'interrupted', 'capture-failed'].includes(
                  current.stage,
                )
              )
                throw new RobotArmError(
                  current.errorDetails?.code ?? 'CALIBRATION_FAILED',
                  current.error ?? 'Screen calibration stopped',
                  409,
                );
              const warnings = current.explorationQuality?.warnings;
              if (
                current.stage === 'boundary-review' &&
                state.acceptance === 'automatic' &&
                !warnings?.some(
                  ({ percent }) => !Number.isFinite(percent) || percent < 0,
                )
              ) {
                await this.update(() => {
                  row.qualityWarnings = warnings;
                  state.status = 'running';
                  row.status = 'exploring';
                  row.progress = undefined;
                });
                this.check(signal);
                if (this.choice) break;
                await host.service.command(current.id, 'verify-boundary', true);
                continue;
              }
              if (
                [
                  'review',
                  'boundary-review',
                  'return-ready',
                  'positioning-safe',
                ].includes(current.stage)
              ) {
                deadline = Date.now() + 15 * 60_000;
                const phase =
                  current.stage === 'review'
                    ? 'awaiting-acceptance'
                    : current.stage === 'boundary-review'
                      ? 'awaiting-boundary-review'
                      : 'awaiting-safe-position';
                const status =
                  current.stage === 'boundary-review'
                    ? 'awaiting-boundary-review'
                    : 'awaiting-acceptance';
                if (
                  current.stage === 'review' &&
                  state.acceptance === 'automatic' &&
                  !checkedAcceptance
                ) {
                  checkedAcceptance = true;
                  const result = await host.service.acceptAutomatically({
                    // A postponed-boundary dual-camera batch derives its teaching
                    // after the screen pass; do not block each screen on that
                    // transient absence.
                    allowMissingTeaching: state.postponeBoundary === true,
                  });
                  if (result.accepted) continue;
                  await this.update(() => {
                    row.note = result.reasons.join(' · ');
                  });
                }
                if (row.status !== status || row.progress?.phase !== phase)
                  await this.update(() => {
                    state.status = 'waiting';
                    row.status = status;
                    if (current.stage === 'return-ready')
                      row.note = current.error;
                    row.progress = {
                      phase,
                      index: 1,
                      total: 1,
                    };
                  });
              } else {
                const capture = current.capture;
                const status =
                  current.stage === 'collecting' &&
                  (!capture ||
                    current.referenceTravel ||
                    current.recheckingPayload)
                    ? 'preparing'
                    : 'exploring';
                const progress = {
                  phase: current.stage,
                  message:
                    current.stage === 'avoiding-camera'
                      ? current.calibration?.auto?.checkingVisibility
                        ? 'Checking screen visibility'
                        : 'Avoiding camera'
                      : undefined,
                  index: capture?.index ?? 0,
                  total: capture?.total ?? 1,
                };
                if (
                  row.status !== status ||
                  semanticJson(row.progress) !== semanticJson(progress)
                )
                  await this.update(() => {
                    state.status = 'running';
                    row.status = status;
                    row.progress = progress;
                  });
                if (Date.now() > deadline)
                  throw new RobotArmError(
                    'AUTO_MOVE_TIMEOUT',
                    'Screen exploration exceeded the batch time limit',
                    409,
                  );
              }
              await this.wait(signal);
            }
          } catch (error) {
            if (!this.choice) {
              this.check(signal);
              if (this.referenceGuidance?.phase === 'checking-transfer')
                this.referenceGuidance.phase = 'failed';
              if (attemptId && host.service.status()?.id === attemptId)
                await host.service.stop();
              await this.update(() => {
                row.status = 'failed';
                row.error =
                  error instanceof Error ? error.message : String(error);
              });
              // A controller fault or a failed submitted move stops all screens.
              const runtime = await this.runtime.state();
              if (
                runtime.recoveryRequired ||
                runtime.state.faults.length ||
                !runtime.state.connected
              )
                throw error;
              if (
                !attemptId &&
                state.acceptance === 'automatic' &&
                state.transfer?.corridorConfirmed &&
                error instanceof RobotArmError &&
                error.code === 'PHONE_UNAVAILABLE' &&
                state.items
                  .slice(state.currentIndex + 1)
                  .some((item) => !terminal(item.status))
              ) {
                await this.assertResumeContext();
                this.check(signal);
                if (!this.choice) break;
              }
              if (!this.choice) {
                await this.update(() => {
                  state.status = 'failed';
                });
                return undefined;
              }
            }
          } finally {
            this.motionPreview = undefined;
            if (state.postponeBoundary && attemptId) {
              host.service.setBatchMotionPreview?.();
              host.service.setBatchBoundaryPose();
              host.service.setBoundaryPostponedBatch();
              if (row.status !== 'completed')
                motionCollector?.observations.discardAttempt(attemptId);
            }
            this.activeAttempt = undefined;
            if (attemptId && row.status !== 'completed') {
              const attempt = host.service.status();
              const logo =
                attempt?.id === attemptId ? attempt.logoDetails : undefined;
              if (logo && logo.status !== 'not-started')
                await this.update(() => {
                  row.logoDetails = logo;
                });
            }
          }
          if (this.choice === 'retry') retry = true;
          else if (this.choice === 'skip')
            await this.update(() => {
              row.status = 'skipped';
            });
          this.choice = undefined;
        }
      }
      if (
        state.usesSharedSafePosition &&
        state.items.some((item) => item.status === 'completed')
      ) {
        motionCollector?.warmUp();
        await this.update(() => {
          this.setStage('returning');
          state.status = 'running';
          this.automaticSharedParking = !operatorConfirmedParking;
        });
        const { parked, profiles, source, guard } =
          await this.findSharedParking(state, signal, {
            last,
            operatorConfirmedParking,
            onBoundaryPose: motionCollector?.observe,
            onVisibility: (evidence) => {
              sharedParkingVisibility = evidence;
            },
          });
        const store = this.runtime.profileStore;
        await this.recordSharedParking(
          parked.pose,
          parked.visibility,
          profiles,
          guard,
        );
        if (profiles.some((profile) => profile.id === source.id))
          last = store.getCalibration(source.id);
      }
      let boundaryIssue: BoundaryIssue;
      let pendingCamera: CalibrationBatchState['postCalibrationBoundaryPendingCamera'];
      const deferredBoundary: {
        retry?: BoundaryRetry;
      } & BoundaryPreviewResult = {};
      if (state.postponeBoundary) {
        this.setStage('fitting-boundaries');
        const fitStarted = performance.now();
        const diagnostics: PostCalibrationBoundaryDiagnostics = {
          phase: 'screen-group',
          expectedScreenCount: state.items.length,
          cameraFit: {
            overhead: { cameraId: state.cameraId, screens: [], attempts: [] },
            side: { screens: [], attempts: [] },
          },
        };
        try {
          boundaryIssue = await this.fitPostCalibrationBoundary(
            state,
            signal,
            diagnostics,
            motionCollector?.observations,
            deferredBoundary,
          );
          pendingCamera = pendingBoundaryCamera(boundaryIssue, diagnostics);
        } catch (error) {
          const code = isRobotArmError(error) ? error.code : undefined;
          diagnostics.reason ??= code ?? 'boundary-fit-exception';
          this.check(signal);
          boundaryIssue =
            code &&
            ['STALE_CONTEXT', 'MAPPING_REQUIRED', 'INVALID_MAPPING'].includes(
              code,
            )
              ? 'context-changed'
              : 'insufficient-evidence';
        } finally {
          this.technicalCameras = technicalCameraReadings(
            state,
            diagnostics,
            boundaryIssue,
            deferredBoundary.previews,
          );
          const stopped =
            signal.aborted || this.runtime.stopRevision !== this.stopRevision;
          void this.runtime.auditStore?.record({
            kind: 'calibration',
            id: state.id,
            outcome:
              state.postCalibrationBoundary === 'verified'
                ? 'completed'
                : stopped
                  ? 'stopped'
                  : 'failed',
            detail: {
              stage: 'post-calibration-boundary-fit',
              issue: boundaryIssue,
              durationMs: Math.round(performance.now() - fitStarted),
              lensReprojectionUnit: '0-1000-per-full-frame-axis',
              markerReprojectionUnit: 'image-pixels',
              lensFitLimits: postCalibrationScreenLensFitLimits,
              lensPreviewLimits: postCalibrationScreenLensPreviewLimits,
              ...diagnostics,
            },
          });
        }
      }
      this.check(signal);
      await this.update(() => {
        state.postCalibrationBoundaryPreviews = deferredBoundary.previews;
        if (state.postCalibrationBoundary !== 'verified') {
          state.postCalibrationBoundaryIssue = boundaryIssue;
          state.postCalibrationBoundaryPendingCamera = pendingCamera;
        }
        const failed = state.items.findIndex(
          (item) => item.status === 'failed',
        );
        state.status = failed >= 0 ? 'failed' : 'completed';
        state.currentIndex =
          failed >= 0
            ? failed
            : Math.min(state.currentIndex, state.items.length - 1);
      });
      if (
        state.status === 'completed' &&
        boundaryIssue === 'insufficient-evidence' &&
        deferredBoundary.retry
      )
        this.reviewCompletedBoundary(state, deferredBoundary.retry);
      return last;
    } catch (error) {
      const stopped =
        signal.aborted || this.runtime.stopRevision !== this.stopRevision;
      const missing =
        error instanceof RobotArmError ? error.details?.screens : undefined;
      const row = state.items[state.currentIndex];
      const host = row && this.devices.entries.get(row.deviceId)?.host;
      await host?.service.stop();
      let message = error instanceof Error ? error.message : String(error);
      // A target the controller cannot reach is a placement problem, not a fault.
      if (
        error instanceof RobotArmError &&
        (error.code === 'UNREACHABLE_TARGET' ||
          error.code === 'OUT_OF_RANGE' ||
          (error.code === 'VENDOR_ERROR' &&
            typeof error.details?.vendorCode === 'number' &&
            error.details.vendorCode < 0))
      )
        message = `The robot could not reach a calibration position near the edge of its reach. Move the stylus toward the target screen and retry. (${error.message})`;
      let savedCalibration: CalibrationProfile | undefined;
      if (
        stopped &&
        !signal.aborted &&
        error instanceof RobotArmError &&
        error.code === 'ACTION_STOPPED'
      ) {
        const attempt = host?.service.status();
        if (
          attempt &&
          attempt.id === row?.runIds.at(-1) &&
          attempt.logo?.error
        ) {
          message = attempt.logo.error;
          if (attempt.result && calibrationAccepted(attempt.result, state.id))
            savedCalibration = attempt.result;
        }
      }
      await this.update(() => {
        state.status = stopped ? 'stopped' : 'failed';
        state.error = message;
        state.sharedParkingFailureVisibility = Array.isArray(missing)
          ? sharedParkingVisibility
          : undefined;
        state.visibilityMissingScreens = Array.isArray(missing)
          ? missing.flatMap((screen) => {
              if (typeof screen === 'string') return [screen];
              if (typeof screen?.id !== 'string') return [];
              const item = state.items.find(
                (item) => item.deviceId === screen.id,
              );
              return [item?.name ?? screen.id];
            })
          : undefined;
        if (row && !terminal(row.status)) {
          if (savedCalibration) {
            row.status = 'completed';
            row.calibrationProfileId = savedCalibration.id;
            row.note = message;
            row.error = undefined;
            state.contextVersion = this.contextVersion(state.cameraId!);
            const next = state.items.findIndex(
              (item, index) =>
                index > state.currentIndex && !terminal(item.status),
            );
            if (next >= 0) state.currentIndex = next;
          } else {
            row.status = stopped ? 'stopped' : 'failed';
            row.error = state.error;
          }
        }
        if (!row) {
          const failed = state.items.findIndex(
            (item) => item.status === 'failed',
          );
          if (failed >= 0) state.currentIndex = failed;
        }
      });
      return undefined;
    } finally {
      await motionCollector?.close();
      this.motionPreview = undefined;
      this.automaticSharedParking = false;
      for (const item of state.items) {
        const service = this.devices.entries.get(item.deviceId)?.host?.service;
        service?.setBatchTravelHeight();
        if (state.usesSharedSafePosition) service?.setBatchParking();
      }
    }
  }
  private stopActive(operatorStop: boolean) {
    this.operatorClearance = undefined;
    this.boundaryRetry?.controller.abort();
    // A retry or start can still be awaiting its motion preflight or store write.
    this.launchRevision++;
    if (this.stopping) return this.stopping;
    const task = this.task;
    if (!task) {
      if ((this.starting || this.busy) && this.state?.status === 'running')
        return this.update(() => {
          this.state!.status = 'stopped';
        }).then(() => this.read());
      return Promise.resolve(this.read());
    }
    const row = this.state!.items[this.state!.currentIndex];
    const debug = this.sharedParkingDebug;
    if (debug && debug.status !== 'running')
      return task.then(() => this.read());
    this.safetyStop =
      this.ownsQueue && this.runtime.current()
        ? (async () => {
            if (operatorStop) await this.runtime.stop();
            else await this.runtime.stopCalibrationOperation();
            if (
              (await this.runtime.state(undefined, { fresh: true })).state
                .dragMode
            )
              await this.runtime.exitDragMode();
          })().catch((error) => {
            this.stopFailed = true;
            throw error;
          })
        : Promise.resolve();
    void this.safetyStop.catch(() => undefined);
    this.abort?.abort();
    this.stopping = (async () => {
      if (debug) debug.status = 'stopping';
      else
        await this.update(() => {
          this.state!.status = 'stopping';
        });
      await this.safetyStop;
      if (row && !debug)
        await this.devices.entries.get(row.deviceId)?.host?.service.stop();
      await task;
      if (debug) debug.status = 'stopped';
      else
        await this.update(() => {
          this.state!.status = 'stopped';
        });
      return this.read();
    })()
      .catch(async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (debug) {
          debug.status = 'failed';
          debug.error = message;
        } else
          await this.update(() => {
            this.state!.status = 'failed';
            this.state!.error = message;
          });
        throw error;
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
  async command(
    revision: number,
    action: string,
    id?: string,
    referenceModel?: unknown,
    assertedClearance?: boolean,
  ) {
    const state = this.read();
    if (!state || (id && state.id !== id))
      throw new RobotArmError(
        'STALE_CONTEXT',
        'Refresh the calibration batch before continuing',
        409,
      );
    // Stop must preempt ordinary commands and stale UI revisions, as in the original flow.
    if (action === 'stop') return this.stopActive(true);
    if (
      this.busy ||
      this.stopping ||
      (this.task && this.sharedParkingDebug) ||
      state.revision !== revision
    )
      throw new RobotArmError(
        'STALE_CONTEXT',
        'Refresh the calibration batch before continuing',
        409,
      );
    const visionRecovery = this.referenceGuidance?.visionRecovery;
    if (
      visionRecovery ||
      action === 'extend-vision-recovery' ||
      action === 'manual-vision-reference'
    ) {
      if (
        state.status !== 'waiting' ||
        visionRecovery?.status !== 'waiting' ||
        this.visionRecoveryChoice ||
        (action !== 'extend-vision-recovery' &&
          action !== 'manual-vision-reference')
      )
        throw new RobotArmError(
          'INVALID_STAGE',
          'Wait for the visual recovery options before continuing.',
          409,
        );
      this.visionRecoveryChoice =
        action === 'extend-vision-recovery' ? 'extend' : 'manual';
      const signal = this.abort?.signal;
      while (
        signal &&
        this.referenceGuidance?.visionRecovery === visionRecovery &&
        visionRecovery.status === 'waiting'
      )
        await this.wait(signal);
      return this.read();
    }
    this.busy = true;
    this.operatorClearance = undefined;
    const launchRevision = this.launchRevision;
    try {
      const parkingOnly =
        state.usesSharedSafePosition &&
        state.items.some((item) => item.status === 'completed') &&
        state.items.every((item) => terminal(item.status));
      const row = this.state!.items[this.state!.currentIndex];
      if (
        action === 'debug-shared-parking' ||
        action === 'recheck-shared-parking'
      ) {
        if (
          !parkingOnly ||
          !['completed', 'failed', 'stopped'].includes(state.status)
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'Finish the batch screen calibrations before debugging the shared Safe Position.',
            409,
          );
        await this.task;
        await this.assertResumeContext();
        this.assertLaunchCurrent(launchRevision);
        this.stopRevision = this.runtime.stopRevision;
        this.launch(
          launchRevision,
          action === 'recheck-shared-parking' ? 'recheck' : 'debug',
        );
      } else if (action === 'confirm-shared-parking') {
        if (
          !parkingOnly ||
          state.sharedSafePositionVerified ||
          !['failed', 'stopped'].includes(state.status)
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'The shared Safe Position is not awaiting confirmation.',
            409,
          );
        await this.task;
        await this.assertResumeContext();
        this.assertLaunchCurrent(launchRevision);
        this.startTelemetry(state.technicalSummary);
        await this.update(() => {
          this.state!.status = 'running';
          this.state!.error = undefined;
          this.state!.visibilityMissingScreens = undefined;
          this.state!.sharedParkingFailureVisibility = undefined;
        });
        this.stopRevision = this.runtime.stopRevision;
        this.launch(launchRevision, 'manual');
      } else if (action === 'retry' || action === 'skip') {
        const parkingAfterDebug =
          action === 'retry' &&
          parkingOnly &&
          state.status === 'completed' &&
          Boolean(state.sharedParkingDebug);
        if (
          !parkingOnly &&
          state.samplingMode === 'slide' &&
          !state.compliantSetupConfirmed
        )
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Start a new Fast batch to confirm the compliant tool and secured screens.',
            409,
          );
        if (
          (!row && !parkingOnly) ||
          (parkingOnly && action !== 'retry') ||
          (!parkingAfterDebug &&
            !['waiting', 'failed', 'stopped'].includes(state.status))
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'Wait for the current screen before retrying or skipping',
            409,
          );
        if (['failed', 'stopped'].includes(this.state!.status)) await this.task;
        if (
          !parkingOnly &&
          state.automaticReference &&
          (action === 'retry' || !this.task)
        ) {
          this.referenceModel = requireViewpointModel(
            referenceModel ?? this.referenceModel,
          );
          this.telemetry?.registerModel(this.referenceModel, 'primary');
          if (action === 'retry') this.referenceUsingBackup = false;
          this.referenceModelFailed = false;
        }
        if (
          assertedClearance &&
          !state.postponeBoundary &&
          action === 'retry' &&
          !parkingOnly &&
          row.placementFallback === 'clearance' &&
          state.automaticReference
        ) {
          const pose = await this.runtime.assertCalibrationMotionReady(
            this.selection(state.cameraId!).toolProfileId,
          );
          this.assertLaunchCurrent(launchRevision);
          this.operatorClearance = {
            screenId: row.deviceId,
            pose,
            at: Date.now(),
          };
        }
        if (this.task) {
          this.choice = action;
          await this.devices.entries.get(row.deviceId)?.host?.service.stop();
        } else {
          const reconfirmParking = this.parkingRetryNeedsConfirmation(state);
          if (reconfirmParking && !assertedClearance)
            throw new RobotArmError(
              'CONFIRMATION_REQUIRED',
              'Confirm the parking path to continue with the saved screens.',
              409,
            );
          const retryStart = reconfirmParking
            ? await this.parkingRetryStart(state)
            : undefined;
          if (!retryStart) await this.assertResumeContext();
          this.assertLaunchCurrent(launchRevision);
          if (retryStart && referenceModel !== undefined)
            this.referenceModel = requireViewpointModel(referenceModel);
          this.startTelemetry(state.technicalSummary);
          await this.update(() => {
            if (!parkingOnly)
              row.status = action === 'skip' ? 'skipped' : 'pending';
            this.state!.status = 'running';
            this.state!.error = undefined;
            this.state!.visibilityMissingScreens = undefined;
            this.state!.sharedParkingFailureVisibility = undefined;
            if (retryStart)
              this.state!.postCalibrationSideCameraId = retryStart.sideCameraId;
          });
          this.stopRevision = this.runtime.stopRevision;
          this.launch(launchRevision, 'automatic', retryStart);
        }
      } else {
        if (this.state!.status !== 'waiting' || !row)
          throw new RobotArmError(
            'INVALID_STAGE',
            'The calibration batch is not waiting',
            409,
          );
        const host = await this.devices.ensureHost(row.deviceId);
        const session = host.service.status();
        if (action === 'enter-drag') {
          if (
            session &&
            ['return-ready', 'positioning-safe'].includes(session.stage)
          )
            await host.service.command(session.id, 'position-safe', true);
          else
            await this.runtime.enterDragMode(
              this.selection(this.state!.cameraId!),
            );
        } else if (action === 'exit-drag') {
          if (session?.stage === 'positioning-safe')
            await host.service.command(session.id, 'stop-capture', true);
          else await this.runtime.exitDragMode();
        } else if (action === 'record-safe-position') {
          if (!session)
            throw new RobotArmError(
              'INVALID_STAGE',
              'No active screen calibration',
            );
          await host.service.command(session.id, 'record-safe', true);
        } else if (action === 'accept') {
          if (!session)
            throw new RobotArmError(
              'INVALID_STAGE',
              'No active screen calibration',
            );
          await host.service.command(session.id, 'accept', true);
        } else if (action === 'continue') {
          if (
            row.status === 'awaiting-boundary-review' &&
            session?.stage === 'boundary-review'
          ) {
            await host.service.command(session.id, 'verify-boundary', true);
          } else if (row.status === 'awaiting-mapping')
            await this.devices.markerCalibration.resumeBoundPage(host);
          else if (row.status === 'awaiting-placement') {
            if (state.postponeBoundary)
              throw new RobotArmError(
                'VISION_UNAVAILABLE',
                row.placementFallback === 'reference'
                  ? RETRY_LANDING_NOTE
                  : RETRY_CLEARANCE_NOTE,
                409,
              );
            if ((await this.runtime.state()).state.dragMode)
              await this.runtime.exitDragMode();
            const selection = this.selection(this.state!.cameraId!);
            const current = (await this.runtime.state(selection.toolProfileId))
              .state.pose;
            if (!current)
              throw new RobotArmError(
                'NOT_READY',
                'Current pose is unavailable',
                409,
              );
            const attempt = this.activeAttempt;
            // The fallback note describes the pose being replaced.
            await this.update(() => {
              row.placementFallback = undefined;
            });
            host.service.setBatchReference(current, {
              bootstrap:
                attempt?.bootstrapPlacement === true &&
                attempt.host === host &&
                attempt.id === session?.id,
            });
          } else
            throw new RobotArmError(
              'INVALID_STAGE',
              'The current batch step cannot be continued',
              409,
            );
        } else
          throw new RobotArmError('INVALID_ARGUMENT', 'Unknown batch command');
        await this.update(() => {});
      }
      return this.read();
    } catch (error) {
      this.operatorClearance = undefined;
      throw error;
    } finally {
      this.busy = false;
    }
  }
  async clear() {
    if (this.active)
      throw new RobotArmError(
        'BUSY',
        'Stop the calibration batch before clearing its history',
        409,
      );
    this.boundaryRetry?.controller.abort();
    this.state = undefined;
    this.telemetry = undefined;
    this.technicalCameras = undefined;
    this.referenceModel = undefined;
    this.referenceBackupModel = undefined;
    this.referenceUsingBackup = false;
    this.visionRecoveryChoice = undefined;
    this.referenceGuidance = undefined;
    this.referenceModelFailed = false;
    this.verifiedReferenceStart = undefined;
    this.sharedParkingDebug = undefined;
    this.retainedBoundaryMotion = undefined;
    await this.runtime.profileStore.clearCalibrationBatch();
  }
  async close() {
    const retry = this.boundaryRetry;
    await this.stopActive(false);
    await retry?.done;
    await this.writes;
  }
}
