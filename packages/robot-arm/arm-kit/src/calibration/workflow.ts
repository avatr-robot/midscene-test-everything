import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getDebug } from '@midscene/shared/logger';
import type { VerificationEnvelope } from '../application/context.js';
import {
  boundaryExcessMm,
  taughtCameraBoundary,
} from '../application/teaching-constraints.js';
import type {
  AssistedCalibrationAction,
  AssistedCalibrationInput,
  AssistedCalibrationRecording,
  AssistedCalibrationSetup,
  AssistedCalibrationState,
  AssistedMappingInput,
  AutomaticCaptureHost,
  AutomaticExplorationMode,
  CalibrationLogoStatus,
  CalibrationMarkerProbeShadowSummary,
  CalibrationPageLayout,
  CalibrationPageReply,
  CalibrationPageUpdate,
  CalibrationPhoneStatus,
  CalibrationProbeProgress,
  CalibrationProbeProjectionDiagnostic,
  CalibrationProbeSupplementProgress,
  CalibrationRecoveryDecision,
  CalibrationRecoveryEvidence,
  CalibrationRecoveryHistoryEntry,
  CalibrationRecoveryOutcome,
  CalibrationRecoveryStrategy,
  CalibrationReferencePhase,
  CalibrationTechnicalLogoReading,
  CalibrationTechnicalStageKey,
  CalibrationTechnicalSummary,
  ReferenceLandingAxisConstraint,
  ReferenceLandingDebug,
  ReferenceLandingPrediction,
  ReferenceLandingView,
  ReferenceTravelClearance,
  WebCalibrationMapping,
  WebPoint,
  WebVerificationResult,
} from '../assisted-contracts.js';
import {
  CALIBRATION_PHONE_POLICY,
  calibrationRecoveryStrategiesFor,
  mappingQualityWarnings,
} from '../assisted-contracts.js';
import {
  type CalibrationCommand,
  type CalibrationProfile,
  type CameraCorrection,
  type CartesianPose,
  type InstallationCameraProbe,
  type InstallationEnvelope,
  RobotArmError,
  type ScreenMotionSettings,
  type ScreenVisibilityProbePattern,
  type ToolProfile,
  type Vector3,
  isRobotArmError,
  sameVisionMapping,
  semanticJson,
} from '../contracts.js';
import {
  add,
  assertPose,
  contactPoint,
  distance,
  flangePose,
  quaternionDistance,
  scale,
  within,
} from '../domain.js';
import type { BoundaryPoseObserver, RobotArmRuntime } from '../runtime.js';
import {
  MIN_PROBE_REUSE_SAMPLES,
  type ProbeObservation,
  envelopeKeepOuts,
} from './camera-envelope.js';
import {
  type StereoCameraModel,
  type StereoCameraSample,
  fitStereoCameraModel,
  stereoCameraMatchesLive,
  triangulateStereoPoint,
} from './camera-stereo.js';
import { verifyScreenVisibility } from './camera/visibility.js';
import type { CalibrationVision } from './camera/vision.js';
import {
  CALIBRATION_LOGO_STROKE_COUNT,
  type LogoCanvasSession,
} from './draw-logo.js';
import {
  refineEnvelopeWithQuads,
  verificationBoundariesForScreen,
} from './envelope-refinement.js';
import { AutomaticCapture } from './exploration/capture.js';
import { fitExploration } from './exploration/fit.js';
import type { FastSamplingCheckpoint } from './exploration/sampler.js';
import type { CalibrationRecoveryAdvisor } from './exploration/types.js';
import { MarkerProbeAudit } from './marker-probe-audit.js';
import type { ProbeScreenMarkers } from './marker-probe.js';
import { invertMapping, pointDistance, project } from './phone/geometry.js';
import {
  CalibrationPhoneSession,
  sameLayout,
  sameLayoutGeometry,
} from './phone/session.js';
import {
  type ProbeDerivation,
  deriveProbeEnvelopeFromSavedProbe,
  installationCameraSides,
  probePlaneMatchesHeight,
  probeReferenceApproach,
  savedProbeMatchesLive,
} from './probe-derivation.js';
import { PROBE_BOX_MM, runCameraProbe } from './probe-session.js';
import { knownScreenTravelHeight, pageOrderedQuad } from './screen-position.js';
import { CalibrationSetup, calibrationGeometryKey } from './setup.js';
import { SAMPLED_SURFACE_LIMIT_MM } from './surface.js';
import {
  type BatchMotionPreviewCallback,
  insideTaughtTravelSpace,
  moveToTaughtPosition,
  reportBatchMotionPreview,
  reportBatchMotionSegment,
} from './taught-position.js';
import { assertSafeObservation } from './verification/safe-position.js';
import {
  type ReferenceEntryTrackingHint,
  type ReferenceLocalTrackingHint,
  type ReferenceQuality,
  type ScreenEntryAdvice,
  type VisualEntryProjection,
  type VisualReferenceStep,
  findVisualReference,
} from './visual-reference.js';

export type {
  BatchMotionPreview,
  BatchMotionPreviewCallback,
} from './taught-position.js';

const log = getDebug('robot-arm:web-calibration', { console: true });
const debug = getDebug('robot-arm:web-calibration');
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Only feedback and data-quality failures permit motion after a measured probe.
const recoverableSamplingErrors = new Set([
  'AUTOMATIC_CAPTURE_FAILED',
  'CALIBRATION_QUALITY',
  'DUPLICATE_SAMPLE',
  'FAST_ADAPTATION_LIMIT',
  'SCREEN_TILT_UNSUPPORTED',
  'TOUCH_AMBIGUOUS',
  'TOUCH_CONTACT_LOST',
  'TOUCH_NOT_FOUND',
  'TOUCH_NOT_RELEASED',
  'TOUCH_RELEASE_NOT_FOUND',
  'TOUCH_SAFETY_LIMIT',
  'VISION_UNAVAILABLE',
]);
const SAMPLING_RECOVERY_MS = 15_000;
const REFERENCE_POSITION_TOLERANCE_MM = 0.5;
const REFERENCE_ORIENTATION_TOLERANCE_RAD = (0.5 * Math.PI) / 180;
const MAX_RECOVERY_ATTEMPTS = 6;
const MAX_SAME_RECOVERY_STRATEGY = 2;
function trailingRecoveryCount(
  history: readonly CalibrationRecoveryHistoryEntry[],
  strategy: CalibrationRecoveryStrategy,
): number {
  let count = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index].strategy !== strategy) break;
    count++;
  }
  return count;
}
/**
 * First-screen bootstrap lifts in small steps only when the eye-level model
 * can see that the tip is too low for sideways travel.
 */
const BOOTSTRAP_LIFT_STEP_MM = 10;
const BOOTSTRAP_MAX_LIFT_MM = 60;
const SAVED_PROBE_ALIGNMENT_STEP_MM = 6;
const SAVED_PROBE_ALIGNMENT_MAX_MM = 18;
const SAVED_PROBE_PROJECTION_TOLERANCE = 25;
const SAVED_PROBE_HEIGHT_TOLERANCE_MM = 3;
/**
 * An "unknown" height answer gets a tighter budget than a measured "too-low":
 * one or two steps usually turn a marginal gap into a visible one.
 */
const UNCERTAIN_LIFT_MAX_MM = 20;

type Fit = Pick<
  CalibrationProfile,
  | 'kind'
  | 'origin'
  | 'xAxis'
  | 'yAxis'
  | 'inward'
  | 'orientation'
  | 'plane'
  | 'quality'
  | 'surface'
  | 'geometryFrame'
> & {
  physicalWidthMm: number;
  physicalHeightMm: number;
  phoneFrame: { width: number; height: number };
  fitResidualsMm: number[];
};
type SessionState = Omit<
  AssistedCalibrationState,
  'phoneConnected' | 'layout' | 'samples' | 'anchors' | 'points'
>;
interface CalibrationTechnicalObserver {
  transition(stage: CalibrationTechnicalStageKey): void;
  finish(): void;
  snapshot(): CalibrationTechnicalSummary;
}
type AutomaticRun = {
  session: SessionState;
  finish: boolean;
  recoveries: CalibrationRecoveryHistoryEntry[];
  pendingRecovery?: {
    evidence: CalibrationRecoveryEvidence;
    decision: CalibrationRecoveryDecision;
  };
  checkpoint: FastSamplingCheckpoint;
};
type SamplingRetryEvidence = {
  error: RobotArmError;
  pose?: CartesianPose;
  contactId?: string;
};
export interface AssistedCalibrationOptions {
  deviceId?: string;
  vision: CalibrationVision;
  onPhoneObservation?: (update?: CalibrationPageUpdate) => void;
  phoneLinks?: () => { name: string; url: string }[];
  referencePosition?: () => CartesianPose | undefined;
  /** Other current screen outlines in the same overhead camera frame. */
  probeScreenCorrections?: () => readonly {
    screenId: string;
    correction: CameraCorrection;
  }[];
  markerCodes?: readonly number[];
  /** Shows or clears the test pattern on every screen owned by this camera. */
  onImagingPattern?: (request?: string) => Promise<void>;
  /** The single-camera workflow still supports a hand-taught boundary. */
  allowManualCameraBoundary?: () => boolean | Promise<boolean>;
  /**
   * The installation has a paired eye-level camera. The automatic flow then
   * searches the Safe Position itself instead of asking the operator.
   */
  hasEyeLevelCamera?: () => boolean | Promise<boolean>;
}

export type CalibrationReferenceSource = {
  key: string;
  startPositions: readonly CartesianPose[];
} & (
  | { centerContact: CartesianPose; widthMm: number; heightMm: number }
  | { outline: readonly WebPoint[] }
);

/** Wall-clock split of one reference observation, filled in by the camera host. */
export interface ReferenceObservationTiming {
  /** Both fresh frames, the marker check and the drift comparison. */
  captureMs: number;
  /** Overhead frame timestamp, also used to identify the saved camera pair. */
  capturedAt?: number;
  /** The eye-level verification callback, which owns the model request. */
  verifyMs: number;
}

export interface ReferenceClearanceCheck {
  detail: boolean;
  sideTip?: WebPoint;
  tipZMm?: number;
  /** An optional full-frame tip hint for the current probe's overhead crop. */
  probeTip?: { hint?: WebPoint };
  /** The measured projection puts the tip at the overhead frame edge. */
  overheadReentry?: true;
  /** Controller readback of the preceding lift at the same XY. */
  liftedMm?: number;
  /** A confirmed reading in this probe and the measured change in tip height. */
  previousClearance?: { capturedAt: number; deltaZMm: number };
  /** Same-pose stereo estimate for the selected display only, in robot-base mm. */
  targetGlassGapMm?: number;
  /** The operator confirmed travel height at this exact stationary pose. */
  operatorConfirmedHeight?: true;
}

export interface ReferenceLandingCheck {
  detail: boolean;
  confirmHover: boolean;
  prediction?: ReferenceLandingPrediction;
  focus?: Partial<
    Record<ReferenceLandingAxisConstraint['view'], ReferenceLandingView>
  >;
  /** Physical screen size, used to bound the uncompensated hover parallax. */
  screenMm?: { widthMm: number; heightMm: number };
  localTracking?: ReferenceLocalTrackingHint;
  entryTracking?: ReferenceEntryTrackingHint;
}

export interface ReferenceInspection {
  check(): void;
  /** Reads real screen marker corners from this observation's original image pair. */
  probeScreenMarkers?: () => Promise<ProbeScreenMarkers | undefined>;
  readIndependentProbeTips?: (
    signal: AbortSignal,
  ) => Promise<Pick<StereoCameraSample, 'overhead' | 'side'> | undefined>;
  overheadTip?: WebPoint;
  /** Refines geometry in this observation's source frame without refreshing clearance. */
  refineOverheadTip?: (hint: WebPoint) => Promise<WebPoint | undefined>;
  /** Locates this mapped screen in the current synchronized camera frames. */
  stereoScreenCorners?: (
    model: StereoCameraModel,
    layout: CalibrationPageLayout,
    correction: CameraCorrection,
  ) => Promise<readonly Vector3[] | undefined>;
  hovering?: boolean;
  travelClearance?: ReferenceTravelClearance;
  suggestsLowClearance?: true;
  sideTip?: WebPoint;
  landing?: ReferenceLandingDebug;
  /** Both visible tips measured in the same landing observation. */
  landingTipObservation?: Pick<StereoCameraSample, 'overhead' | 'side'>;
  timing?: ReferenceObservationTiming;
  usedPreviousClearance?: boolean;
  cameraFrames?: Pick<InstallationCameraProbe, 'overheadSize' | 'sideSize'>;
  /** Both coordinates were measured in one current frame pair. */
  currentProbeTips?: Pick<StereoCameraSample, 'overhead' | 'side'> & {
    cameraFrames: NonNullable<ReferenceInspection['cameraFrames']>;
    probeScreenMarkers?: ReferenceInspection['probeScreenMarkers'];
    check(): void;
    compared?: true;
  };
  /** Both tips and clearance were read from the same fresh image pair. */
  independentProbeFrame?: true;
}

export interface ReferencePositioningOptions {
  bootstrap?: boolean;
  /** Enable the server's shadow or verified single-step local observation. */
  localReferenceTracking?: boolean;
  /** Optional page-edge advisory for the postponed batch: top, right, bottom, left. */
  preferredEntryEdge?: () => number | undefined;
  blockedEntryEdges?: () => readonly number[];
  onEntry?: ScreenEntryAdvice['onEntry'];
  readModelRequestCount?: () => number;
  onMarkerProbeShadow?: (summary: CalibrationMarkerProbeShadowSummary) => void;
  onPhase?: (phase: CalibrationReferencePhase) => void;
  onProbeProjection?: (
    diagnostic?: CalibrationProbeProjectionDiagnostic,
  ) => void;
  onProbeSupplement?: (progress: CalibrationProbeSupplementProgress) => void;
  onProbeProgress?: (progress: CalibrationProbeProgress) => void;
  onReferenceCameraWitness?: (witness: ReferenceCameraWitness) => void;
  onVisionFailure?: (
    reason: 'timeout' | 'network',
    signal: AbortSignal,
  ) => Promise<boolean>;
  onVisionReadSucceeded?: () => void;
  /** The eye-level camera, used to name its half-plane in the probe envelope. */
  sideCameraId?: string;
  /** Controller pose at the operator's explicit clearance confirmation. */
  operatorClearancePose?: CartesianPose;
}

export interface ReferenceCameraWitness {
  /** Present when the reference already has a compatible camera envelope. */
  envelopeId?: string;
  sideCameraId: string;
  frames: NonNullable<ReferenceInspection['cameraFrames']>;
  sample: StereoCameraSample;
  pose?: CartesianPose;
  capture?: {
    attemptId: string;
    at: number;
    category: 'reference-clearance' | 'reference-landing';
  };
}

type ReferenceWitnessPose = ReferenceCameraWitness & { pose: CartesianPose };

const REFERENCE_WITNESS_LIMIT = 8;

function distributedReferenceWitnesses(candidates: ReferenceWitnessPose[]) {
  if (candidates.length <= REFERENCE_WITNESS_LIMIT) return candidates;
  const tip = (item: ReferenceWitnessPose) => item.sample.tip;
  const selected = candidates.slice(0, 1);
  const remaining = candidates.slice(1);
  while (selected.length < REFERENCE_WITNESS_LIMIT) {
    const separation = (item: ReferenceWitnessPose) => {
      const { x, y, z } = tip(item);
      return Math.min(
        ...selected.map((other) => {
          const reference = tip(other);
          return Math.hypot(
            x - reference.x,
            y - reference.y,
            2 * (z - reference.z),
          );
        }),
      );
    };
    remaining.sort((a, b) => separation(b) - separation(a));
    selected.push(remaining.shift()!);
  }
  return candidates.filter((item) => selected.includes(item));
}

export type { BoundaryPoseObserver } from '../runtime.js';

/** Coordinates an explicit calibration task; setup and phone requests have independent lifetimes. */
export class CalibrationWorkflow {
  private automaticEvidence?: ReturnType<typeof fitExploration>['evidence'];
  private readonly listeners = new Set<() => void>();
  private notificationPending = false;
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private readonly changed = () => {
    this.observeTechnicalStage();
    if (!this.listeners.size || this.notificationPending) return;
    this.notificationPending = true;
    queueMicrotask(() => {
      this.notificationPending = false;
      for (const notify of this.listeners) notify();
    });
  };
  phoneHeartbeat() {
    // A keepalive cannot substitute for a fresh observation during motion.
    if (
      !this.measuring() &&
      this.state?.logo?.state !== 'drawing' &&
      this.debugLogo?.state !== 'drawing'
    )
      this.phone.lastSeen = Date.now();
    if (this.state?.calibration) this.changed();
    void this.recoverSamplingSocket();
  }
  private measuring() {
    return (
      this.state &&
      ['collecting', 'reprobing', 'verifying'].includes(this.state.stage)
    );
  }
  disconnectPhone(transportLost = true) {
    if (!transportLost) this.socketRecovery = undefined;
    else if (this.socketRecovery) this.socketRecovery.awaitingClose = false;
    this.phone.lastSeen = 0;
    this.options.onPhoneObservation?.();
    if (
      this.measuring() ||
      (this.state?.stage === 'safety' &&
        (!transportLost || this.boundaryPreflight !== this.state)) ||
      this.state?.stage === 'returning'
    ) {
      this.retryVerification = this.state?.stage !== 'collecting';
      this.interrupt(
        'Phone disconnected during calibration. Restart this step.',
        undefined,
        transportLost ? 'phone' : undefined,
      );
    }
    this.changed();
  }
  private readonly phoneLinks: () => { name: string; url: string }[];
  private state?: SessionState;
  private debugLogo?: CalibrationLogoStatus;
  private input?: AssistedCalibrationInput;
  private readonly phone: CalibrationPhoneSession;
  private capture?: Promise<void>;
  private captureOperationId?: string;
  private verification?: Promise<void>;
  private readonly configuration: CalibrationSetup;
  private measurements?: AutomaticCapture;
  private recordPositionRequested = false;
  private fittedGeometry?: Fit;
  private persistedCalibrationId?: string;
  private deviceRevision = 0;
  private attemptRevision = 0;
  private recoveryAdvisor?: CalibrationRecoveryAdvisor;
  private technicalObserver?: CalibrationTechnicalObserver;
  private technicalSaving?: SessionState;

  private observeTechnicalStage() {
    const observer = this.technicalObserver;
    const s = this.state;
    if (!observer || !s) return;
    if (s.stage === 'completed') {
      observer.finish();
      return;
    }
    if (s.stage === 'review' && s === this.technicalSaving) {
      observer.transition('saving');
      return;
    }
    switch (s.stage) {
      case 'locating-reference':
      case 'positioning':
        observer.transition('locating-reference');
        break;
      case 'collecting':
      case 'reprobing':
        observer.transition('sampling');
        break;
      case 'returning':
      case 'positioning-safe':
        observer.transition('returning');
        break;
      case 'safety':
      case 'verifying':
        observer.transition('verifying-screen');
        break;
      case 'review':
        observer.transition('awaiting-acceptance');
        break;
      default:
        observer.transition('waiting');
    }
  }

  /** Replace the optional model-backed recovery planner without changing calibration ownership. */
  setRecoveryAdvisor(advisor?: CalibrationRecoveryAdvisor): void {
    this.recoveryAdvisor = advisor;
  }
  private assertAttempt(revision: number) {
    if (this.attemptRevision !== revision)
      throw new RobotArmError(
        'ACTION_STOPPED',
        'Calibration attempt was cancelled',
        409,
      );
  }
  /** A new Device lease keeps the phone and optical setup, but owns fresh samples. */
  resetAttempt(technicalObserver?: CalibrationTechnicalObserver) {
    if (
      this.activeAction ||
      this.capture ||
      this.verification ||
      this.ownsOperation()
    )
      throw new RobotArmError(
        'BUSY',
        'Previous calibration is still stopping',
        409,
      );
    this.attemptRevision++;
    this.technicalObserver = technicalObserver;
    this.technicalSaving = undefined;
    this.socketRecovery = undefined;
    this.automaticSamplingStop = undefined;
    this.debugLogo = undefined;
    this.state = undefined;
    this.measurements = undefined;
    this.fittedGeometry = undefined;
    this.automaticEvidence = undefined;
    this.persistedCalibrationId = undefined;
    this.captureOperationId = undefined;
    this.fixedFirstProbe = false;
    this.receipt = undefined;
    this.receivingTarget = undefined;
    this.batchTravelTipZMm = undefined;
    this.batchParking = undefined;
    this.setBatchMotionPreview();
    this.setBatchBoundaryPose();
    this.boundaryPostponedBatchId = undefined;
    this.geometricTransferAttempt = undefined;
    this.phoneHome = false;
    this.changed();
  }
  recording() {
    if (!this.measurements)
      throw new RobotArmError('INVALID_STAGE', 'No points have been collected');
    return {
      deviceId: this.options.deviceId,
      calibrationProfileId: this.persistedCalibrationId,
      explorationMode: this.state!.explorationMode,
      points: this.measurements.snapshot().points,
      input: structuredClone(this.input!),
      mapping: structuredClone(this.state!.mapping!),
      geometryKey: this.geometryKey!,
      referencePosition: structuredClone(this.state!.referencePosition!),
      safePosition: structuredClone(this.state!.safePosition),
      failedAttempts:
        this.state!.stage !== 'completed' &&
        this.state!.verificationAttempts?.some((a) => !a.hit)
          ? structuredClone(this.state!.verificationAttempts)
          : undefined,
    } satisfies AssistedCalibrationRecording;
  }
  async restoreRecording(
    recording: AssistedCalibrationRecording,
    confirmed: boolean,
  ) {
    if (!confirmed)
      throw new RobotArmError(
        'CONFIRMATION_REQUIRED',
        'Confirm that the phone, robot and tool have not moved since collection',
        409,
      );
    if (
      this.activeAction ||
      this.capture ||
      this.verification ||
      this.runtime.current()?.status === 'running'
    )
      throw new RobotArmError(
        'BUSY',
        'Finish the current operation before restoring points',
        409,
      );
    if (recording?.deviceId !== this.options.deviceId)
      throw new RobotArmError(
        'PROFILE_MISMATCH',
        'Collected points belong to a different screen',
        409,
      );
    const gridCount = recording?.points?.length === 9 ? 6 : 9;
    const checkCount = gridCount === 6 ? 2 : 3;
    if (
      !recording ||
      !(
        recording.points?.length === 14 ||
        (recording.points?.length === gridCount + 3 &&
          recording.points
            .slice(0, 3)
            .every((p) => p.purpose === 'direction') &&
          recording.points.slice(3).filter((p) => p.purpose === 'check')
            .length === checkCount &&
          recording.points.slice(3).filter((p) => p.purpose === 'fit')
            .length ===
            gridCount - checkCount)
      ) ||
      !recording.referencePosition ||
      !recording.mapping
    )
      throw new RobotArmError(
        'CALIBRATION_INVALID',
        'Restore requires a complete exploration recording with its configuration',
      );
    if (
      calibrationGeometryKey(this.runtime, recording.input) !==
      recording.geometryKey
    )
      throw new RobotArmError(
        'CALIBRATION_INVALID',
        'Robot or tool configuration changed since collection',
        409,
      );
    assertPose(recording.referencePosition);
    const revision = this.attemptRevision;
    this.beginAction();
    try {
      await this.configuration.restore(recording.input, recording.mapping);
      this.assertAttempt(revision);
      this.beginTask(recording.mapping, recording.referencePosition);
      this.state!.explorationMode = recording.explorationMode;
      const tool = this.runtime.profileStore.getTool(
        recording.input.toolProfileId,
      );
      const measurements = new AutomaticCapture(
        recording.mapping.layout,
        tool.offsetMm,
        this.changed,
        recording.explorationMode,
      );
      const directions = recording.points.length - gridCount;
      measurements.localPoints.push(
        ...structuredClone(recording.points.slice(0, directions)),
      );
      measurements.points.push(
        ...structuredClone(recording.points.slice(directions)),
      );
      measurements.reference = structuredClone(recording.referencePosition);
      this.measurements = measurements;
      if (recording.calibrationProfileId) {
        const c = this.runtime.profileStore.getCalibration(
          recording.calibrationProfileId,
        );
        const screen = this.runtime.profileStore.getScreen(c.screenProfileId);
        const robot = this.runtime.profileStore.getRobot(
          recording.input.robotProfileId,
        );
        if (
          c.robotProfileId !== robot.id ||
          c.toolProfileId !== tool.id ||
          c.robotGeometryRevision !== robot.geometryRevision ||
          c.toolGeometryRevision !== tool.geometryRevision ||
          c.phoneFrame.width !== recording.mapping.layout.width ||
          c.phoneFrame.height !== recording.mapping.layout.height
        )
          throw new RobotArmError(
            'CALIBRATION_INVALID',
            'Saved geometry does not match the recording configuration',
          );
        const {
          kind,
          origin,
          xAxis,
          yAxis,
          inward,
          orientation,
          plane,
          phoneFrame,
          geometryFrame,
          quality,
          surface,
        } = c;
        this.fittedGeometry = structuredClone({
          kind,
          origin,
          xAxis,
          yAxis,
          inward,
          orientation,
          plane,
          phoneFrame,
          geometryFrame,
          quality,
          surface,
          physicalWidthMm: screen.physicalWidthMm,
          physicalHeightMm: screen.physicalHeightMm,
          fitResidualsMm: measurements.points.map((p) =>
            distance(
              p.positionMm,
              add(
                origin,
                add(
                  scale(
                    xAxis,
                    (p.point.x / phoneFrame.width) * screen.physicalWidthMm,
                  ),
                  scale(
                    yAxis,
                    (p.point.y / phoneFrame.height) * screen.physicalHeightMm,
                  ),
                ),
              ),
            ),
          ),
        });
        assertSafeObservation(
          this.fittedGeometry,
          recording.referencePosition,
          tool.offsetMm,
          this.input!.motion!.safeHeightMm,
        );
        this.state!.fitResidualsMm = this.fittedGeometry.fitResidualsMm;
      } else this.fitMeasurements();
      if (recording.safePosition) {
        assertPose(recording.safePosition);
        assertSafeObservation(
          this.fittedGeometry!,
          recording.safePosition,
          tool.offsetMm,
          this.input!.motion!.safeHeightMm,
        );
        this.state!.safePosition = structuredClone(recording.safePosition);
      }
      if (this.state!.explorationQuality?.warnings?.length) {
        this.captureStopRevision = this.runtime.stopRevision;
        this.state!.stage = 'boundary-review';
        return this.status()!;
      }
      this.state!.stage = 'return-ready';
      if (recording.safePosition) {
        this.state!.stage = 'returning';
        // Restore measured geometry, but never replay movement or old verification.
        await this.adopt(this.fittedGeometry!, recording.safePosition, false);
        this.state!.stage = 'safety';
        this.state!.verificationAttempts = structuredClone(
          recording.failedAttempts,
        );
      }
      return this.status()!;
    } catch (error) {
      if (this.state) this.interrupt(errorText(error));
      throw error;
    } finally {
      this.endAction();
      this.changed();
    }
  }
  private acceptingAutomatically = false;
  private retryVerification = false;
  private receipt?: WebVerificationResult;
  private receivingTarget?: string;
  private activeAction?: Promise<void>;
  private resolveAction?: () => void;
  private beginAction() {
    this.activeAction = new Promise<void>((resolve) => {
      this.resolveAction = resolve;
    });
  }
  private endAction() {
    this.resolveAction?.();
    this.resolveAction = undefined;
    this.activeAction = undefined;
  }
  private geometryKey?: string;
  constructor(
    private readonly runtime: RobotArmRuntime,
    private readonly options: AssistedCalibrationOptions,
  ) {
    this.phone = new CalibrationPhoneSession(options.markerCodes);
    this.phoneLinks = options.phoneLinks ?? (() => []);
    this.configuration = new CalibrationSetup(
      runtime,
      this.phone,
      options.vision,
      options.deviceId,
    );
  }
  private displayStage(s: SessionState) {
    return s.stage === 'safety' && s.calibration?.auto?.avoidingCamera
      ? 'avoiding-camera'
      : s.stage;
  }
  status(): AssistedCalibrationState | null {
    if (!this.state) return null;
    const s = this.state;

    if (s.calibration) {
      s.calibration = this.runtime.getSession(s.calibration.id);
      if (
        ['interrupted', 'cancelled'].includes(s.calibration.status ?? '') &&
        !['completed', 'cancelled', 'interrupted'].includes(s.stage)
      ) {
        if (s.autoRepair) s.autoRepair.active = false;
        s.interruptedFrom = this.displayStage(s);
        s.collectionFailed = s.stage === 'collecting';
        s.stage = 'interrupted';
        s.error ??=
          'Calibration was interrupted. Restart calibration here when ready.';
      }
    }
    this.observeTechnicalStage();
    const logoDetails =
      s.logoDetails ??
      (s.drawLogo === true && !s.logo
        ? { status: 'not-started' as const }
        : undefined);
    return structuredClone({
      ...s,
      ...(this.measurements?.snapshot() ?? {
        samples: 0,
        anchors: [],
        points: [],
      }),
      stage: this.displayStage(s),
      awaitingSocketRecovery:
        this.socketRecovery?.session === s &&
        this.socketRecovery.stopRevision === this.runtime.stopRevision &&
        this.runtime.canRecoverSamplingSocket(this.socketRecovery.operationId),
      finishingAutomatically:
        this.automaticRun?.session === s && this.automaticRun.finish,
      phoneConnected: this.phone?.connected() ?? false,
      layout: s.mapping?.layout ?? this.phone?.update?.layout,
      ...(logoDetails && { logoDetails }),
      ...(s.stage === 'completed' && this.technicalObserver
        ? {
            technicalSummary: {
              ...this.technicalObserver.snapshot(),
              ...(logoDetails && { logos: [logoDetails] }),
            },
          }
        : {}),
    });
  }
  private require(id?: string) {
    if (
      !this.state ||
      (id && this.state.id !== id) ||
      this.state.stage === 'cancelled'
    )
      throw new RobotArmError(
        'CALIBRATION_REQUIRED',
        'Start calibration in the Calibration step',
        409,
      );
    return this.state;
  }
  phoneStatus(): CalibrationPhoneStatus {
    const model = this.phone.update?.model;
    return {
      state: this.phone.presence(),
      displayRequirement: this.phone.update && this.phone.displayRequirement(),
      diagnostics: this.phone.update && {
        version: this.phone.update.touchDiagnosticsVersion,
        wakeState: this.phone.update.wakeState,
        fullscreen: this.phone.update.fullscreen,
        pageId: this.phone.update.pageId,
        receivedAt: this.phone.lastUpdateAt,
        updateSequence: this.phone.update.sequence,
        contact: Boolean(this.phone.update.contact),
        feedback: this.phone.update.stepFeedback,
        events: this.phone.update.touchEvents ?? [],
      },
      links: this.phoneLinks(),
      model:
        typeof model === 'string'
          ? model.trim().slice(0, 80) || undefined
          : undefined,
    };
  }
  openPhonePage(): string {
    return this.phone.openPage();
  }
  receivePhone(update: CalibrationPageUpdate): CalibrationPageReply {
    const previous = this.phone.update;
    const reloaded = this.phone.receive(update);
    this.changed();
    const input = this.phone.update!;
    const logo =
      this.debugLogo?.state === 'drawing' ? this.debugLogo : this.state?.logo;
    const canvasAck =
      logo?.retryFromStroke === undefined
        ? logo?.id
        : `${logo.id}:${logo.retryFromStroke}`;
    if (logo?.state === 'drawing' && input.logoCanvasAck === canvasAck) {
      const lastEvent =
        previous?.pageId === input.pageId
          ? (previous.touchEvents?.at(-1)?.sequence ?? 0)
          : 0;
      for (const event of input.touchEvents ?? []) {
        if (
          event.sequence <= lastEvent ||
          event.targetElement !== 'logo-canvas' ||
          event.targetId !== canvasAck
        )
          continue;
        debug(
          `Logo phone touch ${JSON.stringify({
            stroke: Number(event.detail),
            event: event.kind,
            phoneElapsedMs: event.elapsedMs,
            phoneEventMs: event.nativeTimestampMs,
            receivedAtMs: this.phone.lastUpdateAt,
          })}`,
        );
      }
    }
    this.options.onPhoneObservation?.(
      this.phone.connected() ? input : undefined,
    );
    const s = this.state;
    if (!s || s.stage === 'cancelled') return this.phoneView();
    if (reloaded) {
      this.measurements?.resetStability();
    }
    if (
      reloaded &&
      this.boundaryPreflight !== s &&
      [
        'collecting',
        'reprobing',
        'safety',
        'verifying',
        'boundary-review',
      ].includes(s.stage)
    ) {
      this.retryVerification = s.stage !== 'collecting';
      this.interrupt(
        this.retryVerification
          ? 'Phone page changed. Confirm the setup and restart verification.'
          : 'Phone page changed. Restart point collection.',
      );
    }
    if (
      s.mapping &&
      !sameLayout(s.mapping.layout, input.layout) &&
      [
        'collecting',
        'reprobing',
        'capture-failed',
        'boundary-review',
        'verifying',
        'safety',
        'returning',
      ].includes(s.stage)
    )
      this.interrupt(
        'The phone layout changed. Check camera mapping before restarting here.',
      );
    if (
      (!input.visible || this.phone.displayRequirement()) &&
      this.boundaryPreflight !== s &&
      ['collecting', 'reprobing', 'verifying', 'safety', 'returning'].includes(
        s.stage,
      )
    ) {
      this.retryVerification = s.stage !== 'collecting';
      this.interrupt(
        'Keep the phone page visible during verification. Restart here when ready.',
        undefined,
        this.automaticRun?.session === s &&
          !input.visible &&
          !this.phone.displayRequirement()
          ? 'phone-timeout'
          : undefined,
      );
    }
    if (s.stage === 'collecting') this.measurements?.receive(input);
    if (s.stage === 'verifying' && s.target) {
      const touches =
        input.touches?.filter((t) => t.targetId === s.target!.id) ?? [];
      if (touches.length && this.receivingTarget !== s.target.id) {
        this.interrupt(
          'An unexpected touch occurred before the robot tap. Keep hands clear during verification.',
        );
      } else if (touches.length > 1 || (touches.length > 0 && this.receipt))
        this.interrupt(
          'A repeated touch was detected. Check contact and release settings.',
        );
      else if (touches.length === 1) {
        const touch = touches[0];
        this.receipt = {
          id: s.target.id,
          target: s.target.point,
          actual: touch.point,
          durationMs: touch.durationMs,
          errorPx: pointDistance(touch.point, s.target.point),
        };
      }
    }
    void this.recoverSamplingSocket();
    return this.phoneView();
  }
  private markerRequest?: string;
  private aligned = false;
  private insetMarkers = false;

  requestMarkerDisplay(reposition = false) {
    this.debugLogo = undefined;
    if (reposition) this.insetMarkers = !this.insetMarkers;
    this.phoneHome = false;
    this.markerRequest = randomUUID();
    this.aligned = false;
    this.changed();
    return this.markerRequest;
  }
  markerObservation(request: string) {
    const update = this.phone.update;
    if (
      this.phone.connected() &&
      update?.markersPainted &&
      update.markerRequest === request &&
      this.markerRequest === request &&
      this.phoneView().view === 'markers'
    )
      return update;
  }
  finishMarkerDisplay(request: string, aligned: boolean) {
    if (this.markerRequest !== request) return;
    this.markerRequest = undefined;
    this.aligned = aligned;
    this.changed();
  }
  private phoneHome = false;
  private imagingRequest?: string;
  private imagingStatus?: AssistedCalibrationSetup['imaging'];
  private imagingRun?: Promise<void>;
  private imagingGeneration = 0;
  restorePhoneHome() {
    this.debugLogo = undefined;
    this.phoneHome = true;
    this.changed();
  }
  resumePhonePage() {
    this.phoneHome = false;
    this.changed();
  }
  private visibilityProbe?: CalibrationPageReply['visibilityProbe'];
  private visibilityContext?: CalibrationPageUpdate;
  showVisibilityProbe(phase: 0 | 1, pattern?: ScreenVisibilityProbePattern) {
    if (this.visibilityProbe)
      throw new RobotArmError(
        'BUSY',
        'A screen visibility check is already active',
        409,
      );
    if (this.phone.presence() !== 'connected') this.phone.assertConnected();
    this.visibilityContext = structuredClone(this.phone.update!);
    const id = randomUUID();
    this.visibilityProbe = { id, phase, pattern };
    this.options.onPhoneObservation?.(undefined);
    this.changed();
    return id;
  }
  visibilityObservation(id: string) {
    const update = this.phone.update;
    return this.visibilityProbe?.id === id &&
      this.phone.connected() &&
      update &&
      this.visibilityContext &&
      update?.pageId === this.visibilityContext?.pageId &&
      update?.browserInstanceId === this.visibilityContext?.browserInstanceId &&
      (this.visibilityContext.displayMode === 'browser' ||
        sameLayout(update.layout, this.visibilityContext.layout)) &&
      update?.visibilityProbeAck === id
      ? update
      : undefined;
  }
  clearVisibilityProbe(id: string) {
    if (this.visibilityProbe?.id !== id) return;
    this.visibilityProbe = undefined;
    this.visibilityContext = undefined;
    this.changed();
  }
  phoneView(): CalibrationPageReply {
    const view = this.normalPhoneView();
    return this.visibilityProbe
      ? { ...view, visibilityProbe: this.visibilityProbe }
      : view;
  }
  private normalPhoneView(): CalibrationPageReply {
    if (this.phoneHome) return { view: 'waiting', anchors: [] };
    if (this.imagingRequest)
      return {
        view: 'camera-tuning',
        imagingRequest: this.imagingRequest,
        anchors: [],
      };
    if (this.debugLogo)
      return { view: 'completed', logo: this.debugLogo, anchors: [] };
    const s = this.state;
    if (
      !s ||
      s.stage === 'cancelled' ||
      s.stage === 'ready' ||
      s.stage === 'locating-reference' ||
      (this.markerRequest && ['completed', 'interrupted'].includes(s.stage))
    )
      return {
        view: this.aligned ? 'touch-preview' : 'markers',
        markerRequest: this.markerRequest,
        insetMarkers: this.insetMarkers,
        anchors: [],
      };
    const progress =
      s.stage === 'safety' && s.calibration
        ? this.runtime.getSession(s.calibration.id).progress
        : undefined;
    const imageToWeb = progress?.guide && invertMapping(s.mapping!.webToImage);
    const measurements = this.measurements?.snapshot();
    const stage = s.stage;
    const needsReview =
      stage === 'boundary-review' || stage === 'verification-failed';
    return {
      reviewStage: needsReview ? stage : undefined,
      boundaryGuide:
        progress?.guide && imageToWeb
          ? {
              group: progress.group,
              corners: progress.guide.map((p) =>
                project(imageToWeb, {
                  x: p.x * (this.input!.width - 1),
                  y: p.y * (this.input!.height - 1),
                }),
              ),
            }
          : undefined,
      view: needsReview
        ? 'review'
        : stage === 'positioning-boundary'
          ? 'positioning'
          : stage === 'avoiding-camera'
            ? 'safety'
            : stage === 'positioning-safe'
              ? 'return-ready'
              : stage === 'collecting' || stage === 'reprobing'
                ? 'collect'
                : stage === 'verifying'
                  ? 'verify'
                  : stage,
      logo: s.logo,
      imageTrial: Boolean(s.imageTrial && s.stage === 'verifying'),
      capture:
        s.stage === 'collecting' ||
        s.stage === 'reprobing' ||
        (s.stage === 'interrupted' && s.collectionFailed)
          ? measurements?.capture
          : undefined,
      automaticPhase: measurements?.automaticPhase,
      error: s.error,
      anchors: measurements?.anchors ?? [],
      target: s.target,
    };
  }
  imagingPatternObservation(request: string) {
    const update = this.phone.update;
    return this.imagingRequest === request &&
      this.phone.connected() &&
      update?.visible &&
      update.imagingPatternAck === request
      ? update
      : undefined;
  }
  supportsImagingPattern() {
    return this.phone.update?.imagingPatternSupported === true;
  }
  private async calibrateImaging(generation: number) {
    if (!this.options.vision.calibrateImaging) return;
    const request = randomUUID();
    const patternStartedAt = Date.now();
    if (this.supportsImagingPattern()) this.imagingRequest = request;
    this.imagingStatus = {
      state: 'exposure',
      message: 'Waiting for the phone camera imaging pattern',
      updatedAt: Date.now(),
    };
    this.changed();
    try {
      if (!this.supportsImagingPattern())
        throw new RobotArmError(
          'PHONE_PAGE_OUTDATED',
          'Reload the phone calibration page before tuning the camera image.',
          409,
        );
      await this.options.onImagingPattern?.(request);
      if (generation !== this.imagingGeneration) return;
      this.imagingStatus = await this.options.vision.calibrateImaging();
    } catch (error) {
      this.imagingStatus = {
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
        updatedAt: Date.now(),
      };
    } finally {
      if (this.imagingRequest === request) {
        const remaining = Math.max(0, 1_000 - (Date.now() - patternStartedAt));
        if (remaining) await delay(remaining);
      }
      if (this.imagingRequest === request) this.imagingRequest = undefined;
      await this.options.onImagingPattern?.(undefined).catch(() => undefined);
      this.changed();
    }
  }
  startImagingCalibration(): Promise<void> {
    if (this.imagingRun) return this.imagingRun;
    const current = this.options.vision.imagingStatus?.() ?? this.imagingStatus;
    if (current?.state === 'ready' || current?.state === 'unsupported')
      return Promise.resolve();
    const generation = ++this.imagingGeneration;
    const run = this.calibrateImaging(generation);
    this.imagingRun = run;
    void run.finally(() => {
      if (this.imagingRun === run) this.imagingRun = undefined;
    });
    return run;
  }
  showImagingPattern(request: string) {
    this.imagingRequest = request;
    this.changed();
  }
  clearImagingPattern(request?: string) {
    if (!request || this.imagingRequest === request)
      this.imagingRequest = undefined;
    this.changed();
  }
  /** Wait until the phone has painted the normal page after removing the chart. */
  async hideImagingPattern(timeoutMs = 2_000) {
    const request = this.imagingRequest;
    const previousSequence = this.phone.update?.sequence ?? 0;
    this.clearImagingPattern();
    if (!request || !this.phone.connected()) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const update = this.phone.update;
      if (
        (update?.sequence ?? 0) > previousSequence &&
        update?.imagingPatternAck !== request
      )
        return true;
      await delay(40);
    }
    return false;
  }
  async releaseImaging() {
    this.imagingGeneration++;
    this.imagingRun = undefined;
    await this.options.vision.releaseImaging?.();
    this.imagingStatus = this.options.vision.imagingStatus?.() ?? {
      state: 'released',
      updatedAt: Date.now(),
    };
    this.changed();
  }
  private ownsOperation(): boolean {
    const current = this.runtime.current();
    return (
      current?.status === 'running' &&
      (current.requestId === this.state?.calibration?.id ||
        current.requestId === this.captureOperationId)
    );
  }
  private auditFailure(message: string) {
    const s = this.state!;
    const snapshot = this.measurements?.snapshot();
    void this.runtime.auditStore?.record({
      kind: 'calibration',
      id: s.id,
      outcome: 'failed',
      error: message,
      errorDetails: s.errorDetails,
      detail: structuredClone({
        deviceId: this.options.deviceId,
        stage: s.stage,
        operationId: this.captureOperationId,
        samplingTarget: this.automaticRun?.checkpoint.next,
        samplingAttempt:
          this.automaticRun?.session === s && s.stage === 'collecting'
            ? this.automaticRun.recoveries.length + 1
            : undefined,
        explorationMode: s.explorationMode,
        phoneConnected: this.phone.connected(),
        phoneDiagnostics: this.phoneStatus().diagnostics,
        phoneObservations: this.measurements?.phoneObservations,
        coarsePhoneObservations: this.measurements?.coarsePhoneObservations,
        slideRecoveries: this.measurements?.slideRecoveries,
        capture: snapshot?.capture,
        points: snapshot?.points,
        verificationAttempts: s.verificationAttempts,
        verification: s.verification,
      }),
    });
  }
  private captureStopRevision?: number;
  private boundaryPreflight?: SessionState;
  private automaticRun?: AutomaticRun;
  private automaticSamplingStop?: { id: string; before: number; after: number };
  private socketRecovery?: {
    session: SessionState;
    operationId: string;
    stopRevision: number;
    phone: CalibrationPageUpdate;
    waitForPhoneUpdate: boolean;
    awaitingClose: boolean;
    retryAfter: number;
    stop?: Promise<void>;
    deadline: number;
  };

  followsAutomaticSamplingStop(id: string, revision: number) {
    const stop = this.automaticSamplingStop;
    return (
      stop?.id === id &&
      stop.before === revision &&
      stop.after === this.runtime.stopRevision
    );
  }

  private async recoverSamplingSocket() {
    const pending = this.socketRecovery;
    if (!pending || !this.phone.update) return;
    const s = pending.session;
    if (this.automaticRun?.session === s) return;
    const phone = this.phone.update!;
    if (
      (phone.browserInstanceId ?? phone.pageId) !==
        (pending.phone.browserInstanceId ?? pending.phone.pageId) ||
      this.state !== s ||
      s.stage !== 'interrupted' ||
      this.runtime.stopRevision !== pending.stopRevision ||
      !s.mapping ||
      !sameLayout(s.mapping.layout, phone.layout)
    ) {
      this.socketRecovery = undefined;
      return;
    }
    // A missing measurement alone can be a suspended page on a healthy socket.
    if (pending.awaitingClose) {
      if (phone === pending.phone) return;
      if (phone.pageId === pending.phone.pageId) {
        this.socketRecovery = undefined;
        return;
      }
    }
    if (
      this.activeAction ||
      this.capture ||
      this.verification ||
      !this.phone.connected() ||
      Date.now() < pending.retryAfter ||
      (pending.waitForPhoneUpdate && phone === pending.phone)
    )
      return;
    const revision = this.attemptRevision;
    const guard = () => {
      this.assertAttempt(revision);
      this.runtime.assertStopRevision(pending.stopRevision);
      const current = this.phone.assertConnected();
      if (
        this.socketRecovery !== pending ||
        this.state !== s ||
        s.stage !== 'interrupted' ||
        (current.browserInstanceId ?? current.pageId) !==
          (phone.browserInstanceId ?? phone.pageId) ||
        !s.mapping ||
        !sameLayout(s.mapping.layout, current.layout) ||
        this.currentGeometryKey() !== this.geometryKey
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Calibration context changed during recovery',
          409,
        );
    };
    this.beginAction();
    try {
      const mapping = await this.configuration.assertCurrent();
      guard();
      await this.runtime.recoverSamplingSocket(
        pending.operationId,
        pending.stopRevision,
        guard,
      );
      guard();
      this.beginTask(mapping, s.referencePosition, s.safePosition);
      this.state!.drawLogo = s.drawLogo;
      this.state!.teachingId = s.teachingId;
      this.state!.cameraBoundaryPosition = s.cameraBoundaryPosition;
      this.state!.cameraBoundaryEndPosition = s.cameraBoundaryEndPosition;
    } catch (error) {
      if (
        isRobotArmError(error) &&
        ['DISCONNECTED', 'BUSY', 'STATE_STALE', 'PHONE_DISCONNECTED'].includes(
          error.code,
        )
      )
        pending.retryAfter = Date.now() + 1000;
      else {
        this.socketRecovery = undefined;
        if (this.state === s && s.stage === 'interrupted')
          s.error = errorText(error);
      }
    } finally {
      this.endAction();
      this.changed();
    }
  }
  private interrupt(
    message: string,
    cause?: unknown,
    lostSocket?: 'phone' | 'phone-timeout' | 'controller',
  ) {
    this.state!.errorDetails =
      cause instanceof RobotArmError
        ? { code: cause.code, status: cause.status, details: cause.details }
        : undefined;
    this.auditFailure(message);
    const s = this.state!;
    const owned = this.ownsOperation();
    if (s.autoRepair) s.autoRepair.active = false;
    if (s.stage !== 'interrupted') {
      s.interruptedFrom = this.displayStage(s);
      s.collectionFailed = s.stage === 'collecting';
    }
    const run = this.automaticRun;
    const automatic = run?.session === s ? run : undefined;
    const socketOnly =
      s.collectionFailed &&
      lostSocket &&
      this.captureStopRevision === this.runtime.stopRevision &&
      (automatic
        ? lostSocket !== 'controller' &&
          automatic.recoveries.length === 0 &&
          owned
        : this.batchAttempt !== s.id);
    this.socketRecovery = undefined;
    s.stage = 'interrupted';
    this.changed();
    s.error = message;
    s.target = undefined;
    const before = this.runtime.stopRevision;
    const stop = owned
      ? this.runtime.stopCalibrationOperation(Boolean(socketOnly))
      : undefined;
    void stop?.catch((e) => log('Failed to stop interrupted calibration:', e));
    if (socketOnly && this.phone.update && this.captureOperationId) {
      this.socketRecovery = {
        session: s,
        operationId: this.captureOperationId,
        stopRevision: this.runtime.stopRevision,
        phone: this.phone.update,
        waitForPhoneUpdate: lostSocket !== 'controller',
        awaitingClose: lostSocket === 'phone-timeout',
        retryAfter: 0,
        stop,
        deadline: performance.now() + SAMPLING_RECOVERY_MS,
      };
      if (automatic) {
        this.automaticSamplingStop = {
          id: s.id,
          before,
          after: this.runtime.stopRevision,
        };
        s.automaticRecovery = {
          kind: 'phone',
          reason: 'Phone feedback was lost during automatic collection',
          attempt: 2,
        };
      }
    }
  }
  private markerCapture?: AssistedCalibrationSetup['markerCapture'];
  private mappingCheck?: AssistedCalibrationSetup['mappingCheck'];
  setMarkerCapture(value?: AssistedCalibrationSetup['markerCapture']) {
    this.markerCapture = value;
    this.changed();
  }
  setup(): AssistedCalibrationSetup {
    const setup = this.configuration.status();
    const { layout, mapping } = setup;
    return {
      ...setup,
      mapping:
        layout && mapping && sameLayout(mapping.layout, layout)
          ? mapping
          : undefined,
      markerCapture: this.markerCapture,
      mappingCheck: this.mappingCheck,
      imaging: this.options.vision.imagingStatus?.() ?? this.imagingStatus,
    };
  }
  async prepare(input: AssistedCalibrationInput) {
    return this.configureSetup(() => {
      this.mappingCheck = undefined;
      return this.configuration.prepare(input);
    });
  }
  async mapSetup(
    output?: AssistedMappingInput,
    options: {
      reuseVisibleMarkers?: boolean;
      deferImagingCalibration?: boolean;
      reuseAppliedPerspective?: boolean;
      /** A frame captured by the marker pass that produced this correction. */
      sourceFrame?: Buffer;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.configureSetup(async () => {
      options.signal?.throwIfAborted();
      let request: string | undefined;
      let mapped = false;
      const previousMapping =
        this.configuration.status()?.mapping ??
        (this.options.deviceId
          ? this.runtime.profileStore.calibrationMapping(this.options.deviceId)
              ?.mapping
          : undefined);
      this.mappingCheck = 'checking';
      this.changed();
      try {
        const result = await this.configuration.map(
          output,
          async () => {
            options.signal?.throwIfAborted();
            // An unchanged mapping can be confirmed while the touch preview is open.
            // A fresh optical check needs the phone to paint the codes again.
            const view = this.phoneView().view;
            const page = this.phone.update;
            if (
              options.reuseVisibleMarkers &&
              view === 'markers' &&
              page?.markersPainted
            )
              return;
            let expected = this.markerRequest;
            if (!expected) {
              if (
                !options.reuseAppliedPerspective &&
                view !== 'touch-preview' &&
                !(
                  view === 'markers' &&
                  (page?.markersPainted === false ||
                    page?.markerRequest !== undefined)
                )
              )
                return;
              request = this.requestMarkerDisplay();
              expected = request;
            }
            const deadline = Date.now() + 12000;
            while (!this.markerObservation(expected)) {
              if (this.markerRequest !== expected || Date.now() >= deadline)
                throw new RobotArmError(
                  'PAGE_CHANGED',
                  'The phone did not report visible screen markers. Keep the paired page in the foreground.',
                  409,
                );
              this.phone.assertAvailable();
              await delay(80, undefined, { signal: options.signal });
            }
          },
          options.signal,
          options.sourceFrame,
        );
        mapped = Boolean(result.mapping);
        const mappingChanged =
          mapped &&
          (!previousMapping ||
            previousMapping.vision.fingerprint !==
              result.mapping!.vision.fingerprint);
        // A page-only mapping leaves the perspective and its imaging binding intact.
        if (mappingChanged && !options.reuseAppliedPerspective) {
          await this.releaseImaging();
          if (!options.deferImagingCalibration)
            void this.startImagingCalibration();
        }
        if (!this.markerRequest && this.phone.update?.markersPainted && mapped)
          this.aligned = true;
        return result;
      } finally {
        this.mappingCheck = mapped ? 'confirmed' : 'failed';
        if (request) this.finishMarkerDisplay(request, mapped);
      }
    });
  }
  /** The camera correction was cleared, so the page mapping no longer holds. */
  async clearMapping() {
    return this.configureSetup(async () => {
      this.imagingGeneration++;
      this.imagingRun = undefined;
      await this.options.vision.releaseImaging?.();
      this.imagingStatus = this.options.vision.imagingStatus?.() ?? {
        state: 'released',
        message:
          'Camera imaging controls are released until the new mapping is ready',
        updatedAt: Date.now(),
      };
      this.mappingCheck = undefined;
      return this.configuration.clearMapping();
    });
  }
  /** Apply a manual perspective without replaying marker or imaging calibration. */
  async rebindCameraMapping() {
    return this.configureSetup(async () => {
      const setup = await this.configuration.rebindCurrentMapping();
      if (setup.mapping) this.mappingCheck = 'confirmed';
      return setup;
    });
  }
  private async configureSetup(
    work: () => AssistedCalibrationSetup | Promise<AssistedCalibrationSetup>,
  ) {
    if (
      this.activeAction ||
      this.capture ||
      this.verification ||
      this.ownsOperation()
    )
      throw new RobotArmError(
        'BUSY',
        'Finish the current calibration operation first',
        409,
      );
    const configurationKey = () =>
      semanticJson([
        this.configuration.status().prepared
          ? this.configuration.inputSnapshot()
          : undefined,
        this.configuration.status().mapping,
      ]);
    const previous = configurationKey();
    this.beginAction();
    try {
      const result = await work();
      // UI entry can check the same setup more than once. Preserve measured
      // teaching and collected evidence unless the actual configuration changed.
      if (
        previous !== configurationKey() ||
        (this.state &&
          this.geometryKey !==
            calibrationGeometryKey(
              this.runtime,
              this.configuration.inputSnapshot(),
            ))
      ) {
        this.state = undefined;
        this.measurements = undefined;
      }
      return result;
    } catch (error) {
      this.state = undefined;
      this.measurements = undefined;
      throw error;
    } finally {
      this.endAction();
      this.changed();
    }
  }
  private batchAttempt?: string;
  private boundaryPostponedBatchId?: string;
  private geometricTransferAttempt?: string;
  private fixedFirstProbe = false;
  async create(
    options: {
      batch?: boolean;
      drawLogo?: boolean;
      automaticReference?: boolean;
    } = {},
  ): Promise<AssistedCalibrationState> {
    if (
      this.activeAction ||
      this.capture ||
      this.verification ||
      this.ownsOperation()
    )
      throw new RobotArmError(
        'BUSY',
        'Finish the current calibration operation first',
        409,
      );
    const revision = this.attemptRevision;
    this.beginAction();
    if (options.batch) this.technicalObserver = undefined;
    this.technicalObserver?.transition('preparing');
    try {
      const mapping = await this.configuration.assertCurrent();
      this.assertAttempt(revision);
      this.beginTask(mapping);
      this.state!.drawLogo = options.drawLogo;
      this.batchAttempt = options.batch ? this.state!.id : undefined;
      this.boundaryPostponedBatchId = undefined;
      this.fixedFirstProbe = false;
      const teaching = this.runtime.profileStore.installationTeaching(
        this.input!,
      );
      if (teaching) {
        if (
          !options.automaticReference &&
          teaching.referencePurpose !== 'safe-start'
        )
          this.state!.referencePosition =
            !teaching.referenceDeviceId ||
            teaching.referenceDeviceId === this.options.deviceId
              ? teaching.referencePose
              : undefined;
        this.state!.cameraBoundaryPosition = teaching.poses.cameraBoundary;
        this.state!.cameraBoundaryEndPosition =
          teaching.poses.cameraBoundaryEnd;
        this.state!.teachingId = teaching.id;
        if (!options.automaticReference)
          this.state!.referencePosition =
            this.options.referencePosition?.() ?? this.state!.referencePosition;
      }
      return this.status()!;
    } finally {
      if (!this.state) this.technicalObserver?.transition('waiting');
      this.endAction();
      this.changed();
    }
  }
  private beginTask(
    mapping: NonNullable<AssistedCalibrationState['mapping']>,
    referencePosition?: CartesianPose,
    safePosition?: CartesianPose,
  ) {
    this.socketRecovery = undefined;
    this.automaticSamplingStop = undefined;
    this.phoneHome = false;
    this.retryVerification = false;
    this.debugLogo = undefined;
    this.receipt = undefined;
    this.receivingTarget = undefined;
    this.deviceRevision = this.options.deviceId
      ? (this.runtime.profileStore.deviceBinding(this.options.deviceId)
          ?.revision ?? 0)
      : 0;
    this.input = this.configuration.inputSnapshot();
    this.geometryKey = this.currentGeometryKey();
    this.measurements = undefined;
    this.geometricTransferAttempt = undefined;
    this.fittedGeometry = undefined;
    this.automaticEvidence = undefined;
    this.persistedCalibrationId = undefined;
    this.captureOperationId = undefined;
    this.state = {
      id: randomUUID(),
      stage: 'ready',
      mapping,
      motion: { ...this.input.motion! },
      referencePosition,
      safePosition,
      verification: [],
    };
  }
  private currentGeometryKey() {
    return calibrationGeometryKey(this.runtime, this.input!);
  }
  private async assertMechanicalFrame(requirePhone = false) {
    const s = this.require();
    const stage = s.stage;
    const stopRevision = this.runtime.stopRevision;
    const assertCurrentAttempt = () => {
      if (
        this.state !== s ||
        s.stage !== stage ||
        stopRevision !== this.runtime.stopRevision
      )
        throw new RobotArmError(
          'ACTION_STOPPED',
          'Calibration changed or stopped during outline verification',
          409,
        );
    };
    for (let attempt = 0; ; attempt++) {
      assertCurrentAttempt();
      try {
        await this.options.vision.assertPerspectiveCurrent?.();
        break;
      } catch (error) {
        if (
          attempt >= 2 ||
          !isRobotArmError(error) ||
          error.code !== 'VISION_UNAVAILABLE'
        )
          throw error;
        await delay(300 * (attempt + 1));
      }
    }
    assertCurrentAttempt();
    if (requirePhone) this.phone.assertConnected();
    if (
      !s.mapping ||
      (requirePhone && !sameLayout(s.mapping.layout, this.phone.update!.layout))
    )
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Check camera mapping before starting calibration',
        409,
      );
    if (this.geometryKey !== this.currentGeometryKey())
      throw new RobotArmError(
        'CALIBRATION_INVALID',
        'Phone layout, robot or tool changed. Check the affected configuration and restart here.',
        409,
      );
  }
  prepareSavedLogoCanvas(): LogoCanvasSession {
    const id = this.options.deviceId;
    const store = this.runtime.profileStore;
    const binding = id && store.deviceBinding(id);
    const saved = id && store.calibrationMapping(id)?.mapping;
    const page = this.phone.assertConnected();
    if (
      !binding ||
      !saved ||
      !sameVisionMapping(saved.vision, binding.vision) ||
      !sameLayoutGeometry(saved.layout, page.layout)
    )
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Keep the saved calibration page open in its calibrated orientation',
        409,
      );
    const guard = () => {
      if (
        this.phoneHome ||
        this.markerRequest ||
        this.imagingRequest ||
        this.activeAction ||
        store.deviceBinding(binding.deviceId)?.revision !== binding.revision
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The saved drawing context changed',
          409,
        );
    };
    guard();
    const canvas = this.prepareLogoCanvas(
      page.layout,
      (logo) => {
        this.debugLogo = logo;
      },
      guard,
    );
    if (!canvas)
      throw new RobotArmError(
        'PHONE_PAGE_OUTDATED',
        'Reload the phone calibration page before drawing',
        409,
      );
    return canvas;
  }
  private prepareLogoCanvas(
    layout: CalibrationPageUpdate['layout'],
    setStatus: (status: CalibrationLogoStatus) => void,
    guard: () => void,
    minimumTravelTipZMm?: number,
    recordDetails?: (details: CalibrationTechnicalLogoReading) => void,
  ): LogoCanvasSession | undefined {
    const page = this.phone.update;
    if (page?.logoCanvasSupported !== 2 && page?.logoCanvasSupported !== 3) {
      recordDetails?.({
        status: 'not-started',
        reason: 'Reload the phone calibration page before drawing',
      });
      return undefined;
    }
    const id = randomUUID();
    let expectedAck = id;
    let startedAt: number | undefined;
    let drawingSignal: AbortSignal | undefined;
    let retries = 0;
    const assertPage = () => {
      guard();
      const current = this.phone.assertConnected();
      if (
        current.pageId !== page.pageId ||
        !sameLayout(current.layout, layout) ||
        this.visibilityProbe
      )
        throw new RobotArmError(
          'MAPPING_REQUIRED',
          'Keep the same calibrated phone page open while drawing the logo',
          409,
        );
      return current;
    };
    const check = () => {
      if (assertPage().logoCanvasAck !== expectedAck)
        throw new RobotArmError(
          'PHONE_DISPLAY_NOT_READY',
          'The phone drawing canvas is no longer ready',
          409,
        );
    };
    const drawing = { id, expectedStrokes: CALIBRATION_LOGO_STROKE_COUNT };
    const waitForAck = async (signal: AbortSignal) => {
      const deadline = Date.now() + 4_000;
      while (
        assertPage().logoCanvasAck !== expectedAck &&
        Date.now() < deadline
      )
        await delay(50, undefined, { signal });
      signal.throwIfAborted();
      check();
    };
    return {
      viewport: layout,
      minimumTravelTipZMm,
      prepare: async (signal) => {
        startedAt = performance.now();
        drawingSignal = signal;
        signal.throwIfAborted();
        assertPage();
        const started = performance.now();
        setStatus({ ...drawing, state: 'drawing' });
        this.changed();
        await waitForAck(signal);
        debug(
          `Logo canvas ready in ${Math.round(performance.now() - started)} ms`,
        );
      },
      check,
      retryStroke:
        page.logoCanvasSupported === 3
          ? async (stroke, signal) => {
              signal.throwIfAborted();
              check();
              expectedAck = `${id}:${stroke}`;
              retries++;
              setStatus({
                ...drawing,
                state: 'drawing',
                retryFromStroke: stroke,
              });
              this.changed();
              await waitForAck(signal);
            }
          : undefined,
      finish: (error) => {
        recordDetails?.({
          status: error
            ? drawingSignal?.aborted
              ? 'interrupted'
              : 'failed'
            : 'completed',
          durationMs:
            startedAt === undefined
              ? undefined
              : Math.round(performance.now() - startedAt),
          expectedStrokes: drawing.expectedStrokes,
          retries,
          reason: error,
        });
        setStatus(
          error
            ? { ...drawing, state: 'failed', error }
            : { ...drawing, state: 'completed' },
        );
        this.changed();
      },
    };
  }
  async command(
    id: string,
    action: AssistedCalibrationAction,
    confirmed = false,
    _attemptId?: string,
    drawLogo?: boolean,
  ): Promise<AssistedCalibrationState> {
    const s =
      action === 'restart' && this.state?.id === id
        ? this.state
        : this.require(id);
    // Cancellation must preempt a pending read/verification instead of waiting
    // behind the normal command gate and allowing that command to start motion.
    const revision = this.attemptRevision;
    if (action === 'cancel') {
      this.attemptRevision++;
      if (s.stage !== 'completed') await this.cancel();
      return this.status()!;
    }
    if (this.activeAction)
      throw new RobotArmError(
        'BUSY',
        'Another calibration command is running',
        409,
      );
    if (
      s.automaticRecovery ||
      (this.automaticRun?.finish &&
        ['boundary-review', 'review'].includes(s.stage) &&
        !(action === 'accept' && this.acceptingAutomatically))
    )
      throw new RobotArmError(
        'BUSY',
        'Automatic calibration is still running',
        409,
      );
    this.beginAction();
    try {
      if (
        ['auto-repair', 'reprobe', 'apply-reprobe', 'verify'].includes(action)
      )
        throw new RobotArmError(
          'INVALID_COMMAND',
          'Use automatic boundary verification and confirm the calibration result',
          409,
        );
      if (
        action !== 'stop-capture' &&
        this.phone.presence() === 'connected' &&
        this.phone.displayRequirement()
      )
        throw new RobotArmError(
          'PHONE_UNAVAILABLE',
          'Enter the required phone display mode first',
          409,
        );
      if (action === 'restart' || action === 'retry-standard') {
        if (
          action === 'retry-standard' &&
          !(
            s.stage === 'interrupted' &&
            s.collectionFailed &&
            s.explorationMode === 'slide'
          )
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'No failed sliding collection to retry',
            409,
          );
        if (
          ![
            'interrupted',
            'cancelled',
            'capture-failed',
            'ready',
            'boundary-review',
          ].includes(s.stage) ||
          !confirmed
        )
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Confirm before restarting calibration here',
            409,
          );
        const mapping = await this.configuration.assertCurrent();
        this.assertAttempt(revision);
        const sameGeometry = this.geometryKey === this.currentGeometryKey();
        const referencePosition = sameGeometry
          ? s.referencePosition
          : undefined;
        const safePosition = sameGeometry ? s.safePosition : undefined;
        await this.stopPendingWork();
        this.assertAttempt(revision);
        const teachingId = sameGeometry ? s.teachingId : undefined;
        const cameraBoundaryPosition = sameGeometry
          ? s.cameraBoundaryPosition
          : undefined;
        this.beginTask(mapping, referencePosition, safePosition);
        this.state!.drawLogo = s.drawLogo;
        this.state!.teachingId = teachingId;
        this.state!.cameraBoundaryPosition = cameraBoundaryPosition;
        this.state!.cameraBoundaryEndPosition = sameGeometry
          ? s.cameraBoundaryEndPosition
          : undefined;
        if (action === 'retry-standard')
          await this.startCollection(this.state!, 'standard', true, confirmed);
      } else if (
        action === 'position-boundary' ||
        action === 'record-boundary'
      ) {
        if (!(await this.options.allowManualCameraBoundary?.()))
          throw new RobotArmError(
            'INVALID_COMMAND',
            'The camera-side boundary is measured by the probe; teaching it by hand is no longer supported.',
            409,
          );
        if (action === 'position-boundary') {
          if (
            !confirmed ||
            s.stage !== 'ready' ||
            !s.referencePosition ||
            this.capture
          )
            throw new RobotArmError(
              'INVALID_STAGE',
              'Record the reference position first',
              409,
            );
          await this.assertMechanicalFrame();
          this.recordPositionRequested = false;
          if (s.teachingId || s.cameraBoundaryEndPosition) {
            s.cameraBoundaryPosition = undefined;
            s.cameraBoundaryEndPosition = undefined;
          }
          s.teachingId = undefined;
          s.stage = 'positioning-boundary';
          this.capture = this.recordPosition(false, true)
            .catch((e) => {
              if (s.stage === 'positioning-boundary') s.stage = 'ready';
              s.error = errorText(e);
            })
            .finally(() => {
              this.capture = undefined;
              this.changed();
            });
        } else {
          if (!confirmed || s.stage !== 'positioning-boundary' || !this.capture)
            throw new RobotArmError(
              'INVALID_STAGE',
              'Position the arm at the camera-side boundary first',
              409,
            );
          const recordingEnd = Boolean(s.cameraBoundaryPosition);
          this.recordPositionRequested = true;
          await this.capture;
          if (
            !(recordingEnd
              ? s.cameraBoundaryEndPosition
              : s.cameraBoundaryPosition)
          )
            throw new RobotArmError(
              'NOT_READY',
              s.error ?? 'Boundary was not recorded',
              409,
            );
        }
      } else if (action === 'save-teaching') {
        if (
          !confirmed ||
          s.stage !== 'ready' ||
          !s.referencePosition ||
          this.capture
        )
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Record the installation reference, then confirm the clear arm corridor',
            409,
          );
        await this.assertMechanicalFrame();
        const tool = this.runtime.profileStore.getTool(
          this.input!.toolProfileId,
        );
        const reference = s.referencePosition;
        const boundary = s.cameraBoundaryPosition;
        const boundaryEnd = s.cameraBoundaryEndPosition;
        // Only a legacy A/B draft still carries a hand-taught plane.
        const cameraBoundary =
          boundary && boundaryEnd
            ? taughtCameraBoundary(reference, boundary, boundaryEnd, tool)
            : undefined;
        const teaching = {
          id: randomUUID(),
          recordedAt: new Date().toISOString(),
          referenceDeviceId: this.options.deviceId,
          robotProfileId: this.input!.robotProfileId,
          toolProfileId: tool.id,
          cameraId: this.input!.cameraId,
          robotGeometryRevision: this.runtime.profileStore.getRobot(
            this.input!.robotProfileId,
          ).geometryRevision,
          toolGeometryRevision: tool.geometryRevision,
          referencePose: reference,
          poses: {
            reference,
            ...(cameraBoundary && {
              cameraBoundary: boundary,
              cameraBoundaryEnd: boundaryEnd,
            }),
          },
          ...(cameraBoundary && { cameraBoundary }),
          corridorConfirmed: true as const,
        };
        await this.runtime.configure(() =>
          this.runtime.profileStore.saveInstallationTeaching(teaching),
        );
        s.teachingId = teaching.id;
      } else if (action === 'position-reference') {
        if (!['ready', 'reference-required'].includes(s.stage) || this.capture)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Set a calibration reference position before collecting points',
            409,
          );
        if (!confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Confirm before entering Drag Mode',
            409,
          );
        await this.assertMechanicalFrame();
        this.recordPositionRequested = false;
        s.error = undefined;
        // Replacing an existing reference starts a new teaching draft. A new
        // screen only needs a sampling start within the shared installation.
        if (s.referencePosition || !s.teachingId) {
          s.cameraBoundaryPosition = undefined;
          s.cameraBoundaryEndPosition = undefined;
          s.teachingId = undefined;
        }
        s.referencePosition = undefined;
        s.stage = 'positioning';
        this.capture = this.recordPosition()
          .catch((e) => {
            if (s.stage === 'positioning') s.stage = 'ready';
            s.error ??= errorText(e);
            log('Reference position recording failed:', e);
          })
          .finally(() => {
            this.changed();
            this.capture = undefined;
          });
      } else if (action === 'record-reference') {
        if (s.stage !== 'positioning' || !this.capture)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Position the stylus above the screen first',
            409,
          );
        if (!confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Release the robot before recording the reference position',
            409,
          );
        this.recordPositionRequested = true;
        await this.capture;
        if (
          !['ready', 'return-ready'].includes(this.status()?.stage ?? '') ||
          !s.referencePosition
        )
          throw new RobotArmError(
            'REFERENCE_POSITION_NOT_RECORDED',
            s.error ?? 'Reference position was not recorded',
            409,
          );
      } else if (action === 'position-safe' && s.calibration?.auto) {
        if (
          !['return-ready', 'positioning-safe'].includes(s.stage) ||
          !confirmed
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'Complete boundary verification before recording the Safe Position',
            409,
          );
        s.calibration = await this.runtime.calibrationCommand(
          s.calibration.id,
          {
            type: 'enter-drag',
            commandId: randomUUID(),
            expectedRevision: s.calibration.revision,
          },
        );
        s.stage = 'positioning-safe';
      } else if (action === 'auto-safe' && s.calibration?.auto) {
        if (s.stage !== 'return-ready' || !confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Verify the boundary and confirm the clear parking path before searching the Safe Position',
            409,
          );
        await this.parkSafePositionAutomatically(s, revision);
      } else if (
        (action === 'record-safe' || action === 'confirm-safe-visibility') &&
        s.calibration?.auto
      ) {
        if (s.stage !== 'positioning-safe' || !confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Release the robot before recording the Safe Position',
            409,
          );
        const manualVisibility = action === 'confirm-safe-visibility';
        if (manualVisibility && !s.canConfirmSafeVisibility)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Run the camera visibility check before confirming it manually',
            409,
          );
        s.canConfirmSafeVisibility = undefined;
        if (manualVisibility) {
          await this.assertMechanicalFrame(true);
          this.assertAttempt(revision);
        }
        try {
          s.calibration = await this.runtime.calibrationCommand(
            s.calibration.id,
            {
              type: 'record-observation',
              commandId: randomUUID(),
              expectedRevision: s.calibration.revision,
            },
            undefined,
            this.changed,
            manualVisibility ? undefined : this.visibilityVerifier(),
          );
        } catch (error) {
          if (isRobotArmError(error) && error.code === 'CAMERA_OCCLUDED')
            s.canConfirmSafeVisibility = true;
          throw error;
        }
        s.safePosition = s.calibration.candidate!.observationPose;
        s.stage = 'review';
        s.error = undefined;
      } else if (action === 'position-safe') {
        if (!['ready', 'return-ready'].includes(s.stage) || this.capture)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Record the safe position before collection or after the plane is fitted',
            409,
          );
        if (!confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Confirm before entering Drag Mode',
            409,
          );
        await this.assertMechanicalFrame();
        this.recordPositionRequested = false;
        s.safePosition = undefined;
        s.error = undefined;
        s.stage = 'positioning-safe';
        this.capture = this.recordPosition(true)
          .catch((e) => {
            if (s.stage === 'positioning-safe')
              s.stage = this.fittedGeometry ? 'return-ready' : 'ready';
            s.error ??= errorText(e);
            log('Safe position recording failed:', e);
          })
          .finally(() => {
            this.changed();
            this.capture = undefined;
          });
      } else if (action === 'record-safe') {
        if (s.stage !== 'positioning-safe' || !this.capture)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Position the robot at its task return location first',
            409,
          );
        if (!confirmed)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Release the robot before recording the safe position',
            409,
          );
        this.recordPositionRequested = true;
        await this.capture;
        if (
          !s.safePosition ||
          !['ready', 'return-ready'].includes(this.status()?.stage ?? '')
        )
          throw new RobotArmError(
            'SAFE_POSITION_NOT_RECORDED',
            s.error ?? 'Safe position was not recorded',
            409,
          );
        if (this.fittedGeometry) this.startSafeReturn();
      } else if (action === 'return-safe') {
        if (
          !confirmed ||
          this.capture ||
          s.stage !== 'return-ready' ||
          !s.safePosition ||
          !this.fittedGeometry
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'Confirm the checked return path before moving',
            409,
          );
        this.startSafeReturn();
      } else if (
        [
          'start',
          'start-automatic',
          'start-fast',
          'start-slide',
          'start-unattended-slide',
        ].includes(action)
      ) {
        const mode =
          action === 'start-slide' || action === 'start-unattended-slide'
            ? 'slide'
            : action === 'start-fast'
              ? 'fast'
              : 'standard';
        const finish = action === 'start-unattended-slide';
        await this.startCollection(
          s,
          mode,
          action !== 'start',
          confirmed,
          finish,
          drawLogo,
        );
      } else if (
        action === 'stop-capture' &&
        s.calibration?.auto &&
        s.stage === 'positioning-safe'
      ) {
        s.calibration = await this.runtime.calibrationCommand(
          s.calibration.id,
          {
            type: 'exit-drag',
            commandId: randomUUID(),
            expectedRevision: s.calibration.revision,
          },
        );
        s.stage = 'return-ready';
      } else if (action === 'stop-capture') {
        if (
          ![
            'positioning',
            'positioning-boundary',
            'positioning-safe',
            'collecting',
            'capture-failed',
            'return-ready',
          ].includes(s.stage)
        )
          throw new RobotArmError(
            'INVALID_STAGE',
            'Manual positioning or point collection is not running',
            409,
          );
        s.stage = this.fittedGeometry ? 'return-ready' : 'ready';
        s.error = undefined;
        if (this.ownsOperation()) await this.runtime.stop();
        await this.capture;
      } else if (action === 'verify-boundary') {
        if (s.stage !== 'boundary-review' || !confirmed)
          throw new RobotArmError(
            'INVALID_STAGE',
            'Review the measurements before starting boundary verification',
            409,
          );
        await this.configuration.assertCurrent();
        await this.assertMechanicalFrame(true);
        this.assertAttempt(revision);
        if (this.state !== s || s.stage !== 'boundary-review')
          throw new RobotArmError(
            'ACTION_STOPPED',
            'Boundary review was interrupted',
            409,
          );
        try {
          await this.verifyFittedBoundary(s);
        } catch (error) {
          if (
            this.attemptRevision === revision &&
            !['interrupted', 'cancelled'].includes(s.stage)
          )
            this.interrupt(errorText(error), error);
          throw error;
        }
      } else if (action === 'accept') {
        if (
          s.stage !== 'review' ||
          (!s.calibration?.auto && !s.verificationAttempts) ||
          !s.calibration ||
          !confirmed ||
          this.verification
        )
          throw new RobotArmError(
            'NOT_VERIFIED',
            'Complete boundary verification, record the Safe Position and confirm before saving',
            409,
          );
        this.technicalSaving = s;
        this.observeTechnicalStage();
        await this.assertMechanicalFrame(true);
        s.result ??= await this.runtime.acceptWebCalibration(
          s.calibration.id,
          s.calibration.auto
            ? {
                protocol: 'auto-boundary-v1',
                automatic: this.acceptingAutomatically,
              }
            : {
                protocol: 'web-v1',
                coordinateSpace: 'phone',
                layout: s.mapping!.layout,
                results: s.verification,
                attempts: s.verificationAttempts!,
              },
          this.options.deviceId
            ? {
                ...s.binding!,
                deviceId: this.options.deviceId,
                revision: this.deviceRevision,
                cameraId: this.input!.cameraId,
                calibrationProfileId: s.calibration.candidate!.id,
                vision: {
                  ...s.mapping!.vision,
                  confirmedAt: new Date().toISOString(),
                },
              }
            : undefined,
          () => this.assertAttempt(revision),
          s.drawLogo !== false && s.mapping
            ? this.prepareLogoCanvas(
                s.mapping.layout,
                (logo) => {
                  s.logo = logo;
                },
                () => this.assertAttempt(revision),
                this.batchTravelTipZMm,
                (details) => {
                  s.logoDetails = details;
                },
              )
            : undefined,
        );
        if (this.attemptRevision === revision) s.stage = 'completed';
      } else
        throw new RobotArmError(
          'INVALID_COMMAND',
          'Unknown web calibration command',
        );
      return this.status()!;
    } finally {
      this.technicalSaving = undefined;
      this.endAction();
      this.changed();
    }
  }
  private async startCollection(
    s: SessionState,
    mode: AutomaticExplorationMode,
    automaticWorkflow: boolean,
    confirmed: boolean,
    finish = false,
    drawLogo?: boolean,
  ) {
    if (this.capture || s.stage !== 'ready')
      throw new RobotArmError(
        'INVALID_STAGE',
        'Record the starting position before automatic collection',
        409,
      );
    if (!confirmed)
      throw new RobotArmError(
        'CONFIRMATION_REQUIRED',
        'Confirm the contact and motion settings before collecting points',
        409,
      );
    if (!s.referencePosition)
      throw new RobotArmError(
        'REFERENCE_POSITION_REQUIRED',
        'Record a calibration reference position before collecting points',
        409,
      );
    const stopRevision = this.runtime.stopRevision;
    const revision = this.attemptRevision;
    await this.assertMechanicalFrame(true);
    this.assertAttempt(revision);
    this.runtime.assertStopRevision(stopRevision);
    const input = this.input!;
    if (
      s.bootstrap !== true &&
      !this.usesGeometricBatchTransfer(s) &&
      this.runtime.profileStore.getTool(input.toolProfileId).contactFrame ===
        'flange' &&
      (!s.teachingId ||
        this.runtime.profileStore.installationTeaching(input)?.id !==
          s.teachingId)
    )
      throw new RobotArmError(
        'INSTALLATION_TEACHING_REQUIRED',
        'Save installation teaching before flange contact calibration',
        409,
      );
    this.captureStopRevision = stopRevision;
    s.drawLogo = drawLogo ?? s.drawLogo;
    s.automaticWorkflow = automaticWorkflow;
    s.explorationMode = mode;
    s.stage = 'collecting';
    this.observeTechnicalStage();
    s.error = undefined;
    this.measurements = undefined;
    s.requiredReferenceZ = undefined;
    const run: AutomaticRun | undefined =
      this.recoveryAdvisor ||
      (mode === 'slide' && (finish || this.batchAttempt === s.id))
        ? {
            session: s,
            finish,
            recoveries: [],
            checkpoint: {
              direction: [],
              heights: [],
              grid: [],
              samples: [],
              gridBudgets: new Map(),
              retriedTargets: new Set(),
            },
          }
        : undefined;
    this.automaticRun = run;
    this.capture = (
      run ? this.runAutomaticCollection(run) : this.capturePoints()
    )
      .catch((e) => {
        if (['collecting', 'returning', 'safety'].includes(s.stage)) {
          this.interrupt(
            errorText(e),
            e,
            isRobotArmError(e) && e.code === 'DISCONNECTED'
              ? 'controller'
              : undefined,
          );
          log('Automatic point collection failed:', e);
        } else if (s.automaticRecovery && s.stage === 'interrupted') {
          s.error = errorText(e);
          s.errorDetails = isRobotArmError(e)
            ? { code: e.code, status: e.status, details: e.details }
            : undefined;
        }
      })
      .finally(() => {
        if (run) {
          this.automaticRun = undefined;
          this.socketRecovery = undefined;
          s.automaticRecovery = undefined;
        }
        this.capture = undefined;
        this.changed();
      });
  }

  private async runAutomaticCollection(run: AutomaticRun) {
    const s = run.session;
    const checkpoint = run.checkpoint;
    const revision = this.attemptRevision;
    while (true) {
      let failure: unknown;
      const recovery: { evidence?: SamplingRetryEvidence } = {};
      try {
        await this.capturePoints(checkpoint, (evidence) => {
          recovery.evidence = evidence;
        });
      } catch (error) {
        failure = error;
      }
      if (run.pendingRecovery) {
        const error =
          failure === undefined || isRobotArmError(failure)
            ? failure
            : undefined;
        const outcome: CalibrationRecoveryOutcome = {
          evidence: run.pendingRecovery.evidence,
          decision: run.pendingRecovery.decision,
          outcome: failure === undefined ? 'success' : 'failure',
          ...(error === undefined
            ? {}
            : {
                failure: {
                  code: error.code,
                  message: error.message,
                  status: error.status,
                  ...(error.details === undefined
                    ? {}
                    : { details: structuredClone(error.details) }),
                },
              }),
        };
        run.recoveries.push({
          strategy: run.pendingRecovery.decision.strategy,
          outcome: outcome.outcome,
          ...(error === undefined ? {} : { failureCode: error.code }),
          at: new Date().toISOString(),
        });
        void this.recoveryAdvisor?.observe?.(outcome);
        this.runtime.auditStore?.record({
          kind: 'calibration',
          id: s.id,
          outcome: outcome.outcome === 'success' ? 'completed' : 'failed',
          ...(error === undefined ? {} : { error: error.message }),
          detail: {
            stage: 'recovery-result',
            strategy: outcome.decision.strategy,
            recoveryAttempt: run.recoveries.length,
            ...(error === undefined ? {} : { failureCode: error.code }),
          },
        });
        run.pendingRecovery = undefined;
      }
      if (failure === undefined) {
        if (run.finish) await this.finishAutomaticCollection(s, revision);
        return;
      }
      const pending = this.socketRecovery;
      if (!isRobotArmError(failure) && !pending) throw failure;
      const failureError = isRobotArmError(failure)
        ? failure
        : new RobotArmError('SAMPLING_INTERRUPTED', errorText(failure), 409);
      if (
        (!pending && !recoverableSamplingErrors.has(failureError.code)) ||
        failureError.code === 'TOUCH_SAFETY_LIMIT'
      )
        throw failure;
      const evidence = recovery.evidence;
      const selected = pending
        ? {
            evidence: this.recoveryEvidence(run, failureError),
            decision: {
              strategy: checkpoint.direction.length
                ? ('retry-point' as const)
                : ('retry-screen' as const),
              reason: 'Reconnect the interrupted sampling channel and resume.',
            },
            scope: checkpoint.direction.length
              ? ('point' as const)
              : ('screen' as const),
          }
        : await this.chooseSamplingRecovery(run, failureError, evidence);
      if (
        !selected ||
        run.recoveries.length >= MAX_RECOVERY_ATTEMPTS ||
        (!pending && s.stage !== 'collecting')
      )
        throw failure;
      const stopRevision = pending?.stopRevision ?? this.captureStopRevision!;
      const originalPhone = pending?.phone ?? this.phone.update;
      const guard = () => {
        this.assertAttempt(revision);
        this.runtime.assertStopRevision(stopRevision);
        const current = this.phone.update;
        if (
          (current?.browserInstanceId ?? current?.pageId) !==
            (originalPhone?.browserInstanceId ?? originalPhone?.pageId) ||
          (current && !sameLayout(s.mapping!.layout, current.layout))
        )
          throw new RobotArmError(
            'STALE_CONTEXT',
            'Calibration context changed during recovery',
            409,
          );
      };
      guard();
      const scope = selected.scope;
      if (selected.decision.strategy === 'switch-standard') {
        s.explorationMode = 'standard';
        this.measurements = undefined;
      }
      const mayReleaseLocally = scope !== 'screen' && Boolean(s.teachingId);
      const releasableContact = mayReleaseLocally
        ? (pending?.phone.contact?.id ?? evidence?.contactId)
        : undefined;
      if (pending)
        await this.waitForSamplingReconnect(pending, guard, releasableContact);
      else {
        this.auditFailure(failureError.message);
        s.automaticRecovery = {
          kind: 'sampling',
          scope,
          targetId: checkpoint.next?.targetId,
          reason: selected.decision.reason,
          attempt: run.recoveries.length + 1,
        };
        this.changed();
      }
      run.pendingRecovery = selected;
      this.runtime.auditStore?.record({
        kind: 'calibration',
        id: s.id,
        outcome: 'dispatched',
        detail: {
          stage: 'recovery-decision',
          strategy: selected.decision.strategy,
          reason: selected.decision.reason,
          confidence: selected.decision.confidence,
          recoveryAttempt: run.recoveries.length + 1,
          failureCode: failureError.code,
          targetId: checkpoint.next?.targetId,
          scope,
        },
      });
      await this.configuration.assertCurrent();
      await this.assertMechanicalFrame(true);
      const pose = await this.runtime.assertCalibrationMotionReady(
        this.input!.toolProfileId,
      );
      guard();
      const phone = this.phone.assertConnected();
      if (
        (phone.contact && phone.contact.id !== releasableContact) ||
        Date.now() - this.phone.lastUpdateAt >=
          CALIBRATION_PHONE_POLICY.measurementFreshMs
      )
        throw new RobotArmError(
          'TOUCH_NOT_RELEASED',
          'Fresh feedback confirming that the stylus is released is required before restarting sampling.',
          409,
        );
      const reference = s.referencePosition!;
      const expected =
        evidence?.pose ?? (!pending || !s.teachingId ? reference : undefined);
      if (
        (expected && distance(pose.positionMm, expected.positionMm) > 0.5) ||
        quaternionDistance(pose.orientation, reference.orientation) > 0.01
      )
        throw new RobotArmError(
          'REFERENCE_RETURN_FAILED',
          'The robot is not at the verified calibration reference. Check its position before restarting.',
          409,
        );
      this.socketRecovery = undefined;
      this.captureStopRevision = stopRevision;
      this.captureOperationId = undefined;
      this.measurements = undefined;
      checkpoint.releaseBeforeResume = Boolean(phone.contact);
      if (scope === 'screen') checkpoint.direction.length = 0;
      if (scope !== 'point') {
        checkpoint.heights.length = 0;
        checkpoint.grid.length = 0;
        checkpoint.samples.length = checkpoint.direction.length;
        checkpoint.next = undefined;
      }
      this.fittedGeometry = undefined;
      this.automaticEvidence = undefined;
      s.explorationQuality = undefined;
      s.fitResidualsMm = undefined;
      s.requiredReferenceZ = undefined;
      s.error = undefined;
      s.errorDetails = undefined;
      s.collectionFailed = undefined;
      s.interruptedFrom = undefined;
      if (s.automaticRecovery) {
        s.automaticRecovery.kind = 'sampling';
        s.automaticRecovery.scope = scope;
        s.automaticRecovery.targetId =
          scope === 'point' ? checkpoint.next?.targetId : undefined;
      }
      s.stage = 'collecting';
      this.changed();
    }
  }

  private async chooseSamplingRecovery(
    run: AutomaticRun,
    failure: RobotArmError,
    evidence: SamplingRetryEvidence | undefined,
  ): Promise<
    | {
        evidence: CalibrationRecoveryEvidence;
        decision: CalibrationRecoveryDecision;
        scope: 'point' | 'height' | 'screen';
      }
    | undefined
  > {
    const checkpoint = run.checkpoint;
    const fixedScope = this.samplingRetryScope(checkpoint, failure);
    const recoveryEvidence = this.recoveryEvidence(run, failure);
    let decision: CalibrationRecoveryDecision | undefined;
    if (this.recoveryAdvisor && run.recoveries.length < MAX_RECOVERY_ATTEMPTS) {
      try {
        const proposed = await this.recoveryAdvisor.decide(recoveryEvidence);
        if (
          proposed &&
          calibrationRecoveryStrategiesFor(failure.code).includes(
            proposed.strategy,
          )
        )
          decision = proposed;
      } catch (error) {
        log(
          'Recovery advisor failed; using the fixed policy:',
          errorText(error),
        );
      }
    }
    if (!decision && fixedScope)
      decision = {
        strategy:
          fixedScope === 'point'
            ? 'retry-point'
            : fixedScope === 'height'
              ? 'retry-height'
              : 'retry-screen',
        reason: `Fixed recovery policy selected ${fixedScope}`,
      };
    if (!decision || decision.strategy === 'abort') return undefined;
    const repeated = trailingRecoveryCount(run.recoveries, decision.strategy);
    if (repeated >= MAX_SAME_RECOVERY_STRATEGY) return undefined;
    const requestedScope =
      decision.strategy === 'retry-height'
        ? 'height'
        : decision.strategy === 'retry-screen' ||
            decision.strategy === 'switch-standard'
          ? 'screen'
          : 'point';
    const scope =
      requestedScope !== 'screen' && !checkpoint.direction.length
        ? 'screen'
        : requestedScope;
    return {
      evidence: {
        ...recoveryEvidence,
        budgets: {
          ...recoveryEvidence.budgets,
          sameStrategyAttempts: repeated,
        },
      },
      decision,
      scope,
    };
  }

  private recoveryEvidence(
    run: AutomaticRun,
    failure: RobotArmError,
  ): CalibrationRecoveryEvidence {
    const checkpoint = run.checkpoint;
    const state = run.session;
    const measurements = this.measurements?.snapshot();
    const strategyStats: Partial<
      Record<
        CalibrationRecoveryStrategy,
        { successes: number; failures: number }
      >
    > = {};
    for (const entry of run.recoveries) {
      let stats = strategyStats[entry.strategy];
      if (!stats) {
        stats = { successes: 0, failures: 0 };
        strategyStats[entry.strategy] = stats;
      }
      if (entry.outcome === 'success') stats.successes++;
      else stats.failures++;
    }
    return {
      version: 1,
      observedAt: new Date().toISOString(),
      calibrationSessionId: state.id,
      deviceId: this.options.deviceId,
      robotProfileId: this.input!.robotProfileId,
      toolProfileId: this.input!.toolProfileId,
      stage: state.stage,
      failure: {
        code: failure.code,
        message: failure.message,
        status: failure.status,
        ...(failure.details === undefined
          ? {}
          : { details: structuredClone(failure.details) }),
      },
      progress: {
        ...(checkpoint.next?.phase === undefined
          ? {}
          : { phase: checkpoint.next.phase }),
        ...(checkpoint.next?.targetId === undefined
          ? {}
          : { targetId: checkpoint.next.targetId }),
        directionSamples: checkpoint.direction.length,
        heightSamples: checkpoint.heights.length,
        gridSamples: checkpoint.grid.length,
      },
      ...(measurements === undefined
        ? {}
        : {
            measurements: {
              ...(measurements.capture === undefined
                ? {}
                : {
                    progress: structuredClone(measurements.capture),
                  }),
              recentPoints: structuredClone(measurements.points.slice(-8)),
              slideRecoveries: structuredClone(
                this.measurements?.slideRecoveries.slice(-4) ?? [],
              ),
            },
          }),
      budgets: {
        recoveryAttempts: run.recoveries.length,
        maxRecoveryAttempts: MAX_RECOVERY_ATTEMPTS,
        sameStrategyAttempts: 0,
        maxSameStrategyAttempts: MAX_SAME_RECOVERY_STRATEGY,
      },
      history: structuredClone(run.recoveries.slice(-8)),
      strategyStats,
    };
  }

  private samplingRetryScope(
    checkpoint: FastSamplingCheckpoint,
    error: RobotArmError,
  ): 'point' | 'height' | 'screen' | undefined {
    if (
      error.code === 'CALIBRATION_QUALITY' &&
      error.details?.recoveryPhase === 'height'
    )
      return 'height';
    if (
      error.code === 'CALIBRATION_QUALITY' &&
      error.details?.recoveryPhase === 'reference'
    )
      return 'screen';
    if (
      error.code === 'PHONE_STEP_TIMEOUT' ||
      error.code === 'VISION_UNAVAILABLE'
    )
      return checkpoint.direction.length ? 'point' : 'screen';
    const details = error.details;
    const retryDetails = details?.retryDetails;
    if (
      checkpoint.direction.length &&
      checkpoint.next?.phase === 'grid' &&
      error.code === 'TOUCH_CONTACT_LOST' &&
      details &&
      details.targetId === checkpoint.next.targetId &&
      details.recovery === 'vertical-probe' &&
      details.cause === 'TOUCH_CONTACT_LOST' &&
      details.retryCause === 'PHONE_TOUCH_UNSTABLE' &&
      retryDetails &&
      typeof retryDetails === 'object' &&
      'reason' in retryDetails &&
      retryDetails.reason === 'intermittent_contact'
    )
      return 'point';
    if (
      !checkpoint.direction.length &&
      error.code === 'PHONE_TOUCH_UNSTABLE' &&
      error.details?.reason === 'intermittent_contact'
    )
      return 'screen';
  }

  private async waitForSamplingReconnect(
    pending: NonNullable<CalibrationWorkflow['socketRecovery']>,
    guard: () => void,
    releasableContact?: string,
  ) {
    await pending.stop;
    const { session: s } = pending;
    const check = () => {
      guard();
      if (
        this.socketRecovery !== pending ||
        this.state !== s ||
        s.stage !== 'interrupted' ||
        this.currentGeometryKey() !== this.geometryKey
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Calibration context changed during recovery',
          409,
        );
    };
    while (performance.now() < pending.deadline) {
      check();
      const phone = this.phone.update;
      if (
        phone &&
        phone !== pending.phone &&
        this.phone.connected() &&
        (!phone.contact || phone.contact.id === releasableContact)
      ) {
        try {
          await this.runtime.recoverSamplingSocket(
            pending.operationId,
            pending.stopRevision,
            check,
          );
          check();
          return;
        } catch (error) {
          if (
            !isRobotArmError(error) ||
            !['BUSY', 'STATE_STALE'].includes(error.code)
          )
            throw error;
        }
      }
      await delay(200);
    }
    throw new RobotArmError(
      'PHONE_DISCONNECTED',
      'The calibration page did not recover. Keep the original page visible and fullscreen before restarting.',
      409,
    );
  }

  private async finishAutomaticCollection(s: SessionState, revision: number) {
    this.assertAttempt(revision);
    this.runtime.assertStopRevision(this.captureStopRevision!);
    s.automaticRecovery = undefined;
    if (
      s.stage === 'boundary-review' &&
      !s.explorationQuality?.warnings?.some(
        ({ percent }) => !Number.isFinite(percent) || percent < 0,
      )
    )
      await this.verifyFittedBoundary(s);
    if (s.stage === 'review') {
      try {
        const result = await this.acceptAutomatically();
        if (!result.accepted) s.error = result.reasons.join(' · ');
      } catch (error) {
        if (s.stage === 'review') s.error = errorText(error);
      }
    }
  }
  private async recordPosition(
    recordTaskPosition = false,
    recordBoundary = false,
  ) {
    const s = this.state!;
    const stage = recordBoundary
      ? 'positioning-boundary'
      : recordTaskPosition
        ? 'positioning-safe'
        : 'positioning';
    const task = this.runtime.collectWebPoints(this.input!, async (host) => {
      while (s.stage === stage && !this.recordPositionRequested) {
        host.check();
        await delay(50, undefined, { signal: host.signal });
      }
      if (s.stage !== stage) return;
      const pose = await host.finishDrag();
      await this.assertMechanicalFrame();
      host.check();
      if (s.stage !== stage) return;
      if (recordTaskPosition) {
        const tool = this.runtime.profileStore.getTool(
          this.input!.toolProfileId,
        );
        if (this.fittedGeometry)
          assertSafeObservation(
            this.fittedGeometry,
            pose,
            tool.offsetMm,
            this.input!.motion!.safeHeightMm,
          );
        s.safePosition = pose;
        if (!this.fittedGeometry) s.referencePosition = undefined;
        s.stage = this.fittedGeometry ? 'return-ready' : 'ready';
      } else if (recordBoundary) {
        if (s.cameraBoundaryPosition) s.cameraBoundaryEndPosition = pose;
        else s.cameraBoundaryPosition = pose;
        s.stage = 'ready';
      } else {
        this.geometricTransferAttempt = undefined;
        s.referencePosition = pose;
        s.stage = 'ready';
      }
      s.error = undefined;
    });
    this.captureOperationId = this.runtime.current()?.requestId;
    await task;
  }
  /**
   * Measure the camera-side envelope before the search runs. The pattern is
   * small and slow, stays inside a box around the operator's start, and the
   * result becomes the hard motion limit recorded as an installation envelope.
   */
  private async probeCameraEnvelope(args: {
    host: Pick<AutomaticCaptureHost, 'read'> &
      Required<Pick<AutomaticCaptureHost, 'preflight'>>;
    inspect: (pose: CartesianPose) => Promise<ReferenceInspection>;
    move: AutomaticCaptureHost['move'];
    tool: ToolProfile;
    motion: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>;
    signal: AbortSignal;
    check: () => void;
    sideCameraId?: string;
    preferredCenter?: WebPoint;
    onFixedCameraCheck: (reason: string) => void;
    startMarkerAudit: (audit: MarkerProbeAudit) => void;
    readBoundaryModelRequests: () => number | undefined;
    envelopeStarted: number;
    probeStart: CartesianPose;
    onMarkerProbeShadow?: ReferencePositioningOptions['onMarkerProbeShadow'];
    onProbeProjection?: ReferencePositioningOptions['onProbeProjection'];
    onProbeSupplement?: ReferencePositioningOptions['onProbeSupplement'];
    onProbeProgress?: ReferencePositioningOptions['onProbeProgress'];
    measure: <T>(event: string, run: () => Promise<T>) => Promise<T>;
  }) {
    const input = this.input!;
    const correction = this.options.vision.getCorrection?.();
    if (!correction)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Check the camera mapping before measuring the camera-side envelope.',
        409,
      );
    const store = this.runtime.profileStore;
    const screenCorrections = this.options.probeScreenCorrections?.() ?? [];
    const correctionsKey = semanticJson(screenCorrections);
    const profiles = store.list();
    const mappedIds = [
      this.options.deviceId,
      ...screenCorrections.map(({ screenId }) => screenId),
    ];
    const withProbeScreenId = (
      diagnostic?: CalibrationProbeProjectionDiagnostic,
    ) =>
      diagnostic && {
        ...diagnostic,
        screenId: mappedIds[diagnostic.screenIndex],
      };
    const screenScope = () => {
      const data = store.list();
      return {
        screenIds: (data.screenTargets ?? [])
          .filter(
            (target) =>
              target.cameraId === input.cameraId &&
              !target.archived &&
              !target.pending,
          )
          .map((target) => target.id),
        screenMappingFingerprints: Object.fromEntries(
          mappedIds.flatMap((id) => {
            const fingerprint =
              id && data.calibrationMappings?.[id]?.mapping.vision.fingerprint;
            return id && fingerprint ? [[id, fingerprint] as const] : [];
          }),
        ),
      };
    };
    const scope = screenScope();
    const scopeKey = semanticJson(scope);
    const additionalCorrections = screenCorrections.map(
      ({ correction }) => correction,
    );
    const cameraIds = { overhead: input.cameraId, side: args.sideCameraId };
    const previousEnvelope = store.installationEnvelope(input);
    const coversActiveScreens =
      scope.screenIds.length > 0 &&
      scope.screenIds.length === mappedIds.length &&
      scope.screenIds.every((id) => mappedIds.includes(id));
    const completeScreenScope =
      coversActiveScreens &&
      scope.screenIds.every((id) => scope.screenMappingFingerprints[id]);
    const canReuseForGroup =
      Boolean(args.sideCameraId) && !previousEnvelope && completeScreenScope;
    const startTip = contactPoint(args.probeStart, args.tool.offsetMm);
    const workAreaCorners = [-PROBE_BOX_MM, PROBE_BOX_MM].flatMap((dx) =>
      [-PROBE_BOX_MM, PROBE_BOX_MM].map((dy) => ({
        x: startTip.x + dx,
        y: startTip.y + dy,
      })),
    );
    const markerAudit =
      args.sideCameraId &&
      new MarkerProbeAudit(
        {
          correction,
          additionalCorrections,
          cameraIds: { overhead: input.cameraId, side: args.sideCameraId },
          workAreaCorners,
        },
        args.readBoundaryModelRequests,
        args.envelopeStarted,
        args.onMarkerProbeShadow,
      );
    if (markerAudit) {
      args.startMarkerAudit(markerAudit);
      // Cold installations can have all current outlines before each screen
      // has a durable mapping fingerprint. The shadow never reuses these fits.
      if (!coversActiveScreens)
        markerAudit.invalidate('incomplete-screen-mappings');
    }
    const hasProbeHistory = Boolean(profiles.installationCameraProbes?.length);
    if (!args.sideCameraId) args.onFixedCameraCheck('no-side-camera');
    else if (previousEnvelope)
      args.onFixedCameraCheck('current-envelope-present');
    else if (!completeScreenScope)
      args.onFixedCameraCheck('incomplete-screen-mappings');
    else
      args.onFixedCameraCheck(
        hasProbeHistory
          ? 'no-independent-observations'
          : 'no-saved-observations',
      );
    let cameraFrames: ReferenceInspection['cameraFrames'];
    let orientation: CartesianPose['orientation'] | undefined;
    let consistentCapture = true;
    let latestStereoView: ReferenceInspection | undefined;
    let cameraCandidates:
      | { saved: InstallationCameraProbe; derivation: ProbeDerivation }[]
      | undefined;
    let reusedCamera: InstallationCameraProbe | undefined;
    const observationKey = ({ tip, overhead, side }: ProbeObservation) =>
      semanticJson([tip, overhead, side]);
    const independentObservations = new Set<string>();
    const stereoObservations = new Map<string, StereoCameraSample>();
    const probe = await runCameraProbe({
      host: {
        read: () => args.host.read(),
        preflight: async (poses, motion) => {
          await args.host.preflight([...poses], {
            speed: motion.actionSpeed,
            acceleration: motion.actionAcceleration,
          });
        },
        move: (pose, motion) =>
          args.move(pose, {
            speed: motion.actionSpeed,
            acceleration: motion.actionAcceleration,
          }),
        check: args.check,
      },
      tool: args.tool,
      motion: args.motion,
      correction,
      additionalCorrections,
      cameraIds,
      preferredCenter: args.preferredCenter,
      onProbeProgress: (progress) => {
        if (progress.stage !== 'verified') args.onProbeProgress?.(progress);
      },
      onProbeProjection: (diagnostic) => {
        args.onProbeProjection?.(withProbeScreenId(diagnostic));
      },
      onProbeSupplement: (progress) => {
        args.onProbeSupplement?.({
          ...progress,
          before: withProbeScreenId(progress.before),
          after: withProbeScreenId(progress.after),
        });
      },
      reuse: canReuseForGroup
        ? (observations) => {
            if (!consistentCapture) {
              args.onFixedCameraCheck('inconsistent-capture-or-orientation');
              return;
            }
            if (!cameraCandidates?.length) return;
            const witnesses = observations.filter((observation) =>
              independentObservations.has(observationKey(observation)),
            );
            if (witnesses.length < MIN_PROBE_REUSE_SAMPLES) {
              args.onFixedCameraCheck('insufficient-independent-observations');
              return;
            }
            const atHeight = cameraCandidates.filter(({ saved }) =>
              witnesses.every(({ tip }) =>
                probePlaneMatchesHeight(saved.planeZmm, tip.z),
              ),
            );
            const match = atHeight.find(({ derivation }) =>
              savedProbeMatchesLive(derivation, witnesses),
            );
            args.onFixedCameraCheck(
              match
                ? 'verified'
                : atHeight.length
                  ? 'live-projection-mismatch'
                  : 'probe-height-mismatch',
            );
            if (!match) return;
            reusedCamera = match.saved;
            return match.derivation;
          }
        : undefined,
      observe: async (pose) => {
        const view = await args.inspect(pose);
        view.check();
        if (
          !view.cameraFrames ||
          (cameraFrames &&
            semanticJson(cameraFrames) !== semanticJson(view.cameraFrames)) ||
          (orientation &&
            quaternionDistance(pose.orientation, orientation) >
              REFERENCE_ORIENTATION_TOLERANCE_RAD)
        )
          consistentCapture = false;
        cameraFrames ??= view.cameraFrames;
        orientation ??= pose.orientation;
        if (view.stereoScreenCorners && view.travelClearance === 'clear')
          latestStereoView = view;
        const currentTips = view.currentProbeTips;
        if (
          consistentCapture &&
          currentTips &&
          !currentTips.compared &&
          semanticJson(currentTips.cameraFrames) ===
            semanticJson(cameraFrames) &&
          view.travelClearance === 'clear'
        ) {
          const tip = contactPoint(pose, args.tool.offsetMm);
          stereoObservations.set(semanticJson(tip), {
            tip,
            overhead: currentTips.overhead,
            side: currentTips.side,
          });
        }
        if (
          args.sideCameraId &&
          consistentCapture &&
          view.cameraFrames &&
          view.independentProbeFrame &&
          view.overheadTip &&
          view.sideTip
        ) {
          const tip = contactPoint(pose, args.tool.offsetMm);
          const observation = {
            tip,
            overhead: view.overheadTip,
            side: view.sideTip,
          };
          independentObservations.add(observationKey(observation));
          if (canReuseForGroup && !cameraCandidates) {
            const captures = store.installationCameraProbes({
              ...input,
              sideCameraId: args.sideCameraId,
              ...view.cameraFrames,
            });
            const planes = captures.filter((saved) =>
              probePlaneMatchesHeight(saved.planeZmm, tip.z),
            );
            cameraCandidates = planes.flatMap((saved) => {
              const derivation = deriveProbeEnvelopeFromSavedProbe({
                probe: saved,
                correction,
                additionalCorrections,
              });
              return derivation ? [{ saved, derivation }] : [];
            });
            if (!hasProbeHistory)
              args.onFixedCameraCheck('no-saved-observations');
            else if (!captures.length)
              args.onFixedCameraCheck('no-matching-camera-setup-or-capture');
            else if (!planes.length)
              args.onFixedCameraCheck('probe-height-mismatch');
            else if (!cameraCandidates.length)
              args.onFixedCameraCheck('saved-fit-unusable-for-screen-group');
            else
              args.onFixedCameraCheck('insufficient-independent-observations');
          }
        }
        const refine = view.refineOverheadTip;
        return {
          overheadTip: view.overheadTip,
          sideTip: view.sideTip,
          clearance: view.travelClearance,
          checkObservation: view.check,
          onSample: markerAudit
            ? (sample) => {
                if (!consistentCapture)
                  markerAudit.invalidate('capture-changed');
                // A clearance comparison may have selected a separate current-only
                // tip reading. Use its own marker frames for both coordinates.
                if (
                  currentTips &&
                  !currentTips.compared &&
                  currentTips.probeScreenMarkers &&
                  semanticJson(currentTips.cameraFrames) ===
                    semanticJson(view.cameraFrames)
                ) {
                  markerAudit.sample(
                    {
                      tip: sample.tip,
                      overhead: currentTips.overhead,
                      side: currentTips.side,
                    },
                    true,
                    currentTips.probeScreenMarkers,
                  );
                } else {
                  markerAudit.sample(
                    sample,
                    view.independentProbeFrame === true,
                    view.probeScreenMarkers,
                    view.readIndependentProbeTips,
                  );
                }
              }
            : undefined,
          refineOverheadTip: refine
            ? (hint) => args.measure('tipRefinement', () => refine(hint))
            : undefined,
        };
      },
      signal: args.signal,
    });
    const retainedCamera = probe.reused ? reusedCamera : undefined;
    if (markerAudit) {
      if (probe.reused) markerAudit.invalidate('fixed-camera-reused');
      else markerAudit.fullProbe = probe.derivation;
    }
    const retainedCameraKey = retainedCamera && semanticJson(retainedCamera);
    let checkStereoEvidence: (() => void) | undefined;
    const assertCurrent = () => {
      args.check();
      checkStereoEvidence?.();
      if (
        semanticJson(this.options.vision.getCorrection?.()) !==
          semanticJson(correction) ||
        semanticJson(this.options.probeScreenCorrections?.() ?? []) !==
          correctionsKey ||
        semanticJson(screenScope()) !== scopeKey
      )
        throw new RobotArmError(
          'MAPPING_REQUIRED',
          'A screen outline changed while the camera-side envelope was measured. Retry the probe.',
          409,
        );
      const currentEnvelope = store.installationEnvelope(input);
      if (
        currentEnvelope?.id !== previousEnvelope?.id ||
        currentEnvelope?.fingerprint !== previousEnvelope?.fingerprint ||
        (probe.reused &&
          (!retainedCamera ||
            !store
              .installationCameraProbes(retainedCamera)
              .some((record) => semanticJson(record) === retainedCameraKey)))
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'The camera calibration changed while the boundaries were being prepared.',
          409,
        );
    };
    assertCurrent();
    const boundaries = envelopeKeepOuts(probe.derivation.boundaries);
    // Publish only after confirming the arm is on the allowed side.
    const tip = contactPoint(await args.host.read(), args.tool.offsetMm);
    if (boundaryExcessMm(tip, boundaries) > 0)
      throw new RobotArmError(
        'PROBE_INCOMPLETE',
        'The probe ended outside the measured camera-side envelope. Move the stylus over the screens and retry.',
        409,
        { probeReason: 'start-outside-envelope' },
      );
    const robot = store.getRobot(input.robotProfileId);
    const side = probe.derivation.side;
    const probeEnvelope: InstallationEnvelope = {
      id: randomUUID(),
      derivedAt: new Date().toISOString(),
      robotProfileId: input.robotProfileId,
      toolProfileId: input.toolProfileId,
      cameraId: input.cameraId,
      robotGeometryRevision: robot.geometryRevision,
      toolGeometryRevision: args.tool.geometryRevision,
      boundaries,
      cameras: installationCameraSides(probe.derivation, cameraIds),
      fidelity: 'probe',
      fingerprint: probe.derivation.fingerprint,
      probe: {
        planeZmm: probe.reused
          ? probe.derivation.overhead.planeZmm
          : probe.planeZmm,
        spanMm: probe.derivation.overhead.spanMm,
        samples: probe.derivation.overhead.samples,
      },
      // Staleness: a different lens mapping or screen set needs a new probe.
      ...(profiles.workstation?.vision?.fingerprint && {
        visionFingerprint: profiles.workstation.vision.fingerprint,
      }),
      ...scope,
    };
    let envelope = probeEnvelope;
    let stereoScreenCount = 0;
    const view = latestStereoView;
    const stereoScreenCorners = view?.stereoScreenCorners;
    if (
      consistentCapture &&
      completeScreenScope &&
      cameraFrames &&
      args.sideCameraId &&
      view &&
      stereoScreenCorners &&
      stereoObservations.size >= MIN_PROBE_REUSE_SAMPLES
    ) {
      const cached = store
        .installationCameraProbes({
          ...input,
          sideCameraId: args.sideCameraId,
          ...cameraFrames,
        })
        .filter(
          ({ orientation }) =>
            quaternionDistance(orientation, probe.orientation) <=
            REFERENCE_ORIENTATION_TOLERANCE_RAD,
        );
      const model = fitStereoCameraModel(
        cached.flatMap(({ samples }) => samples),
      );
      if (
        model &&
        stereoCameraMatchesLive(model, [...stereoObservations.values()])
      ) {
        const screens = [
          { screenId: this.options.deviceId, correction },
          ...screenCorrections,
        ];
        const corners = await args.measure('stereoScreen', () =>
          Promise.all(
            screens.map(({ screenId, correction }) => {
              const layout =
                screenId &&
                profiles.calibrationMappings?.[screenId]?.mapping.layout;
              return layout
                ? stereoScreenCorners(model, layout, correction)
                : undefined;
            }),
          ),
        );
        args.check();
        const quads = corners.filter(
          (quad): quad is readonly Vector3[] =>
            !!quad &&
            quad.length === 4 &&
            quad.every(
              ({ z }) => z < probe.planeZmm - REFERENCE_POSITION_TOLERANCE_MM,
            ),
        );
        const updated =
          quads.length === screens.length &&
          refineEnvelopeWithQuads({ envelope, quads });
        if (updated && boundaryExcessMm(tip, updated.boundaries) <= 0) {
          // The screen surfaces are optically measured, with contact verification
          // still required. Preserve the provisional status until that succeeds.
          envelope = { ...updated, fidelity: 'probe' };
          stereoScreenCount = quads.length;
          checkStereoEvidence = view.check;
        }
      }
    }
    // The surrounding collection already owns the runtime's motion lease.
    args.check();
    const cameraProbe: InstallationCameraProbe | undefined =
      !probe.reused &&
      side &&
      args.sideCameraId &&
      consistentCapture &&
      cameraFrames
        ? {
            robotProfileId: input.robotProfileId,
            toolProfileId: input.toolProfileId,
            robotGeometryRevision: robot.geometryRevision,
            toolGeometryRevision: args.tool.geometryRevision,
            cameraId: input.cameraId,
            sideCameraId: args.sideCameraId,
            ...cameraFrames,
            sampledAt: probeEnvelope.derivedAt,
            planeZmm: probe.planeZmm,
            orientation: probe.orientation,
            samples: probe.observations.flatMap(({ tip, overhead, side }) =>
              overhead && side ? [{ tip, overhead, side }] : [],
            ),
          }
        : undefined;
    await args.measure('save', async () => {
      try {
        await store.saveInstallationEnvelope(
          envelope,
          cameraProbe,
          assertCurrent,
        );
      } catch (error) {
        if (
          !checkStereoEvidence ||
          !isRobotArmError(error) ||
          error.details?.referenceObservationExpired !== true
        )
          throw error;
        checkStereoEvidence = undefined;
        envelope = probeEnvelope;
        stereoScreenCount = 0;
        await store.saveInstallationEnvelope(
          envelope,
          cameraProbe,
          assertCurrent,
        );
      }
    });
    args.check();
    args.onProbeProgress?.({ stage: 'verified', moves: probe.poses.length });
    return {
      envelope,
      attempts: probe.attempts,
      rejectedPreflights: probe.rejectedPreflights,
      supplementalSamples: probe.supplementalSamples,
      viewRecoverySamples: probe.viewRecoverySamples,
      projectionSupplementalSamples: probe.projectionSupplementalSamples,
      viewLimited: probe.viewLimited,
      inwardSearch: probe.inwardSearch,
      overheadRereads: probe.overheadRereads,
      stereoScreenCount,
      fixedCameraReuse: canReuseForGroup
        ? probe.reused
          ? 'verified'
          : cameraCandidates?.length
            ? 'live-check-incomplete'
            : 'no-compatible-fit'
        : undefined,
    };
  }
  private async capturePoints(
    checkpoint?: FastSamplingCheckpoint,
    onRetry?: (evidence: SamplingRetryEvidence) => void,
  ) {
    const s = this.state!;
    const input = this.input!;
    const tool = this.runtime.profileStore.getTool(input.toolProfileId);
    const measurements =
      this.measurements ??
      new AutomaticCapture(
        s.mapping!.layout,
        tool.offsetMm,
        this.changed,
        s.explorationMode,
      );
    this.measurements = measurements;
    if (checkpoint && this.phone.connected())
      measurements.receive(this.phone.update!);
    const postponeBoundaryBatchId = this.boundaryPostponedBatchId;
    const geometricTransfer = this.usesGeometricBatchTransfer(s);
    const onMotionPreview = this.batchMotionPreview;
    const boundaryPose = this.batchBoundaryPose;
    const onBoundaryPose: BoundaryPoseObserver | undefined =
      postponeBoundaryBatchId && boundaryPose?.attemptId === s.id
        ? async (pose, signal, phase) => {
            if (
              signal.aborted ||
              this.state !== s ||
              s.stage !== 'collecting' ||
              this.boundaryPostponedBatchId !== postponeBoundaryBatchId ||
              this.batchBoundaryPose !== boundaryPose
            )
              return;
            try {
              return await boundaryPose.observe(
                structuredClone(pose),
                signal,
                phase,
              );
            } catch (error) {
              if (!signal.aborted)
                debug(
                  `Boundary pose evidence unavailable: ${errorText(error)}`,
                );
            }
          }
        : undefined;
    const collectionInput = {
      ...input,
      postponeBoundaryBatchId,
      onBoundaryPose: geometricTransfer ? onBoundaryPose : undefined,
      onPayloadRecheck: (waiting: boolean) => {
        s.recheckingPayload = waiting || undefined;
        this.changed();
      },
    };
    const collect = async (
      host: AutomaticCaptureHost &
        Required<Pick<AutomaticCaptureHost, 'preflight'>>,
    ) => {
      await this.assertMechanicalFrame(true);
      host.check();
      const teaching = this.runtime.profileStore.installationTeaching(input);
      if (s.teachingId && teaching?.id !== s.teachingId)
        throw new RobotArmError(
          'CALIBRATION_INVALID',
          'Installation teaching changed',
          409,
        );
      const reference = s.referencePosition!;
      const knownTravelTipZMm = Math.max(
        knownScreenTravelHeight(this.runtime.profileStore.list(), input),
        this.batchTravelTipZMm ?? Number.NEGATIVE_INFINITY,
      );
      const allowDirectTravel =
        (s.explorationMode === 'fast' || s.explorationMode === 'slide') &&
        teaching !== undefined &&
        semanticJson(reference) === semanticJson(teaching.referencePose);
      const travelToReference = async (reason: 'approach' | 'return') => {
        s.referenceTravel = reason;
        this.changed();
        try {
          await moveToTaughtPosition(
            host,
            teaching,
            tool,
            reference,
            input.motion!,
            knownTravelTipZMm,
            {
              attemptId: s.id,
              direction: reason,
              allowDirect:
                allowDirectTravel ||
                (geometricTransfer && reason === 'approach'),
              onMotionPreview,
            },
          );
        } catch (error) {
          if (!isRobotArmError(error)) throw error;
          throw new RobotArmError(error.code, error.message, error.status, {
            ...error.details,
            referenceTravel: reason,
          });
        } finally {
          s.referenceTravel = undefined;
          this.changed();
        }
      };
      if (!checkpoint?.direction.length) {
        if (geometricTransfer || (teaching && !postponeBoundaryBatchId))
          await travelToReference('approach');
        else if (postponeBoundaryBatchId) {
          const current = await host.read();
          if (
            distance(current.positionMm, reference.positionMm) >
              REFERENCE_POSITION_TOLERANCE_MM ||
            quaternionDistance(current.orientation, reference.orientation) >
              REFERENCE_ORIENTATION_TOLERANCE_RAD
          )
            throw new RobotArmError(
              'NOT_READY',
              'The robot moved after the reference positioning check.',
              409,
            );
        }
      }
      let lastMoveConfirmed = false;
      let samplingPose: CartesianPose | undefined;
      const checkCollecting = () => {
        host.check();
        if (s.stage !== 'collecting')
          throw new RobotArmError(
            'ACTION_STOPPED',
            'Automatic collection stopped',
            409,
          );
      };
      const samplingTiming = new Map<string, { count: number; ms: number }>();
      const trackTiming = (event: string, elapsedMs: number) => {
        const previous = samplingTiming.get(event) ?? { count: 0, ms: 0 };
        samplingTiming.set(event, {
          count: previous.count + 1,
          ms: previous.ms + elapsedMs,
        });
      };
      try {
        await measurements.run(
          {
            ...host,
            check: checkCollecting,
            read: async () => {
              samplingPose = await host.read();
              return samplingPose;
            },
            preflight: async (poses, options) => {
              const [target] = poses;
              if (!samplingPose || !target || !onMotionPreview)
                return host.preflight(poses, options);
              reportBatchMotionSegment(
                onMotionPreview,
                'sample',
                'preflight',
                samplingPose,
                target,
                tool.offsetMm,
              );
              try {
                await host.preflight(poses, options);
              } finally {
                reportBatchMotionPreview(onMotionPreview);
              }
            },
            move: async (pose, options) => {
              lastMoveConfirmed = false;
              if (samplingPose)
                reportBatchMotionSegment(
                  onMotionPreview,
                  'sample',
                  'moving',
                  samplingPose,
                  pose,
                  tool.offsetMm,
                );
              try {
                const actual = await host.move(pose, options);
                samplingPose = actual;
                lastMoveConfirmed = true;
                return actual;
              } finally {
                reportBatchMotionPreview(onMotionPreview);
              }
            },
          },
          reference,
          {
            tool,
            checkpoint,
            webToImage: s.mapping!.webToImage,
            fixedFirstProbe: this.fixedFirstProbe,
            directTravel: allowDirectTravel
              ? {
                  teaching,
                  minimumTipZMm: Math.max(
                    contactPoint(reference, tool.offsetMm).z,
                    knownTravelTipZMm,
                  ),
                }
              : undefined,
            minimumTravelTipZMm: Math.max(
              teaching
                ? contactPoint(teaching.referencePose, tool.offsetMm).z
                : Number.NEGATIVE_INFINITY,
              this.batchTravelTipZMm ?? Number.NEGATIVE_INFINITY,
              postponeBoundaryBatchId
                ? contactPoint(reference, tool.offsetMm).z
                : Number.NEGATIVE_INFINITY,
            ),
            onTiming: trackTiming,
            onBoundaryLift: onBoundaryPose
              ? (pose) => onBoundaryPose(pose, host.signal, 'lift')
              : undefined,
            screen: {
              ...input.motion!,
              id: s.id,
              name: 'Exploration draft',
              revision: 1,
              geometryRevision: 1,
              updatedAt: new Date().toISOString(),
              direction: 'right-down',
              physicalWidthMm: 0,
              physicalHeightMm: 0,
              pixelWidth: input.width,
              pixelHeight: input.height,
            },
          },
        );
        await this.assertMechanicalFrame(true);
        checkCollecting();
        this.fitMeasurements();
        this.logSamplingTiming(s.id, samplingTiming);
      } catch (error) {
        this.logSamplingTiming(s.id, samplingTiming);
        const retryScope =
          checkpoint &&
          isRobotArmError(error) &&
          this.samplingRetryScope(checkpoint, error);
        if (
          this.automaticRun?.session === s &&
          s.stage === 'collecting' &&
          isRobotArmError(error) &&
          error.code === 'PHONE_DISCONNECTED'
        )
          this.interrupt(error.message, error, 'phone-timeout');
        if (
          !lastMoveConfirmed ||
          !isRobotArmError(error) ||
          (checkpoint && error.code === 'TOUCH_SAFETY_LIMIT') ||
          (!recoverableSamplingErrors.has(error.code) && !retryScope)
        )
          throw error;
        checkCollecting();
        await this.assertMechanicalFrame(true);
        checkCollecting();
        if (
          retryScope &&
          retryScope !== 'screen' &&
          teaching &&
          (this.automaticRun?.recoveries.length ?? 0) === 0
        ) {
          const pose = await host.read();
          checkCollecting();
          onRetry?.({ error, pose, contactId: this.phone.update?.contact?.id });
          throw error;
        }
        try {
          await travelToReference('return');
          onRetry?.({ error });
        } catch (returnError) {
          throw new RobotArmError(
            isRobotArmError(returnError)
              ? returnError.code
              : 'REFERENCE_RETURN_FAILED',
            `${error.message}. Return to the calibration reference failed: ${errorText(returnError)}`,
            isRobotArmError(returnError) ? returnError.status : 409,
            { samplingError: error.code },
          );
        }
        throw error;
      }
      // Sampling can finish with the tip pressed. Park using the measured
      // reference before waiting for a review of the new geometry.
      if (lastMoveConfirmed && s.explorationQuality?.warnings?.length)
        await travelToReference('return');
      if (
        measurements.coarsePhoneObservations.length ||
        measurements.slideRecoveries.length
      )
        void this.runtime.auditStore?.record({
          kind: 'calibration',
          id: s.id,
          outcome: 'completed',
          detail: structuredClone({
            stage: 'automatic-sampling',
            deviceId: this.options.deviceId,
            coarsePhoneObservations: measurements.coarsePhoneObservations,
            slideRecoveries: measurements.slideRecoveries,
          }),
        });
    };
    const task = this.runtime.collectAutomaticPoints(collectionInput, collect);
    this.captureOperationId = this.runtime.current()?.requestId;
    let outlineCheck: Promise<void> | undefined;
    let nextOutlineCheck = 0;
    const watchdog = setInterval(() => {
      if (s.stage === 'collecting' && !this.phone.connected())
        this.interrupt(
          'Phone feedback was lost during automatic collection',
          undefined,
          'phone-timeout',
        );
      if (
        s.stage === 'collecting' &&
        !outlineCheck &&
        Date.now() >= nextOutlineCheck
      ) {
        nextOutlineCheck = Date.now() + 1_000;
        outlineCheck = this.assertMechanicalFrame(true)
          .catch((error) => {
            if (s.stage === 'collecting')
              this.interrupt(errorText(error), error);
          })
          .finally(() => {
            outlineCheck = undefined;
          });
      }
    }, 100);
    try {
      await task;
    } finally {
      clearInterval(watchdog);
      await outlineCheck;
    }
    if (s.stage !== 'collecting') return;
    s.automaticRecovery = undefined;
    this.runtime.assertStopRevision(this.captureStopRevision!);
    if (s.explorationQuality?.warnings?.length) {
      s.stage = 'boundary-review';
      this.changed();
      return;
    }
    await this.verifyFittedBoundary(s);
  }

  private async verifyFittedBoundary(s: SessionState) {
    this.runtime.assertStopRevision(this.captureStopRevision!);
    s.stage = 'returning';
    this.changed();
    const input = this.input!;
    const screenId = this.options.deviceId;
    const envelope = this.runtime.profileStore.installationEnvelope(input);
    let verificationEnvelope: VerificationEnvelope | undefined;
    if (
      screenId &&
      envelope?.fidelity === 'probe' &&
      this.automaticEvidence &&
      s.explorationQuality?.warnings?.length === 0
    ) {
      await this.assertMechanicalFrame(true);
      const boundaries = verificationBoundariesForScreen({
        envelope,
        screenId,
        geometry: this.fittedGeometry!,
      });
      if (boundaries)
        verificationEnvelope = {
          cameraId: envelope.cameraId,
          id: envelope.id,
          fingerprint: envelope.fingerprint,
          boundaries,
        };
    }
    await this.adopt(this.fittedGeometry!, s.referencePosition!, false);
    if (s.stage !== 'returning') return;
    s.stage = 'safety';
    this.observeTechnicalStage();
    const phone = this.phone.update;
    const assertBoundaryFrame = async () => {
      await this.assertMechanicalFrame(true);
      const current = this.phone.update;
      if (
        s.explorationMode === 'slide' &&
        (current?.browserInstanceId ?? current?.pageId) !==
          (phone?.browserInstanceId ?? phone?.pageId)
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Calibration page changed during boundary verification',
          409,
        );
    };
    const verify = async (
      boundaryStep?: CalibrationCommand['boundaryStep'],
    ) => {
      s.calibration = await this.runtime.calibrationCommand(
        s.calibration!.id,
        {
          type: 'verify-automatic-boundary',
          ...(boundaryStep && { boundaryStep }),
          accepted: true,
          commandId: randomUUID(),
          expectedRevision: s.calibration!.revision,
        },
        assertBoundaryFrame,
        this.changed,
        this.visibilityVerifier(),
        verificationEnvelope,
      );
    };
    if (s.explorationMode === 'slide') {
      const revision = this.attemptRevision;
      let recovered = false;
      for (const step of ['hover', 'contact', 'parking'] as const) {
        this.assertAttempt(revision);
        this.runtime.assertStopRevision(this.captureStopRevision!);
        if (s.stage !== 'safety') return;
        try {
          this.boundaryPreflight = s;
          try {
            await assertBoundaryFrame();
          } finally {
            this.boundaryPreflight = undefined;
          }
          await verify(step);
        } catch (error) {
          const current = this.runtime.getSession(s.calibration!.id);
          if (
            recovered ||
            s.stage !== 'safety' ||
            current.status !== 'active' ||
            !isRobotArmError(error) ||
            error.details?.recoveryRequired === true ||
            !['PHONE_DISCONNECTED', 'VISION_UNAVAILABLE'].includes(error.code)
          )
            throw error;
          recovered = true;
          this.boundaryPreflight = s;
          s.automaticRecovery = {
            kind: 'verification',
            reason: error.message,
            attempt: 2,
          };
          this.changed();
          try {
            await this.waitForVerificationPage(s, revision, phone);
          } finally {
            this.boundaryPreflight = undefined;
            s.automaticRecovery = undefined;
            this.changed();
          }
          s.calibration = current;
          await verify(step);
        }
      }
    } else await verify();
    if (s.stage !== 'safety') return;
    const calibration = s.calibration;
    if (!calibration)
      throw new RobotArmError(
        'INVALID_SESSION',
        'Boundary verification session is missing',
        409,
      );
    const auto = calibration.auto;
    if (auto?.deferParkingBatchId || auto?.observationRecorded) {
      s.safePosition = auto.observationRecorded
        ? calibration.candidate!.observationPose
        : undefined;
      s.stage = 'review';
    } else {
      s.safePosition = undefined;
      s.stage = 'return-ready';
      /*
       * A dual-camera installation always searches the Safe Position itself
       * first: the eye-level view can verify a camera-clear pose the overhead
       * view alone cannot justify. A failed search keeps the manual fallback
       * and reports why it stopped.
       */
      if (await this.options.hasEyeLevelCamera?.()) {
        try {
          await this.parkSafePositionAutomatically(s, this.attemptRevision);
        } catch (error) {
          s.stage = 'return-ready';
          s.safePosition = undefined;
          s.error = errorText(error);
        }
      } else if (s.teachingId)
        s.error =
          auto?.cameraVisibility?.clear === false
            ? 'The camera could not verify the current screen after automatic parking. Check the live view or record a Safe Position manually.'
            : 'No reachable camera-clear Safe Position was found within the bounded search.';
    }
    this.changed();
  }

  private async waitForVerificationPage(
    s: SessionState,
    revision: number,
    phone?: CalibrationPageUpdate,
  ) {
    const deadline = performance.now() + SAMPLING_RECOVERY_MS;
    await delay(200);
    while (true) {
      this.assertAttempt(revision);
      this.runtime.assertStopRevision(this.captureStopRevision!);
      const current = this.phone.update;
      if (
        s.stage !== 'safety' ||
        (current?.browserInstanceId ?? current?.pageId) !==
          (phone?.browserInstanceId ?? phone?.pageId) ||
        (current && !sameLayout(s.mapping!.layout, current.layout))
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Calibration context changed during recovery',
          409,
        );
      if (
        this.phone.connected() &&
        !current?.contact &&
        Date.now() - this.phone.lastUpdateAt <
          CALIBRATION_PHONE_POLICY.measurementFreshMs
      ) {
        await this.assertMechanicalFrame(true);
        this.assertAttempt(revision);
        return;
      }
      if (performance.now() >= deadline)
        throw new RobotArmError(
          'PHONE_DISCONNECTED',
          'The calibration page did not recover. Keep the original page visible and fullscreen before restarting.',
          409,
        );
      await delay(200);
    }
  }

  /**
   * Sampling stages are a fixed cost; log them per attempt so a speed change can
   * be read off one normal run instead of a dedicated experiment.
   */
  private logSamplingTiming(
    attemptId: string,
    timing: ReadonlyMap<string, { count: number; ms: number }>,
  ) {
    if (!timing.size) return;
    // One JSON object per attempt so the log report can parse it without
    // depending on the logger's object formatting.
    debug(
      `Automatic sampling timing ${JSON.stringify({
        attemptId,
        deviceId: this.options.deviceId,
        timing: Object.fromEntries(
          [...timing].map(([event, entry]) => [
            event,
            { count: entry.count, ms: Math.round(entry.ms) },
          ]),
        ),
      })}`,
    );
  }

  /**
   * Reference positioning is one model round trip per search step. Log the
   * split per search, and the steps themselves, so a slow first screen can be
   * attributed to the model, the frames or the motion without a re-run.
   */
  private logReferenceTiming(
    attemptId: string,
    bootstrap: boolean,
    reading: {
      totalMs: number;
      markerWaitMs: number;
      timing: ReadonlyMap<string, { count: number; ms: number }>;
      steps: readonly VisualReferenceStep[];
      entryProjections: readonly VisualEntryProjection[];
      /** How much the recorded reference pose is worth, when one was recorded. */
      quality?: ReferenceQuality;
      /** Set when the search threw; a slow failure and a slow success differ. */
      failure?: { code: string; message: string };
    },
  ) {
    if (!reading.timing.size && !reading.steps.length) return;
    const servo = (kind: VisualReferenceStep['kind']) =>
      reading.steps.filter((step) => step.kind === kind);
    const sum = (
      steps: readonly VisualReferenceStep[],
      pick: 'moveMs' | 'observeMs',
    ) => Math.round(steps.reduce((total, step) => total + step[pick], 0));
    debug(
      `Reference positioning timing ${JSON.stringify({
        attemptId,
        deviceId: this.options.deviceId,
        bootstrap,
        ok: !reading.failure,
        ...(reading.failure
          ? { failure: `${reading.failure.code}: ${reading.failure.message}` }
          : {}),
        ...(reading.quality ? { quality: reading.quality } : {}),
        totalMs: Math.round(reading.totalMs),
        markerWaitMs: Math.round(reading.markerWaitMs),
        timing: Object.fromEntries(
          [...reading.timing].map(([event, entry]) => [
            event,
            { count: entry.count, ms: Math.round(entry.ms) },
          ]),
        ),
        ...(reading.entryProjections.length && {
          entryProjections: reading.entryProjections,
        }),
        servo: {
          errorSpace: bootstrap ? 'page' : 'overhead-image',
          steps: reading.steps.length,
          probeSteps: servo('probe-x').length + servo('probe-y').length,
          servoSteps: servo('servo').length,
          landingProbeSteps: servo('landing-probe').length,
          centerCorrectionSteps: servo('center-correction').length,
          moveMs: sum(reading.steps, 'moveMs'),
          observeMs: sum(reading.steps, 'observeMs'),
        },
        steps: reading.steps.map((step) => ({
          index: step.index,
          kind: step.kind,
          moveMs: step.moveMs,
          observeMs: step.observeMs,
          error: step.error,
          rangeError: step.rangeError,
          evidence: step.evidence,
          distanceMm: step.distanceMm,
          adaptiveStage: step.adaptiveStage,
        })),
      })}`,
    );
  }

  private fitMeasurements() {
    const s = this.state!;
    const input = this.input!;
    const measurements = this.measurements!;
    const tool = this.runtime.profileStore.getTool(input.toolProfileId);
    const screen = {
      ...input.motion!,
      id: s.id,
      name: 'Exploration draft',
      revision: 1,
      geometryRevision: 1,
      updatedAt: new Date().toISOString(),
      direction: 'right-down',
      physicalWidthMm: 0,
      physicalHeightMm: 0,
      pixelWidth: input.width,
      pixelHeight: input.height,
    };
    const toTouch = (p: (typeof measurements.points)[number]) => ({
      contact: p.positionMm,
      heightIntervalMm: p.probeStep?.heightIntervalMm,
      screen: project(s.mapping!.webToImage, p.point),
      weight: p.weight,
      // The local bridge only records stepped contacts; every height is measured.
      zSource: 'measured' as const,
      pressedZ: p.probeStep
        ? contactPoint(p.probeStep.after, tool.offsetMm).z
        : p.positionMm.z - 0.5,
    });
    const collection = measurements.upstreamResult ?? {
      probes: measurements.localPoints.map(toTouch),
      grid: measurements.points.map((p, index) => ({
        ...toTouch(p),
        target: {
          id: String(index),
          css: p.point,
          screen: project(s.mapping!.webToImage, p.point),
          role:
            p.purpose === 'check' || (!p.purpose && [3, 5, 7].includes(index))
              ? ('validation' as const)
              : ('fit' as const),
        },
      })),
      start: measurements.reference!,
      screen,
    };
    const robot = this.runtime.profileStore.getRobot(input.robotProfileId);
    const result = fitExploration(
      collection,
      tool,
      this.runtime.capabilities,
      {
        id: randomUUID(),
        robotProfileId: robot.id,
        toolProfileId: tool.id,
        screenProfileId: s.id,
        robotGeometryRevision: robot.geometryRevision,
        toolGeometryRevision: tool.geometryRevision,
        screenGeometryRevision: 1,
      },
      s.explorationMode === 'slide' || s.explorationMode === 'fast',
    );
    const candidate = result.candidate;
    const fit: Fit = {
      kind: candidate.kind,
      origin: candidate.origin,
      xAxis: candidate.xAxis,
      yAxis: candidate.yAxis,
      inward: candidate.inward,
      orientation: candidate.orientation,
      plane: candidate.plane,
      quality: candidate.quality,
      surface: candidate.surface,
      ...result.measuredSize,
      phoneFrame: {
        width: s.mapping!.layout.width,
        height: s.mapping!.layout.height,
      },
      geometryFrame: 'screen',
      fitResidualsMm: [],
    };
    s.explorationQuality = {
      gridRmsMm: result.gridRmsMm,
      holdoutMaxMm: result.evidence.validationMaxMm,
      coverage: result.coverage,
      shortSideMm: Math.min(fit.physicalWidthMm, fit.physicalHeightMm),
      warnings: [
        ...result.warnings,
        ...mappingQualityWarnings(s.mapping!.accuracy, s.mapping!.layout),
      ],
    };
    s.fitResidualsMm = fit.fitResidualsMm;
    this.automaticEvidence = result.evidence;
    this.fittedGeometry = fit;
    if (s.safePosition) {
      try {
        assertSafeObservation(
          fit,
          s.safePosition,
          tool.offsetMm,
          input.motion!.safeHeightMm,
        );
      } catch (error) {
        s.safePosition = undefined;
        s.error = errorText(error);
      }
    }
  }

  private startSafeReturn() {
    const s = this.require();
    s.stage = 'returning';
    this.observeTechnicalStage();
    this.capture = this.finishReturn(this.fittedGeometry!)
      .catch((error) => {
        this.interrupt(errorText(error));
        log('Safe position adoption failed:', error);
      })
      .finally(() => {
        this.changed();
        this.capture = undefined;
      });
  }

  private async finishReturn(fit: Fit) {
    const s = this.state!;
    await this.assertMechanicalFrame();
    if (s.stage !== 'returning') return;
    if (!s.safePosition)
      throw new RobotArmError(
        'SAFE_POSITION_REQUIRED',
        'Record a separate safe position before verification',
        409,
      );
    await this.adopt(fit, s.safePosition);
    if (s.stage !== 'returning') return;
    s.stage = 'safety';
    s.error = undefined;
    if (s.automaticWorkflow && s.calibration) {
      this.changed();
      await this.calibrationCommand(s.id, {
        type: 'verify-hover-boundary',
        commandId: randomUUID(),
        expectedRevision: s.calibration.revision,
      });
    }
  }

  private async adopt(
    fit: Fit,
    safePosition: CartesianPose,
    returnToSafe = true,
  ) {
    const s = this.state!;
    const i = this.input!;
    const store = this.runtime.profileStore;
    const {
      physicalWidthMm,
      physicalHeightMm,
      fitResidualsMm: _residuals,
      ...geometry
    } = fit;
    let pending!: CalibrationProfile;
    await this.runtime.configure(async () => {
      if (this.geometryKey !== this.currentGeometryKey())
        throw new RobotArmError('CALIBRATION_INVALID', 'Tool geometry changed');
      const robot = store.getRobot(i.robotProfileId);
      const tool = store.getTool(i.toolProfileId);
      const screen = await store.putScreen({
        id: randomUUID(),
        name: 'Web-calibrated screen',
        direction: 'right-down',
        ...i.motion!,
        physicalWidthMm,
        physicalHeightMm,
        pixelWidth: i.width,
        pixelHeight: i.height,
        phoneMapping: {
          ...fit.phoneFrame,
          imageToPhone: invertMapping(s.mapping!.webToImage),
          visionFingerprint: s.mapping!.vision.fingerprint,
        },
      });
      const now = new Date().toISOString();
      s.binding = {
        robotProfileId: robot.id,
        toolProfileId: tool.id,
        screenProfileId: screen.id,
      };
      pending = {
        ...s.binding,
        ...geometry,
        id: randomUUID(),
        geometryStatus: 'valid',
        acceptanceStatus: 'pending',
        robotGeometryRevision: robot.geometryRevision,
        toolGeometryRevision: tool.geometryRevision,
        screenGeometryRevision: screen.geometryRevision,
        screenRevision: screen.revision,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        observationPose: safePosition,
      };
      await store.saveCalibration(pending);
      this.persistedCalibrationId = pending.id;
      const binding = await store.putWorkstation({
        ...s.binding,
        revision: store.list().workstation?.revision ?? 0,
        cameraId: i.cameraId,
        calibrationProfileId: pending.id,
      });
      await store.confirmVision(
        { ...s.mapping!.vision, confirmedAt: now },
        binding.revision,
      );
    });
    await this.startVerificationSession(pending.id, returnToSafe);
  }

  private async startVerificationSession(
    profileId: string,
    returnToSafe: boolean,
  ) {
    const s = this.state!;
    const checkReturning = () => {
      if (s.stage !== 'returning')
        throw new RobotArmError(
          'ACTION_CANCELLED',
          'Calibration was interrupted before safety preparation',
          409,
        );
    };
    checkReturning();
    const previousOperationId = this.runtime.current()?.requestId;
    let travelTipZMm = this.batchTravelTipZMm;
    if (this.batchParking) {
      const store = this.runtime.profileStore;
      const knownHeight = knownScreenTravelHeight(store.list(), s.binding!);
      if (Number.isFinite(knownHeight))
        travelTipZMm = Math.max(travelTipZMm ?? knownHeight, knownHeight);
    }
    const starting = this.runtime.startCalibration(s.binding!, profileId, {
      reuseObservation: !returnToSafe,
      auto: this.automaticEvidence
        ? {
            evidence: this.automaticEvidence,
            deferParkingBatchId: this.batchParking,
            minimumTravelTipZMm: travelTipZMm,
            startPose: s.referencePosition!,
            fast:
              s.explorationMode !== 'standard' &&
              !s.explorationQuality?.warnings?.length,
          }
        : undefined,
    });
    const operation = this.runtime.current();
    // startCalibration acquires synchronously; claim that lease before its
    // readiness/persistence await so cancellation can stop startup as well.
    if (
      operation?.kind === 'calibration' &&
      operation.requestId !== previousOperationId
    )
      this.captureOperationId = operation.requestId;
    s.calibration = await starting;
    checkReturning();
    if (!returnToSafe) return;
    s.calibration = await this.runtime.calibrationCommand(s.calibration.id, {
      type: 'return-observation',
      accepted: true,
      commandId: randomUUID(),
      expectedRevision: s.calibration.revision,
    });
    checkReturning();
  }

  async calibrationCommand(id: string, command: CalibrationCommand) {
    const s = this.require(id);
    if (s.stage !== 'safety' || !s.calibration)
      throw new RobotArmError(
        'INVALID_STAGE',
        'Safety preparation is not active',
        409,
      );
    if (
      ![
        'enter-drag',
        'exit-drag',
        'verify-hover-boundary',
        'verify-contact-boundary',
        'confirm-hover-boundary',
      ].includes(command.type)
    )
      throw new RobotArmError(
        'INVALID_COMMAND',
        'This calibration command is unavailable',
      );
    await this.assertMechanicalFrame();
    if (
      command.type === 'verify-hover-boundary' ||
      command.type === 'verify-contact-boundary'
    )
      await this.configuration.assertCurrent();
    s.calibration = await this.runtime.calibrationCommand(
      s.calibration.id,
      command,
      undefined,
      this.changed,
    );
    this.changed();
    return this.status()!;
  }
  /**
   * Record a camera-clear Safe Position found by the shared-parking search the
   * multi-screen batch uses.
   *
   * The search runs inside the active calibration lease because a single
   * screen records its Safe Position before the candidate is accepted; the
   * operator has already confirmed the clear parking path. A failed search
   * leaves the arm where it stopped so the operator can still drag and record.
   */
  private async parkSafePositionAutomatically(
    s: SessionState,
    revision: number,
  ) {
    const calibration = s.calibration;
    if (!calibration)
      throw new RobotArmError(
        'INVALID_STAGE',
        'Collect calibration points before searching for the Safe Position',
        409,
      );
    const stopRevision = this.runtime.stopRevision;
    this.captureStopRevision ??= stopRevision;
    const guard = async () => {
      this.runtime.assertStopRevision(stopRevision);
      this.assertAttempt(revision);
    };
    s.calibration = await this.runtime.calibrationCommand(
      calibration.id,
      {
        type: 'auto-safe',
        commandId: randomUUID(),
        expectedRevision: calibration.revision,
      },
      guard,
      this.changed,
      this.visibilityVerifier(),
    );
    s.safePosition = s.calibration.candidate?.observationPose;
    s.stage = 'review';
    s.error = undefined;
    this.changed();
  }
  private async cancel() {
    const s = this.state!;
    if (s.autoRepair) s.autoRepair.active = false;
    s.stage = 'cancelled';
    s.target = undefined;
    this.changed();
    await this.stopPendingWork();
    if (!s.result) s.stage = 'cancelled';
  }
  private async stopPendingWork() {
    if (this.ownsOperation()) await this.runtime.stopCalibrationOperation();
    await this.capture;
    await this.verification;
  }
  async locateReference(
    id: string,
    source: () => CalibrationReferenceSource | undefined,
    observe: (
      mapping: WebCalibrationMapping,
      centered: boolean,
      signal: AbortSignal,
      /** Only the overhead tip is needed; the eye-level view is skipped. */
      tipOnly?: boolean,
      clearanceCheck?: ReferenceClearanceCheck,
      landingCheck?: ReferenceLandingCheck,
    ) => Promise<ReferenceInspection>,
    signal: AbortSignal,
    batch = false,
    options: ReferencePositioningOptions = {},
  ) {
    const { onPhase } = options;
    const s = this.require(id);
    if (
      s.stage !== 'ready' ||
      this.activeAction ||
      this.capture ||
      this.verification ||
      this.ownsOperation() ||
      (this.batchAttempt === id) !== batch
    )
      throw new RobotArmError(
        'BUSY',
        'Finish the current calibration operation first',
        409,
      );

    const postponeBoundaryBatchId = batch
      ? this.boundaryPostponedBatchId
      : undefined;
    const bootstrap = options.bootstrap === true || !!postponeBoundaryBatchId;
    const onMotionPreview = postponeBoundaryBatchId
      ? this.batchMotionPreview
      : undefined;
    const input = { ...this.input!, postponeBoundaryBatchId };
    const store = this.runtime.profileStore;
    const tool = store.getTool(input.toolProfileId);
    if (
      bootstrap &&
      (!options.sideCameraId || options.sideCameraId === input.cameraId)
    )
      throw new RobotArmError(
        'INVALID_MAPPING',
        'Select two distinct cameras for reference positioning.',
        409,
      );
    const teaching = bootstrap ? undefined : store.installationTeaching(input);
    const saved = source();
    if (
      !saved ||
      (bootstrap
        ? !('outline' in saved)
        : !teaching?.corridorConfirmed || s.teachingId !== teaching.id)
    )
      throw new RobotArmError(
        'CALIBRATION_INVALID',
        bootstrap
          ? 'First-screen calibration needs the mapped screen outline.'
          : batch
            ? 'Automatic reference positioning requires a valid screen target and saved installation safety settings.'
            : 'Automatic reference positioning requires current screen calibration and saved installation teaching.',
        409,
      );

    const center =
      'centerContact' in saved
        ? contactPoint(saved.centerContact, tool.offsetMm)
        : undefined;
    const floor = teaching
      ? contactPoint(teaching.referencePose, tool.offsetMm).z
      : Number.NEGATIVE_INFINITY;
    const travelHeight = teaching
      ? Math.max(floor, knownScreenTravelHeight(store.list(), input))
      : Number.NEGATIVE_INFINITY;
    let target: CartesianPose | undefined;
    if (center && 'centerContact' in saved) {
      const clearance = Math.max(
        30,
        input.motion!.safeHeightMm,
        travelHeight - center.z + REFERENCE_POSITION_TOLERANCE_MM,
      );
      target = flangePose(
        { ...center, z: center.z + clearance },
        saved.centerContact.orientation,
        tool.offsetMm,
      );
      if (
        clearance > 50 - REFERENCE_POSITION_TOLERANCE_MM ||
        !insideTaughtTravelSpace(
          contactPoint(target, tool.offsetMm),
          teaching!,
          travelHeight,
        )
      )
        throw new RobotArmError(
          'CALIBRATION_INVALID',
          'The taught travel corridor does not allow a reference 20–50 mm above this screen.',
          409,
        );
    }

    const near = (pose: CartesianPose, expected: CartesianPose) =>
      distance(pose.positionMm, expected.positionMm) <=
        REFERENCE_POSITION_TOLERANCE_MM &&
      quaternionDistance(pose.orientation, expected.orientation) <=
        REFERENCE_ORIENTATION_TOLERANCE_RAD;
    const revision = this.attemptRevision;
    const stopRevision = this.runtime.stopRevision;
    const check = () => {
      signal.throwIfAborted();
      this.assertAttempt(revision);
      this.runtime.assertStopRevision(stopRevision);
      if (
        source()?.key !== saved.key ||
        (!bootstrap && store.installationTeaching(input)?.id !== teaching?.id)
      )
        throw new RobotArmError(
          'CALIBRATION_INVALID',
          'The saved screen calibration or installation teaching changed.',
          409,
        );
    };
    const cancel = () => {
      if (this.ownsOperation())
        void this.runtime
          .stopCalibrationOperation()
          .catch((error) =>
            log('Failed to stop reference positioning:', error),
          );
    };
    this.beginAction();
    let markerRequest: string | undefined;
    let aligned = this.aligned;
    /*
     * One search is a fixed cost paid mostly in model round trips. Keep the
     * split per search so a speed change can be read off one normal run.
     */
    const referenceStarted = performance.now();
    const referenceTiming = new Map<string, { count: number; ms: number }>();
    const referenceSteps: VisualReferenceStep[] = [];
    const entryProjections: VisualEntryProjection[] = [];
    const witnessPosesByEnvelope = new Map<
      string | undefined,
      ReferenceWitnessPose[]
    >();
    let markerWaitMs = 0;
    let referenceFailure: { code: string; message: string } | undefined;
    let referenceQuality: ReferenceQuality | undefined;
    let bootstrapLiftedMm = 0;
    const addTiming = (
      timings: typeof referenceTiming,
      event: string,
      ms: number,
    ) => {
      const entry = timings.get(event) ?? { count: 0, ms: 0 };
      entry.count += 1;
      entry.ms += ms;
      timings.set(event, entry);
    };
    const timeReference = (event: string, ms: number) =>
      addTiming(referenceTiming, event, ms);
    try {
      const mapping = await this.configuration.assertCurrent();
      check();
      const phone = this.phone.assertConnected();
      s.stage = 'locating-reference';
      this.changed();
      const request = this.requestMarkerDisplay();
      markerRequest = request;
      const task = this.runtime.collectAutomaticPoints(input, async (host) => {
        this.captureOperationId = this.runtime.current()?.requestId;
        const observationSignal = AbortSignal.any([signal, host.signal]);
        let checkCameras: (() => void) | undefined;
        let envelopeTiming: typeof referenceTiming | undefined;
        const measureEnvelope = async <T>(
          event: string,
          run: () => Promise<T>,
        ): Promise<T> => {
          const timings = envelopeTiming;
          if (!timings) return run();
          const started = performance.now();
          try {
            return await run();
          } finally {
            addTiming(timings, event, performance.now() - started);
          }
        };
        const guard = () => {
          check();
          host.check();
          const current = this.phone.assertConnected();
          if (
            current.pageId !== phone.pageId ||
            current.browserInstanceId !== phone.browserInstanceId ||
            !sameLayout(mapping.layout, current.layout)
          )
            throw new RobotArmError(
              'MAPPING_REQUIRED',
              'The phone page changed during reference positioning.',
              409,
            );
        };
        const assertMarkers = () => {
          guard();
          if (!this.markerObservation(request))
            throw new RobotArmError(
              'VISION_UNAVAILABLE',
              'Keep the selected phone markers visible during reference positioning.',
              409,
            );
        };
        let witnessEnvelopeId = bootstrap
          ? undefined
          : store.installationEnvelope(input)?.id;
        let samplingCameraEnvelope = false;
        const collectCameraWitness = async (
          inspection: ReferenceInspection,
          pose: CartesianPose | undefined,
        ) => {
          const sideCameraId = options.sideCameraId;
          const frames = inspection.cameraFrames;
          const witnessPoses =
            witnessPosesByEnvelope.get(witnessEnvelopeId) ?? [];
          if (
            !options.onReferenceCameraWitness ||
            samplingCameraEnvelope ||
            !sideCameraId ||
            !frames ||
            !pose ||
            (!postponeBoundaryBatchId &&
              witnessPoses.length >= REFERENCE_WITNESS_LIMIT) ||
            witnessPoses.some((sample) => near(pose, sample.pose))
          )
            return;

          const probe = inspection.independentProbeFrame
            ? inspection.currentProbeTips
            : undefined;
          const pairedTips = probe ?? inspection.landingTipObservation;
          const overhead = pairedTips?.overhead;
          const side = pairedTips?.side;
          if (
            !overhead ||
            !side ||
            ![overhead.x, overhead.y, side.x, side.y].every(
              (value) => Number.isFinite(value) && value >= 0 && value <= 1000,
            )
          )
            return;

          // This is optional evidence from an existing paired observation.
          // A readback after capture confirms that the observed pose held still.
          const actual = await host.read().catch(() => undefined);
          if (!actual || !near(actual, pose)) return;
          try {
            inspection.check();
          } catch {
            return;
          }
          const capturedAt = inspection.timing?.capturedAt;
          const witness: ReferenceWitnessPose = {
            pose: actual,
            ...(witnessEnvelopeId && { envelopeId: witnessEnvelopeId }),
            sideCameraId,
            frames,
            capture:
              capturedAt === undefined
                ? undefined
                : {
                    attemptId: s.id,
                    at: capturedAt,
                    category: probe
                      ? 'reference-clearance'
                      : 'reference-landing',
                  },
            sample: {
              tip: contactPoint(actual, tool.offsetMm),
              overhead,
              side,
            },
          };
          const candidates = [...witnessPoses, witness];
          witnessPosesByEnvelope.set(
            witnessEnvelopeId,
            postponeBoundaryBatchId
              ? distributedReferenceWitnesses(candidates)
              : candidates,
          );
        };
        const inspect = async (
          centered: boolean,
          tipOnly = false,
          clearanceCheck?: ReferenceClearanceCheck,
          landingCheck?: ReferenceLandingCheck,
        ) => {
          assertMarkers();
          const recoverVision = options.onVisionFailure;
          const observationPose = recoverVision
            ? await host.read()
            : !tipOnly &&
                !samplingCameraEnvelope &&
                options.onReferenceCameraWitness &&
                options.sideCameraId
              ? await host.read().catch(() => undefined)
              : undefined;
          assertMarkers();
          const started = performance.now();
          const observeCurrent = () =>
            measureEnvelope('observe', async () => {
              const view = await observe(
                mapping,
                centered,
                observationSignal,
                tipOnly,
                clearanceCheck,
                landingCheck,
              );
              if (envelopeTiming && view.timing) {
                addTiming(envelopeTiming, 'capture', view.timing.captureMs);
                addTiming(envelopeTiming, 'verify', view.timing.verifyMs);
              }
              return view;
            });
          let retriedExpiredFrame = false;
          let inspection: ReferenceInspection;
          for (;;) {
            try {
              inspection = await observeCurrent();
              break;
            } catch (error) {
              observationSignal.throwIfAborted();
              if (!isRobotArmError(error)) throw error;
              const reason = error.details?.modelFailure;
              if (
                recoverVision &&
                (reason === 'timeout' || reason === 'network')
              ) {
                assertMarkers();
                if (!(await recoverVision(reason, observationSignal)))
                  throw error;
                observationSignal.throwIfAborted();
              } else {
                if (
                  error.details?.referenceObservationExpired !== true ||
                  retriedExpiredFrame
                )
                  throw error;
                retriedExpiredFrame = true;
              }
              assertMarkers();
              const currentMapping = await this.configuration.assertCurrent();
              if (!sameVisionMapping(currentMapping.vision, mapping.vision))
                throw new RobotArmError(
                  'VISION_BINDING_CHANGED',
                  'Camera correction changed. Check camera mapping.',
                  409,
                );
              if (observationPose && !near(await host.read(), observationPose))
                throw new RobotArmError(
                  'NOT_READY',
                  'The robot moved after the reference positioning check.',
                  409,
                );
              assertMarkers();
              debug(`Recapturing the reference at rest for ${s.id}`);
            }
          }
          timeReference('observe', performance.now() - started);
          if (inspection.timing) {
            timeReference('capture', inspection.timing.captureMs);
            timeReference('verify', inspection.timing.verifyMs);
          }
          if (!inspection.landing?.localTracking)
            await collectCameraWitness(inspection, observationPose);
          checkCameras = inspection.check;
          assertMarkers();
          if (!inspection.landing?.localTracking)
            options.onVisionReadSucceeded?.();
          return inspection;
        };
        const start = await this.runtime.assertCalibrationMotionReady(
          input.toolProfileId,
        );
        guard();
        const workspace = store.getRobot(input.robotProfileId).workspace;
        const alreadyCentered = Boolean(target && near(start, target));
        const minimumReferenceZ = bootstrap
          ? Number.NEGATIVE_INFINITY
          : 'outline' in saved
            ? travelHeight - REFERENCE_POSITION_TOLERANCE_MM
            : floor - REFERENCE_POSITION_TOLERANCE_MM;
        if (
          (workspace && !within(start.positionMm, workspace)) ||
          (!bootstrap &&
            (!insideTaughtTravelSpace(
              contactPoint(start, tool.offsetMm),
              teaching!,
              minimumReferenceZ,
            ) ||
              (!alreadyCentered &&
                !saved.startPositions.some((pose) => near(start, pose)))))
        )
          throw new RobotArmError(
            'NOT_READY',
            bootstrap
              ? 'Start the first-screen calibration inside the robot workspace.'
              : batch
                ? 'Start at the installation safe start or a verified batch position.'
                : 'Start at the selected screen’s saved Safe Position.',
            409,
          );
        const deadline = Date.now() + 8_000;
        const markerWaitStarted = performance.now();
        while (!this.markerObservation(request) && Date.now() < deadline) {
          guard();
          await delay(80, undefined, { signal: observationSignal });
        }
        markerWaitMs = performance.now() - markerWaitStarted;
        /*
         * The visual servo still uses short steps, but 5% moves can outlive a
         * short screen motion-confirmation timeout. 10% keeps every step well
         * inside the controller window while remaining gentle near the glass.
         */
        const motion = {
          actionSpeed: { kind: 'ratio' as const, value: 0.1 },
          actionAcceleration: { kind: 'ratio' as const, value: 0.1 },
        };
        const move: AutomaticCaptureHost['move'] = (pose, options) =>
          host.move(pose, {
            ...options,
            /*
             * The stalled-approach protection keys off referenceTravel: the
             * adapter detects a submitted move that never starts and the
             * runtime retries it once after a controlled stop. Keep the same
             * evidence on the visual-search steps, not just the taught route.
             */
            referenceTravel: options?.referenceTravel ?? {
              attemptId: s.id,
              direction: 'approach',
              leg: 'direct',
            },
            beforeSubmit: () => {
              assertMarkers();
              checkCameras?.();
              options?.beforeSubmit?.();
            },
            maximumPositionErrorMm: REFERENCE_POSITION_TOLERANCE_MM,
          });
        let searchStart = start;
        let measuredApproach: ReturnType<typeof probeReferenceApproach>;
        let screenEntry: ScreenEntryAdvice | undefined;
        if (bootstrap) {
          const currentReading = <T extends Pick<ReferenceInspection, 'check'>>(
            view: T,
          ) => {
            try {
              view.check();
              return view;
            } catch (error) {
              if (
                !isRobotArmError(error) ||
                error.details?.referenceObservationExpired !== true
              )
                throw error;
            }
          };
          const correction = this.options.vision.getCorrection?.();
          let operatorPose = options.operatorClearancePose;
          const targetGlassGap = async (
            pose: CartesianPose,
            view: ReferenceInspection,
          ) => {
            const tips = view.currentProbeTips;
            if (
              !tips ||
              tips.compared ||
              !view.stereoScreenCorners ||
              !correction ||
              !options.sideCameraId ||
              !currentReading(view)
            )
              return;
            // Samples store the physical contact point in the robot base.
            // Fixed-camera projections use these points across wrist yaws.
            const probes = store.installationCameraProbes({
              ...input,
              sideCameraId: options.sideCameraId,
              ...tips.cameraFrames,
            });
            const model = fitStereoCameraModel(
              probes.flatMap((p) => p.samples),
            );
            if (!model) return;
            const measured = contactPoint(pose, tool.offsetMm);
            const observed = triangulateStereoPoint(model, tips);
            if (!observed || distance(observed.point, measured) > 2.5) return;
            const corners = await view.stereoScreenCorners(
              model,
              mapping.layout,
              correction,
            );
            if (corners?.length === 4 && currentReading(view)) {
              const gap =
                Math.min(measured.z, observed.point.z) -
                Math.max(...corners.map((p) => p.z));
              if (Number.isFinite(gap)) return gap;
            }
          };
          const observeClearance = async (
            pose: CartesianPose,
            preparing = false,
            liftedMm?: number,
            previousClearance?: ReferenceClearanceCheck['previousClearance'],
            overheadReentry?: true,
            probeTip?: ReferenceClearanceCheck['probeTip'],
          ) => {
            const tipZMm = contactPoint(pose, tool.offsetMm).z;
            const confirmedHere =
              preparing && operatorPose && near(pose, operatorPose);
            operatorPose = undefined;
            const full = await inspect(false, false, {
              detail: false,
              tipZMm,
              overheadReentry,
              probeTip,
            });
            if (
              (full.travelClearance === 'clear' &&
                full.sideTip &&
                (full.overheadTip || overheadReentry)) ||
              (!preparing && full.travelClearance === 'too-low')
            )
              return full;
            if (preparing) onPhase?.('rechecking-height');
            const targetGlassGapMm =
              !previousClearance && !full.suggestsLowClearance
                ? await targetGlassGap(pose, full)
                : undefined;
            if (!near(await read(), pose))
              throw new RobotArmError(
                'NOT_READY',
                'The robot moved after the reference positioning check.',
                409,
              );
            const detail = await inspect(false, false, {
              detail: true,
              sideTip: full.sideTip,
              tipZMm,
              liftedMm,
              previousClearance,
              targetGlassGapMm,
              ...(confirmedHere &&
                !full.suggestsLowClearance &&
                full.travelClearance !== 'too-low' && {
                  operatorConfirmedHeight: true as const,
                }),
              overheadReentry,
              probeTip: probeTip && { hint: full.overheadTip ?? probeTip.hint },
            });
            // Only two low readings justify the larger recovery lift budget.
            // Opposing readings do not confirm clearance either.
            const disagreeOnLow =
              (full.travelClearance === 'too-low') !==
              (detail.travelClearance === 'too-low');
            const currentFull = currentReading(full);
            // A comparison includes the tip at an older XY. Prefer tip
            // coordinates read from the unambiguous, current-only images.
            const [primaryTip, fallbackTip] =
              detail.usedPreviousClearance && currentFull
                ? [currentFull, detail]
                : [detail, currentFull];
            return {
              ...detail,
              travelClearance:
                preparing && disagreeOnLow
                  ? ('unknown' as const)
                  : detail.travelClearance,
              overheadTip: primaryTip.overheadTip ?? fallbackTip?.overheadTip,
              refineOverheadTip: primaryTip.overheadTip
                ? primaryTip.refineOverheadTip
                : fallbackTip?.refineOverheadTip,
              sideTip: primaryTip.sideTip ?? fallbackTip?.sideTip,
              currentProbeTips:
                primaryTip.currentProbeTips ?? fallbackTip?.currentProbeTips,
              independentProbeFrame:
                primaryTip === detail && !disagreeOnLow
                  ? detail.independentProbeFrame
                  : undefined,
            };
          };

          const travelOptions = {
            speed: motion.actionSpeed,
            acceleration: motion.actionAcceleration,
          };
          const preflight: typeof host.preflight = (poses, options) =>
            measureEnvelope('preflight', () => host.preflight(poses, options));
          const read = () => measureEnvelope('readback', () => host.read());
          const moveForEnvelope: typeof move = (pose, options) =>
            measureEnvelope('move', () => move(pose, options));
          const assertSearchPose = async () => {
            if (!near(await read(), searchStart))
              throw new RobotArmError(
                'NOT_READY',
                'The robot moved after the reference positioning check.',
                409,
              );
          };
          const liftReferenceTip = async (mm: number) => {
            const before = searchStart;
            const target = {
              ...before,
              positionMm: {
                ...before.positionMm,
                z: before.positionMm.z + mm,
              },
            };
            if (workspace && !within(target.positionMm, workspace))
              throw new RobotArmError(
                'NOT_READY',
                'The visible start leaves no room to lift clear of the screens.',
                409,
              );
            await assertSearchPose();
            let actual: CartesianPose | undefined;
            try {
              reportBatchMotionSegment(
                onMotionPreview,
                'lift',
                'preflight',
                before,
                target,
                tool.offsetMm,
              );
              await preflight([target], travelOptions);
              onPhase?.('lifting');
              reportBatchMotionSegment(
                onMotionPreview,
                'lift',
                'moving',
                before,
                target,
                tool.offsetMm,
              );
              actual = await moveForEnvelope(target, {
                ...travelOptions,
                referenceTravel: {
                  attemptId: s.id,
                  direction: 'approach',
                  leg: 'lift',
                },
              });
            } finally {
              reportBatchMotionPreview(onMotionPreview);
            }
            if (!actual)
              throw new RobotArmError(
                'NOT_READY',
                'The robot did not settle after lifting from the visible start.',
                409,
              );
            searchStart = actual;
            bootstrapLiftedMm += mm;
            const beforeTip = contactPoint(before, tool.offsetMm);
            const afterTip = contactPoint(actual, tool.offsetMm);
            if (
              afterTip.z > beforeTip.z &&
              Math.hypot(afterTip.x - beforeTip.x, afterTip.y - beforeTip.y) <=
                REFERENCE_POSITION_TOLERANCE_MM &&
              quaternionDistance(actual.orientation, before.orientation) <=
                REFERENCE_ORIENTATION_TOLERANCE_RAD
            )
              return afterTip.z - beforeTip.z;
          };
          const prepareClearance = async (
            firstReading?: ReferenceInspection,
            targetZ?: number,
            forProbe = false,
          ) => {
            let measuredLiftMm: number | undefined;
            let priorReading = firstReading;
            for (;;) {
              onPhase?.('checking-height');
              const view =
                priorReading ??
                (await observeClearance(
                  searchStart,
                  true,
                  measuredLiftMm,
                  undefined,
                  undefined,
                  forProbe ? {} : undefined,
                ));
              priorReading = undefined;
              const travelClearance = view.travelClearance ?? 'unknown';
              debug(
                `Reference travel clearance ${JSON.stringify({
                  attemptId: s.id,
                  capturedAt: view.timing?.capturedAt,
                  tipZMm: contactPoint(searchStart, tool.offsetMm).z,
                  liftedMm: bootstrapLiftedMm,
                  travelClearance,
                })}`,
              );
              const uncertain = travelClearance === 'unknown';
              if (travelClearance === 'clear') return view;
              const remainingToTarget =
                targetZ === undefined
                  ? Number.POSITIVE_INFINITY
                  : targetZ - contactPoint(searchStart, tool.offsetMm).z;
              // Read the saved plane before lifting past it. The ordinary
              // probe can continue its clearance search if this is unknown.
              if (remainingToTarget <= REFERENCE_POSITION_TOLERANCE_MM)
                return view;

              const liftLimit = uncertain
                ? UNCERTAIN_LIFT_MAX_MM
                : BOOTSTRAP_MAX_LIFT_MM;
              if (
                !view.overheadTip ||
                !view.sideTip ||
                bootstrapLiftedMm >= liftLimit
              )
                throw new RobotArmError(
                  'VISION_UNAVAILABLE',
                  uncertain
                    ? 'The cameras could not confirm travel clearance. Move the stylus above the screen and retry.'
                    : 'The eye-level model could not confirm the tip above the screens. Move the tip above the screens and retry.',
                  409,
                  { travelClearance, liftedMm: bootstrapLiftedMm },
                );
              const edgeMargin = Math.min(
                ...[view.overheadTip, view.sideTip].flatMap(({ x, y }) => [
                  x,
                  y,
                  1000 - x,
                  1000 - y,
                ]),
              );
              const liftMm =
                edgeMargin < SAVED_PROBE_PROJECTION_TOLERANCE
                  ? BOOTSTRAP_LIFT_STEP_MM / 2
                  : BOOTSTRAP_LIFT_STEP_MM;
              measuredLiftMm = await liftReferenceTip(
                Math.min(
                  liftMm,
                  liftLimit - bootstrapLiftedMm,
                  remainingToTarget,
                ),
              );
            }
          };

          const savedProbe = store.installationEnvelope(input);
          const approach = probeReferenceApproach(
            savedProbe,
            correction,
            options.sideCameraId,
          );
          let envelopeReuseCheck = approach
            ? 'current-pose-or-clearance'
            : savedProbe
              ? 'no-usable-probe-projection'
              : 'no-current-envelope';
          if (
            savedProbe &&
            (!savedProbe.screenIds?.length ||
              !savedProbe.screenIds.every(
                (id) => savedProbe.screenMappingFingerprints?.[id],
              ))
          )
            envelopeReuseCheck = 'incomplete-screen-mappings';
          const independentlyCleared = (
            pose: CartesianPose,
            view: ReferenceInspection,
          ) => {
            const capturedAt = view.timing?.capturedAt;
            if (
              view.travelClearance === 'clear' &&
              !view.usedPreviousClearance &&
              view.overheadTip &&
              view.sideTip &&
              capturedAt !== undefined
            )
              return {
                tipZMm: contactPoint(pose, tool.offsetMm).z,
                orientation: pose.orientation,
                capturedAt,
              };
          };
          const clearanceComparison = (
            pose: CartesianPose,
            anchor: ReturnType<typeof independentlyCleared>,
            maximumRiseMm: number,
          ) => {
            if (!anchor) return;
            const deltaZMm =
              contactPoint(pose, tool.offsetMm).z - anchor.tipZMm;
            if (
              deltaZMm >= -REFERENCE_POSITION_TOLERANCE_MM &&
              deltaZMm <= maximumRiseMm &&
              quaternionDistance(pose.orientation, anchor.orientation) <=
                REFERENCE_ORIENTATION_TOLERANCE_RAD
            )
              return { capturedAt: anchor.capturedAt, deltaZMm };
          };
          let alignmentReading:
            | {
                pose: CartesianPose;
                view: ReferenceInspection;
                clearanceAnchor: ReturnType<typeof independentlyCleared>;
              }
            | undefined;
          const envelopeStarted = performance.now();
          const probeRunId = randomUUID();
          const readRequests = options.readModelRequestCount;
          const initialModelRequests = readRequests?.() ?? 0;
          let finalModelRequests: number | undefined;
          const readBoundaryModelRequests = () =>
            finalModelRequests ??
            (readRequests && readRequests() - initialModelRequests);
          let markerAudit: MarkerProbeAudit | undefined;
          const timings = new Map<string, { count: number; ms: number }>();
          envelopeTiming = timings;
          let phase: 'storedEnvelope' | 'clearance' | 'probe' | undefined;
          let phaseStarted = envelopeStarted;
          const setPhase = (next?: typeof phase) => {
            const now = performance.now();
            if (phase) addTiming(timings, phase, now - phaseStarted);
            phase = next;
            phaseStarted = now;
          };
          let path:
            | 'stored-envelope'
            | 'fixed-camera'
            | 'full-probe'
            | 'postponed' = postponeBoundaryBatchId
            ? 'postponed'
            : 'full-probe';
          let failure: string | undefined;
          let probeReason: unknown;
          let vendorCode: unknown;
          let attempts: number | undefined;
          let rejectedPreflights: unknown;
          let supplementalSamples: unknown;
          let viewRecoverySamples: unknown;
          let projectionSupplementalSamples: unknown;
          let viewLimited: unknown;
          let inwardSearch: unknown;
          let overheadRereads: unknown;
          let stereoScreenCount: number | undefined;
          let probeProjection: CalibrationProbeProjectionDiagnostic | undefined;
          let probeProgress: CalibrationProbeProgress | undefined;
          let screenProjectionSpreadMm: unknown;
          let fixedCameraReuse: string | undefined;
          let fixedCameraReuseReason: string | undefined;
          let clearanceReused = false;
          let clearanceReferenceRetained = false;
          let measuredEnvelope: InstallationEnvelope | undefined;
          const measureBoundary = async () => {
            if (
              savedProbe?.screenIds?.length &&
              savedProbe.screenIds.every(
                (id) => savedProbe.screenMappingFingerprints?.[id],
              ) &&
              approach
            ) {
              path = 'stored-envelope';
              setPhase('storedEnvelope');
              const origin = contactPoint(searchStart, tool.offsetMm);
              const dz = approach.planeZmm - origin.z;
              const frameMargin = ({ x, y }: WebPoint) =>
                Math.min(x, y, 1000 - x, 1000 - y);
              const accepts = (point: typeof origin, margin = 0) => {
                const result = approach.project(point);
                return (
                  boundaryExcessMm(point, approach.boundaries) <= 0 &&
                  !!result &&
                  [result.overhead, result.side].every(
                    (image) => frameMargin(image) >= margin,
                  )
                );
              };
              const cleared = (
                view: ReferenceInspection,
              ): view is ReferenceInspection &
                Required<
                  Pick<ReferenceInspection, 'overheadTip' | 'sideTip'>
                > =>
                view.travelClearance === 'clear' &&
                !!view.overheadTip &&
                !!view.sideTip;
              let target = origin;
              if (
                !accepts(origin, SAVED_PROBE_PROJECTION_TOLERANCE) &&
                dz > REFERENCE_POSITION_TOLERANCE_MM
              ) {
                // Find a short move toward the projected screen that will also
                // leave room for reprojection error when lifting into the view.
                const dx = approach.center.x - origin.x;
                const dy = approach.center.y - origin.y;
                const distance = Math.hypot(dx, dy);
                if (distance >= 1) {
                  for (
                    let mm = SAVED_PROBE_ALIGNMENT_STEP_MM;
                    mm <= SAVED_PROBE_ALIGNMENT_MAX_MM;
                    mm += SAVED_PROBE_ALIGNMENT_STEP_MM
                  ) {
                    const factor = Math.min(1, mm / distance);
                    const candidate = {
                      ...origin,
                      x: origin.x + dx * factor,
                      y: origin.y + dy * factor,
                    };
                    if (accepts(candidate, SAVED_PROBE_PROJECTION_TOLERANCE)) {
                      target = candidate;
                      break;
                    }
                  }
                }
              }
              if (
                dz >= -SAVED_PROBE_HEIGHT_TOLERANCE_MM &&
                dz <= BOOTSTRAP_MAX_LIFT_MM &&
                boundaryExcessMm(origin, approach.boundaries) <= 0 &&
                accepts(
                  target,
                  target === origin && dz >= -REFERENCE_POSITION_TOLERANCE_MM
                    ? 0
                    : SAVED_PROBE_PROJECTION_TOLERANCE,
                )
              ) {
                const reentering =
                  target !== origin &&
                  Math.abs(dz) <= SAVED_PROBE_HEIGHT_TOLERANCE_MM;
                const nearOverheadEdge = (
                  projected: NonNullable<ReturnType<typeof approach.project>>,
                ) =>
                  frameMargin(projected.overhead) <
                    SAVED_PROBE_PROJECTION_TOLERANCE &&
                  frameMargin(projected.side) >= 0;
                let alignmentClearance: ReturnType<typeof independentlyCleared>;
                const freshCurrentTips = (view: ReferenceInspection) => {
                  const tips = view.currentProbeTips;
                  if (
                    tips &&
                    !tips.compared &&
                    semanticJson(tips.cameraFrames) ===
                      semanticJson(view.cameraFrames)
                  )
                    return currentReading(tips);
                };
                const rememberAlignment = (
                  view: ReferenceInspection,
                  overheadReentry?: true,
                ) => {
                  const currentTips = freshCurrentTips(view);
                  alignmentReading =
                    !overheadReentry &&
                    (view.independentProbeFrame || currentTips) &&
                    cleared(view)
                      ? {
                          pose: searchStart,
                          clearanceAnchor: view.usedPreviousClearance
                            ? alignmentClearance
                            : undefined,
                          view: {
                            ...view,
                            check: () => {
                              view.check();
                              if (currentTips) currentTips.check();
                            },
                          },
                        }
                      : undefined;
                };
                const alignmentView = async (liftedMm?: number) => {
                  const tip = contactPoint(searchStart, tool.offsetMm);
                  const predicted = approach.project(tip);
                  const anchor = alignmentClearance;
                  const comparison = clearanceComparison(
                    searchStart,
                    anchor,
                    BOOTSTRAP_MAX_LIFT_MM,
                  );
                  const overheadReentry =
                    (reentering && predicted && nearOverheadEdge(predicted)) ||
                    undefined;
                  const observed = await observeClearance(
                    searchStart,
                    true,
                    liftedMm,
                    comparison,
                    overheadReentry,
                    {},
                  );
                  alignmentClearance =
                    independentlyCleared(searchStart, observed) ?? anchor;
                  rememberAlignment(observed, overheadReentry);
                  return observed;
                };
                const alignmentClear = (view: ReferenceInspection) => {
                  if (!reentering) return cleared(view);
                  if (view.travelClearance !== 'clear' || !view.sideTip)
                    return false;
                  const tip = contactPoint(searchStart, tool.offsetMm);
                  const predicted = approach.project(tip);
                  return (
                    !!predicted &&
                    boundaryExcessMm(tip, approach.boundaries) <= 0 &&
                    pointDistance(view.sideTip, predicted.side) <=
                      SAVED_PROBE_PROJECTION_TOLERANCE &&
                    (view.overheadTip
                      ? pointDistance(view.overheadTip, predicted.overhead) <=
                        SAVED_PROBE_PROJECTION_TOLERANCE
                      : nearOverheadEdge(predicted))
                  );
                };
                const stepAllowed = async (pose: CartesianPose) => {
                  if (workspace && !within(pose.positionMm, workspace))
                    return false;
                  try {
                    await preflight([pose], travelOptions);
                    return true;
                  } catch (error) {
                    if (
                      !isRobotArmError(error) ||
                      ![
                        'UNREACHABLE_TARGET',
                        'OUT_OF_RANGE',
                        'CAMERA_BOUNDARY_EXCEEDED',
                      ].includes(error.code)
                    )
                      throw error;
                    return false;
                  }
                };
                onPhase?.('checking-height');
                let view = await alignmentView();
                if (
                  accepts(origin) &&
                  dz > REFERENCE_POSITION_TOLERANCE_MM &&
                  view.overheadTip &&
                  view.sideTip &&
                  !cleared(view)
                ) {
                  view = await prepareClearance(view, approach.planeZmm);
                  rememberAlignment(view, reentering || undefined);
                }
                alignmentClearance =
                  independentlyCleared(searchStart, view) ?? alignmentClearance;
                const dx = target.x - origin.x;
                const dy = target.y - origin.y;
                const steps = Math.ceil(
                  (Math.hypot(dx, dy) - 1e-6) / SAVED_PROBE_ALIGNMENT_STEP_MM,
                );
                const alignmentStart = searchStart;
                for (
                  let step = 1;
                  step <= steps && alignmentClear(view);
                  step++
                ) {
                  const fraction = step / steps;
                  const pose = {
                    ...alignmentStart,
                    positionMm: {
                      ...alignmentStart.positionMm,
                      x: alignmentStart.positionMm.x + dx * fraction,
                      y: alignmentStart.positionMm.y + dy * fraction,
                    },
                  };
                  await assertSearchPose();
                  if (!(await stepAllowed(pose))) break;
                  onPhase?.('moving');
                  const actual = await moveForEnvelope(pose, travelOptions);
                  if (!actual || !near(actual, pose))
                    throw new RobotArmError(
                      'NOT_READY',
                      'The robot did not settle during reference alignment.',
                      409,
                    );
                  searchStart = actual;
                  onPhase?.('checking-height');
                  view = await alignmentView();
                }
                for (let step = 0; step <= 6 && cleared(view); step++) {
                  const tip = contactPoint(searchStart, tool.offsetMm);
                  const remaining = approach.planeZmm - tip.z;
                  if (!accepts(tip)) break;
                  // At a slightly higher start the two live reprojections
                  // can confirm the stored fit without lowering the tool.
                  if (
                    remaining >= -SAVED_PROBE_HEIGHT_TOLERANCE_MM &&
                    remaining <= REFERENCE_POSITION_TOLERANCE_MM
                  ) {
                    await assertSearchPose();
                    // Clearance can come from the height comparison. The
                    // reprojection must use the current-only pair at this pose.
                    const capture = view.cameraFrames;
                    const compatibleCapture =
                      capture &&
                      options.sideCameraId &&
                      store
                        .installationCameraProbes({
                          ...input,
                          ...capture,
                          sideCameraId: options.sideCameraId,
                        })
                        .some(({ planeZmm }) =>
                          probePlaneMatchesHeight(planeZmm, approach.planeZmm),
                        );
                    let currentTips = freshCurrentTips(view);
                    if (
                      compatibleCapture &&
                      view.usedPreviousClearance &&
                      !currentTips &&
                      !view.independentProbeFrame
                    ) {
                      // A height comparison can establish clearance without
                      // yielding current-only tip coordinates. Take one still
                      // pair here before falling back to a full moving probe.
                      view = await inspect(false, false, {
                        detail: true,
                        sideTip: view.sideTip,
                        tipZMm: tip.z,
                        probeTip: { hint: view.overheadTip },
                      });
                      await assertSearchPose();
                      rememberAlignment(view);
                      currentTips = freshCurrentTips(view);
                    }
                    const projection = approach.project(tip);
                    envelopeReuseCheck = !compatibleCapture
                      ? 'camera-capture'
                      : currentTips || view.independentProbeFrame
                        ? 'live-reprojection'
                        : 'no-current-tip-pair';
                    if (
                      compatibleCapture &&
                      semanticJson(capture) ===
                        semanticJson(view.cameraFrames) &&
                      cleared(view) &&
                      currentReading(view) &&
                      (currentTips || view.independentProbeFrame) &&
                      projection &&
                      pointDistance(
                        currentTips?.overhead ?? view.overheadTip,
                        projection.overhead,
                      ) <= SAVED_PROBE_PROJECTION_TOLERANCE &&
                      pointDistance(
                        currentTips?.side ?? view.sideTip,
                        projection.side,
                      ) <= SAVED_PROBE_PROJECTION_TOLERANCE
                    )
                      measuredApproach = approach;
                    break;
                  }
                  if (remaining < 0 || step === 6) break;
                  const mm = Math.min(remaining, BOOTSTRAP_LIFT_STEP_MM);
                  const pose = {
                    ...searchStart,
                    positionMm: {
                      ...searchStart.positionMm,
                      z: searchStart.positionMm.z + mm,
                    },
                  };
                  if (!(await stepAllowed(pose))) break;
                  const lifted = await liftReferenceTip(mm);
                  if (lifted === undefined) break;
                  onPhase?.('checking-height');
                  view = await alignmentView(lifted);
                }
              }
            }
            if (measuredApproach) {
              measuredEnvelope = savedProbe;
              debug(
                `Reused measured camera-side envelope ${JSON.stringify({
                  attemptId: s.id,
                  planeZmm: measuredApproach.planeZmm,
                })}`,
              );
            } else {
              path = 'full-probe';
              setPhase('clearance');
              debug(
                `Stored camera-side envelope unavailable ${JSON.stringify({
                  attemptId: s.id,
                  reason: envelopeReuseCheck,
                })}`,
              );
              // Establish clearance before any XY sampling. Recovery lifts
              // vertically from the measured pose and never lowers blind.
              const alignment =
                alignmentReading?.pose === searchStart
                  ? alignmentReading
                  : undefined;
              if (alignment) await assertSearchPose();
              const startReading = alignment && currentReading(alignment.view);
              clearanceReused = startReading !== undefined;
              let initial: ReferenceInspection | undefined =
                await prepareClearance(startReading, undefined, true);
              const probeStart = searchStart;
              const probeStartZ = contactPoint(probeStart, tool.offsetMm).z;
              // A confirmed lift can still be the probe's clearance reference
              // when live reprojection rejects the stored envelope.
              const retainedClearance =
                initial === startReading
                  ? alignment?.clearanceAnchor
                  : undefined;
              clearanceReferenceRetained = retainedClearance !== undefined;
              let confirmed =
                independentlyCleared(probeStart, initial) ?? retainedClearance;
              let previousSideTip = initial.sideTip;
              let previousOverheadTip = initial.overheadTip;
              let preferComparison = clearanceReferenceRetained;
              setPhase('probe');
              onPhase?.('probing-camera-sides');
              samplingCameraEnvelope = true;
              const probe = await this.probeCameraEnvelope({
                probeStart,
                startMarkerAudit: (audit) => {
                  markerAudit = audit;
                },
                readBoundaryModelRequests,
                envelopeStarted,
                onMarkerProbeShadow: options.onMarkerProbeShadow,
                onProbeProgress: (progress) => {
                  probeProgress = progress;
                  options.onProbeProgress?.(progress);
                },
                onProbeProjection: (diagnostic) => {
                  probeProjection = diagnostic;
                  options.onProbeProjection?.(diagnostic);
                },
                onProbeSupplement: (progress) => {
                  debug(
                    `Camera-side supplemental sample ${JSON.stringify({
                      attemptId: s.id,
                      probeRunId,
                      ...progress,
                    })}`,
                  );
                  options.onProbeSupplement?.(progress);
                },
                host: { read, preflight },
                inspect: async (pose) => {
                  if (initial) {
                    const view = near(pose, probeStart)
                      ? currentReading(initial)
                      : undefined;
                    initial = undefined;
                    if (view) return view;
                    confirmed = undefined;
                    previousSideTip = undefined;
                    previousOverheadTip = undefined;
                  }
                  const tipZMm = contactPoint(pose, tool.offsetMm).z;
                  const usingRetainedClearance =
                    confirmed !== undefined && confirmed === retainedClearance;
                  const comparison =
                    !usingRetainedClearance ||
                    Math.abs(tipZMm - probeStartZ) <=
                      REFERENCE_POSITION_TOLERANCE_MM
                      ? clearanceComparison(
                          pose,
                          confirmed,
                          usingRetainedClearance
                            ? BOOTSTRAP_MAX_LIFT_MM
                            : REFERENCE_POSITION_TOLERANCE_MM,
                        )
                      : undefined;
                  const probeTip = { hint: previousOverheadTip };
                  // Once a comparison was needed, start with the fresh
                  // detailed frames instead of repeating the same full pass.
                  const view =
                    preferComparison && comparison && previousSideTip
                      ? await inspect(false, false, {
                          detail: true,
                          sideTip: previousSideTip,
                          tipZMm,
                          previousClearance: comparison,
                          probeTip,
                        })
                      : await observeClearance(
                          pose,
                          false,
                          undefined,
                          comparison,
                          undefined,
                          probeTip,
                        );
                  preferComparison =
                    view.usedPreviousClearance === true &&
                    view.travelClearance === 'clear' &&
                    !!view.overheadTip &&
                    !!view.sideTip;
                  previousSideTip = view.sideTip ?? previousSideTip;
                  previousOverheadTip = view.overheadTip ?? previousOverheadTip;
                  confirmed = independentlyCleared(pose, view) ?? confirmed;
                  return view;
                },
                move: moveForEnvelope,
                tool,
                motion,
                signal: observationSignal,
                check,
                sideCameraId: options.sideCameraId,
                preferredCenter: approach?.center,
                onFixedCameraCheck: (reason) => {
                  fixedCameraReuseReason = reason;
                },
                measure: measureEnvelope,
              });
              samplingCameraEnvelope = false;
              attempts = probe.attempts;
              rejectedPreflights = probe.rejectedPreflights;
              supplementalSamples = probe.supplementalSamples;
              viewRecoverySamples = probe.viewRecoverySamples;
              projectionSupplementalSamples =
                probe.projectionSupplementalSamples;
              viewLimited = probe.viewLimited;
              inwardSearch = probe.inwardSearch;
              overheadRereads = probe.overheadRereads;
              stereoScreenCount = probe.stereoScreenCount;
              fixedCameraReuse = probe.fixedCameraReuse;
              measuredEnvelope = probe.envelope;
              if (fixedCameraReuse === 'verified') path = 'fixed-camera';
              measuredApproach = probeReferenceApproach(
                probe.envelope,
                correction,
                options.sideCameraId,
              );
            }
          };
          try {
            if (postponeBoundaryBatchId) {
              setPhase('clearance');
              const clearance = await prepareClearance();
              await assertSearchPose();
              clearance.check();
              screenEntry = {
                preferredEdge: options.preferredEntryEdge?.(),
                blockedEdges: options.blockedEntryEdges?.(),
                onEntry: options.onEntry,
              };
              measuredEnvelope = savedProbe;
              envelopeReuseCheck = 'postponed';
            } else await this.runtime.withProbeWindow(measureBoundary);
          } catch (error) {
            const armError = isRobotArmError(error) ? error : undefined;
            const code = armError?.code ?? 'UNEXPECTED_FAILURE';
            probeReason = armError?.details?.probeReason;
            vendorCode = armError?.details?.vendorCode;
            rejectedPreflights ??= armError?.details?.rejectedPreflights;
            supplementalSamples ??= armError?.details?.supplementalSamples;
            viewRecoverySamples ??= armError?.details?.viewRecoverySamples;
            projectionSupplementalSamples ??=
              armError?.details?.projectionSupplementalSamples;
            viewLimited ??= armError?.details?.viewLimited;
            inwardSearch ??= armError?.details?.inwardSearch;
            overheadRereads ??= armError?.details?.overheadRereads;
            screenProjectionSpreadMm =
              armError?.details?.screenProjectionSpreadMm;
            failure = `${code}: ${errorText(error).slice(0, 300)}`;
            throw error;
          } finally {
            setPhase();
            envelopeTiming = undefined;
            const modelRequests = readBoundaryModelRequests();
            finalModelRequests = modelRequests;
            debug(
              `Camera-side envelope timing ${JSON.stringify({
                attemptId: s.id,
                probeRunId,
                path,
                ok: failure === undefined,
                totalMs: Math.round(performance.now() - envelopeStarted),
                modelRequests,
                failure,
                probeReason,
                vendorCode,
                phases: Object.fromEntries(
                  [...timings].map(([event, { count, ms }]) => [
                    event,
                    { count, ms: Math.round(ms) },
                  ]),
                ),
                moves: postponeBoundaryBatchId
                  ? 0
                  : (timings.get('move')?.count ?? 0),
                ...(postponeBoundaryBatchId && {
                  clearanceLifts: timings.get('move')?.count ?? 0,
                }),
                attempts,
                rejectedPreflights,
                supplementalSamples,
                viewRecoverySamples,
                projectionSupplementalSamples,
                viewLimited,
                inwardSearch,
                overheadRereads,
                stereoScreenCount,
                screenProjectionSpreadMm,
                probeProjection,
                probeProgress,
                clearanceReused,
                clearanceReferenceRetained,
                fixedCameraReuse,
                fixedCameraReuseReason,
                storedEnvelopeCheck: envelopeReuseCheck,
                planeZmm: measuredEnvelope?.probe?.planeZmm,
                boundaries: measuredEnvelope?.boundaries,
              })}`,
            );
            // Finish the marker audit in the background. The boundary request
            // count ends here, before the final audit read or landing requests.
            if (markerAudit) {
              void markerAudit
                .finish(failure ? 'probe-incomplete' : undefined)
                .then((shadow) => {
                  debug(
                    `Camera-side marker shadow ${JSON.stringify({ probeRunId, attemptId: s.id, path, modelRequests, ...shadow })}`,
                  );
                })
                .catch((error) =>
                  debug(
                    `Camera-side marker diagnostics unavailable: ${errorText(error)}`,
                  ),
                );
            }
          }
          witnessEnvelopeId = measuredEnvelope?.id;
          if (!postponeBoundaryBatchId) searchStart = await host.read();
        }
        let expected = target;
        if ('outline' in saved) {
          const approach = measuredApproach;
          const coarseApproach = approach && {
            target: flangePose(
              { ...approach.center, z: approach.planeZmm },
              searchStart.orientation,
              tool.offsetMm,
            ).positionMm,
            project: (pose: CartesianPose) =>
              approach.project(contactPoint(pose, tool.offsetMm)),
            canSee: (pose: CartesianPose) => {
              const tip = contactPoint(pose, tool.offsetMm);
              const images = approach.project(tip);
              return (
                boundaryExcessMm(tip, approach.boundaries) <= 0 &&
                !!images &&
                [images.overhead, images.side].every(
                  ({ x, y }) => x >= 0 && x <= 1000 && y >= 0 && y <= 1000,
                )
              );
            },
          };
          expected = await findVisualReference({
            start: searchStart,
            onReferenceQuality: (quality) => {
              referenceQuality = quality;
            },
            ...(bootstrap
              ? {
                  coarseApproach,
                  screenEntry,
                  localReferenceTracking: options.localReferenceTracking,
                  observeLanding: async (check: ReferenceLandingCheck) => {
                    const { detail, confirmHover } = check;
                    onPhase?.(
                      detail
                        ? 'rechecking-landing'
                        : confirmHover
                          ? 'checking-hover'
                          : check.localTracking
                            ? 'tracking-landing'
                            : 'locating-landing',
                    );
                    const view = await inspect(
                      confirmHover,
                      false,
                      undefined,
                      check,
                    ).catch((error: unknown) => {
                      if (
                        isRobotArmError(error) &&
                        error.code === 'VISION_UNAVAILABLE' &&
                        error.details?.referenceLandingFrame ===
                          'unsynchronized'
                      )
                        return undefined;
                      throw error;
                    });
                    if (!view) return undefined;
                    const landing = view.landing;
                    const point = landing?.point;
                    const capturedAt = view.timing?.capturedAt;
                    if (
                      capturedAt === undefined ||
                      !Number.isFinite(capturedAt)
                    )
                      return undefined;
                    const reason = landing?.diagnostics?.rejectedBy;
                    return {
                      tip:
                        point &&
                        !landing?.issue &&
                        Number.isFinite(point.x) &&
                        Number.isFinite(point.y)
                          ? point
                          : undefined,
                      capturedAt,
                      hovering: view.hovering === true,
                      mappingEpoch: landing?.mappingEpoch,
                      mappingUpgradeFromEpoch: landing?.mappingUpgradeFromEpoch,
                      predictionRadius: landing?.predictionRadius,
                      measurementRadius: landing?.measurementRadius,
                      degraded: landing?.degraded,
                      sigma: landing?.sigma,
                      biasBound: landing?.biasBound,
                      evidence: landing?.evidence,
                      diagnostics: landing
                        ? {
                            angleDeg: landing.diagnostics?.angleDeg,
                            rejectedBy: landing.diagnostics?.rejectedBy,
                            sigma: landing.sigma,
                            biasBound: landing.biasBound,
                            evidence: landing.evidence,
                            warnings: landing.warnings,
                          }
                        : undefined,
                      axes: landing?.axes,
                      recoveryClear: landing?.recoveryClear,
                      localTracking: landing?.localTracking,
                      localTrackingValidUntil: landing?.localTrackingValidUntil,
                      viewUnclear: landing?.issue === 'unclear-view',
                      images: {
                        overhead: landing?.overhead,
                        side: landing?.side,
                      },
                      retryNearby:
                        landing?.issue === 'unstable-intersection' &&
                        (reason === 'intersection-angle' ||
                          reason === 'axis-perturbation' ||
                          reason === 'overhead-marker-perturbation' ||
                          reason === 'side-marker-perturbation'),
                    };
                  },
                }
              : {
                  outline: saved.outline,
                  observe: async () => {
                    onPhase?.('checking-hover');
                    const view = await inspect(false);
                    if (!view.overheadTip)
                      throw new RobotArmError(
                        'VISION_UNAVAILABLE',
                        'The model could not locate the stylus tip in the overhead image.',
                        409,
                      );
                    return {
                      tip: view.overheadTip,
                      hovering: view.hovering === true,
                    };
                  },
                  observeTip: async () => {
                    onPhase?.('locating-tip');
                    const view = await inspect(false, true);
                    if (!view.overheadTip)
                      throw new RobotArmError(
                        'VISION_UNAVAILABLE',
                        'The model could not locate the stylus tip in the overhead image.',
                        409,
                      );
                    return { tip: view.overheadTip, hovering: false };
                  },
                }),
            onStep: (step) => referenceSteps.push(step),
            adaptiveApproach: Boolean(postponeBoundaryBatchId),
            ...(postponeBoundaryBatchId && {
              onEntryProjection: (projection: VisualEntryProjection) =>
                entryProjections.push(projection),
            }),
            canMove: (pose) =>
              (!workspace || within(pose.positionMm, workspace)) &&
              (bootstrap ||
                insideTaughtTravelSpace(
                  contactPoint(pose, tool.offsetMm),
                  teaching!,
                  minimumReferenceZ,
                )),
            move: async (pose, from, beforeSubmit, adaptive) => {
              const options = {
                speed: motion.actionSpeed,
                acceleration: motion.actionAcceleration,
              };
              assertMarkers();
              const current = await host.read();
              if (!near(current, from))
                throw new RobotArmError(
                  'NOT_READY',
                  'The robot moved after the reference positioning check.',
                  409,
                );
              try {
                if (adaptive) checkCameras?.();
                reportBatchMotionSegment(
                  onMotionPreview,
                  'approach',
                  'preflight',
                  current,
                  pose,
                  tool.offsetMm,
                );
                try {
                  await host.preflight([pose], options);
                } catch (error) {
                  // Only a definite geometric rejection from this read-only
                  // preflight can fall back to the shorter move.
                  if (
                    adaptive &&
                    isRobotArmError(error) &&
                    (error.code === 'UNREACHABLE_TARGET' ||
                      error.code === 'OUT_OF_RANGE' ||
                      error.code === 'CAMERA_BOUNDARY_EXCEEDED')
                  )
                    throw new RobotArmError(
                      error.code,
                      error.message,
                      error.status,
                      {
                        ...error.details,
                        referenceAdaptivePreflightRejected: true,
                      },
                    );
                  throw error;
                }
                onPhase?.('moving');
                reportBatchMotionSegment(
                  onMotionPreview,
                  'approach',
                  'moving',
                  current,
                  pose,
                  tool.offsetMm,
                );
                const started = performance.now();
                const actual = await move(pose, { ...options, beforeSubmit });
                if (!actual)
                  throw new RobotArmError(
                    'NOT_READY',
                    'The robot did not settle at the screen reference.',
                    409,
                  );
                timeReference('horizontalMove', performance.now() - started);
                return actual;
              } finally {
                reportBatchMotionPreview(onMotionPreview);
              }
            },
          });
        } else if (target && center) {
          onPhase?.(alreadyCentered ? 'checking-hover' : 'checking-height');
          await inspect(alreadyCentered);
          if (!alreadyCentered)
            await moveToTaughtPosition(
              {
                ...host,
                read: async () => {
                  const current = await host.read();
                  if (!near(current, start))
                    throw new RobotArmError(
                      'NOT_READY',
                      'The robot moved after the reference positioning check.',
                      409,
                    );
                  return current;
                },
                move: async (pose, options) => {
                  onPhase?.('moving');
                  const actual = await move(pose, options);
                  const tip = contactPoint(pose, tool.offsetMm);
                  const centered =
                    Math.hypot(tip.x - center.x, tip.y - center.y) <=
                    REFERENCE_POSITION_TOLERANCE_MM;
                  onPhase?.(centered ? 'checking-hover' : 'checking-height');
                  await inspect(centered);
                  return actual;
                },
              },
              teaching!,
              tool,
              target,
              motion,
              travelHeight,
            );
        }
        onPhase?.('verifying-position');
        const actual = await this.runtime.assertCalibrationMotionReady(
          input.toolProfileId,
        );
        assertMarkers();
        checkCameras?.();
        const actualTip = contactPoint(actual, tool.offsetMm);
        if (
          !expected ||
          !near(actual, expected) ||
          (center &&
            (Math.hypot(actualTip.x - center.x, actualTip.y - center.y) > 1 ||
              actualTip.z - center.z > 50)) ||
          (!bootstrap &&
            !insideTaughtTravelSpace(
              actualTip,
              teaching!,
              center ? travelHeight : minimumReferenceZ,
            ))
        )
          throw new RobotArmError(
            'NOT_READY',
            'The robot did not settle at the screen reference.',
            409,
          );
        return actual;
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const actual = await task;
      check();
      this.geometricTransferAttempt = undefined;
      s.referencePosition = actual;
      for (const witnesses of witnessPosesByEnvelope.values())
        for (const witness of witnesses)
          options.onReferenceCameraWitness?.(witness);
      s.bootstrap = bootstrap || undefined;
      this.fixedFirstProbe = 'outline' in saved;
      aligned = true;
    } catch (error) {
      referenceFailure = {
        code:
          error instanceof RobotArmError ? error.code : 'UNEXPECTED_FAILURE',
        message: errorText(error).slice(0, 300),
      };
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      this.captureOperationId = undefined;
      if (s.stage === 'locating-reference') s.stage = 'ready';
      if (markerRequest) this.finishMarkerDisplay(markerRequest, aligned);
      this.logReferenceTiming(s.id, bootstrap, {
        totalMs: performance.now() - referenceStarted,
        markerWaitMs,
        timing: referenceTiming,
        steps: referenceSteps,
        entryProjections,
        quality: referenceQuality,
        failure: referenceFailure,
      });
      this.endAction();
      this.changed();
    }
    return this.status()!;
  }
  setBatchReference(
    pose: CartesianPose,
    options: { bootstrap?: boolean; geometricTransfer?: true } = {},
  ) {
    const state = this.require();
    if (state.stage !== 'ready' || this.capture)
      throw new RobotArmError(
        'INVALID_STAGE',
        'Finish the current operation before confirming placement',
        409,
      );
    if (
      options.geometricTransfer &&
      (!this.boundaryPostponedBatchId || this.batchAttempt !== state.id)
    )
      throw new RobotArmError(
        'INVALID_STAGE',
        'Geometric transfer requires a current batch with postponed camera boundaries.',
        409,
      );
    assertPose(pose);
    this.geometricTransferAttempt = options.geometricTransfer
      ? state.id
      : undefined;
    state.referencePosition = structuredClone(pose);
    if (options.geometricTransfer) {
      state.bootstrap = undefined;
      this.fixedFirstProbe = false;
    } else if (options.bootstrap && this.batchAttempt === state.id) {
      state.bootstrap = true;
      this.fixedFirstProbe = true;
    }
    this.changed();
  }
  private batchTravelTipZMm?: number;
  private batchParking?: string;
  private batchMotionPreview?: BatchMotionPreviewCallback;
  private batchBoundaryPose?: {
    attemptId: string;
    observe: BoundaryPoseObserver;
  };
  setBatchMotionPreview(callback?: BatchMotionPreviewCallback) {
    if (callback === this.batchMotionPreview) return;
    reportBatchMotionPreview(this.batchMotionPreview);
    this.batchMotionPreview = callback;
  }
  setBatchBoundaryPose(observe?: BoundaryPoseObserver) {
    this.batchBoundaryPose =
      observe && this.state && this.batchAttempt === this.state.id
        ? { attemptId: this.state.id, observe }
        : undefined;
  }
  setBatchParking(batchId?: string) {
    this.batchParking = batchId;
  }

  /** Set by the batch owner after this attempt has been created. */
  setBoundaryPostponedBatch(batchId?: string) {
    if (
      batchId !== undefined &&
      (!this.batchAttempt || this.batchAttempt !== this.state?.id)
    )
      throw new RobotArmError(
        'INVALID_STAGE',
        'A current batch attempt is required to postpone camera boundary calibration.',
        409,
      );
    if (batchId !== this.boundaryPostponedBatchId)
      this.geometricTransferAttempt = undefined;
    this.boundaryPostponedBatchId = batchId;
  }
  private usesGeometricBatchTransfer(state: SessionState) {
    return (
      this.boundaryPostponedBatchId !== undefined &&
      this.geometricTransferAttempt === state.id
    );
  }
  private visibilityVerifier() {
    if (this.batchParking) return undefined;
    const vision = this.options.vision;
    const correction = vision.getCorrection?.();
    if (!correction || !vision.rawFrame) return undefined;
    return (signal: AbortSignal) =>
      verifyScreenVisibility(
        [
          {
            id: this.options.deviceId ?? 'screen',
            points: pageOrderedQuad(correction.points, correction.rotation),
            sourceWidth: correction.sourceWidth,
            sourceHeight: correction.sourceHeight,
            show: (phase, pattern) => this.showVisibilityProbe(phase, pattern),
            observation: (id) => this.visibilityObservation(id),
            clear: (id) => this.clearVisibilityProbe(id),
          },
        ],
        () => vision.rawFrame!(),
        signal,
        () => {
          this.runtime.assertStopRevision(this.captureStopRevision!);
          if (
            semanticJson(vision.getCorrection?.()) !== semanticJson(correction)
          )
            throw new RobotArmError(
              'VISION_BINDING_CHANGED',
              'The screen mapping changed during visibility verification.',
              409,
            );
        },
      );
  }

  setBatchTravelHeight(value?: number) {
    if (value !== undefined && !Number.isFinite(value))
      throw new RobotArmError('INVALID_ARGUMENT', 'Invalid travel height');
    this.batchTravelTipZMm = value;
  }
  phoneObservation() {
    return this.phone.update ? structuredClone(this.phone.update) : undefined;
  }
  async acceptAutomatically(options: { allowMissingTeaching?: boolean } = {}) {
    const state = this.status();
    const c = state?.calibration;
    const evidence = c?.auto?.evidence;
    const reasons: string[] = [];
    if (
      state?.stage !== 'review' ||
      (!c?.auto?.deferParkingBatchId &&
        (!c?.auto?.observationRecorded || !c.auto.cameraAvoidanceRecorded))
    )
      reasons.push('The camera-avoidance Safe Position is missing');
    if (
      !c?.candidate ||
      c.candidate.geometryStatus !== 'valid' ||
      c.candidate.acceptanceStatus !== 'pending'
    )
      reasons.push('The automatic result has no valid pending candidate');
    const quality = c?.candidate?.quality;
    if (
      !quality ||
      !evidence ||
      !Number.isInteger(quality.inliers) ||
      !Number.isInteger(quality.total) ||
      quality.inliers < 5 ||
      quality.inliers > quality.total ||
      !Array.isArray(evidence.samples) ||
      evidence.samples.length < 7 ||
      (evidence.planeSource !== 'measured' &&
        !(
          (state?.explorationMode === 'slide' ||
            state?.explorationMode === 'fast') &&
          evidence.planeSource === 'assumed-horizontal'
        )) ||
      // An assumed plane must have at least one measured held-out height;
      // without it the tilt audit never ran and the assumption is unverified.
      (evidence.planeSource === 'assumed-horizontal' &&
        evidence.validationHeightMaxMm === undefined) ||
      !Number.isFinite(evidence.surfaceMaxMm ?? 0) ||
      (evidence.surfaceMaxMm ?? 0) > SAMPLED_SURFACE_LIMIT_MM
    )
      reasons.push(
        'Automatic acceptance requires complete contact and plane evidence for the selected sampling mode',
      );
    if (
      state?.explorationQuality?.warnings?.some(
        ({ percent }) => !Number.isFinite(percent) || percent < 0,
      )
    )
      reasons.push('Automatic acceptance requires valid quality measurements');
    if (
      !c?.boundary ||
      ![
        c.boundary.hoverCorners,
        c.boundary.hoverEdges,
        c.boundary.contactCorners,
        c.boundary.contactEdges,
      ].every(Boolean)
    )
      reasons.push('Complete both boundary verification groups');
    if (!this.setup().teaching && !options.allowMissingTeaching)
      reasons.push('Installation teaching changed');
    if (reasons.length) return { accepted: false, reasons };
    const revision = this.attemptRevision;
    const stopRevision = this.runtime.stopRevision;
    const phone = this.phone.update;
    const guard = () => {
      this.assertAttempt(revision);
      this.runtime.assertStopRevision(stopRevision);
      const current = this.phone.update;
      if (
        this.state?.id !== state!.id ||
        this.state.stage !== 'review' ||
        (phone?.browserInstanceId ?? phone?.pageId) !==
          (current?.browserInstanceId ?? current?.pageId) ||
        (current && !sameLayout(state!.mapping!.layout, current.layout))
      )
        throw new RobotArmError(
          'STALE_CONTEXT',
          'Calibration context changed before saving',
          409,
        );
    };
    const accept = async () => {
      guard();
      await this.configuration.assertCurrent();
      guard();
      this.acceptingAutomatically = true;
      try {
        await this.command(state!.id, 'accept', true);
      } finally {
        this.acceptingAutomatically = false;
      }
    };
    try {
      await accept();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const phoneLost =
        code === 'PHONE_DISCONNECTED' || code === 'PHONE_UNAVAILABLE';
      if (
        !phoneLost &&
        !['VISION_UNAVAILABLE', 'EBUSY', 'EAGAIN'].includes(code ?? '')
      )
        throw error;
      // The store commits both the candidate and session together. If the
      // commit completed, preserve that result and avoid repeating acceptance.
      const saved = this.runtime.getSession(c!.id);
      if (
        saved.status === 'completed' &&
        saved.candidate?.acceptanceStatus === 'accepted'
      ) {
        if (this.state?.id === state!.id && this.state.stage === 'review') {
          this.state.result = saved.candidate;
          this.state.stage = 'completed';
          this.changed();
        }
        return { accepted: true, reasons: [] };
      }
      await delay(200);
      if (phoneLost) {
        const deadline = performance.now() + SAMPLING_RECOVERY_MS;
        while (!this.phone.connected() && performance.now() < deadline) {
          guard();
          await delay(200);
        }
      }
      await accept();
    }
    return { accepted: true, reasons: [] };
  }
  async stop() {
    const pending = this.activeAction;
    this.attemptRevision++;
    this.socketRecovery = undefined;
    if (this.state && this.state.stage !== 'completed') await this.cancel();
    await pending;
  }
}
