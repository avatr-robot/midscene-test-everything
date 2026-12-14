import type { CalibrationQualityReading } from './calibration-quality.js';
import type {
  CalibrationProfile,
  CalibrationSession,
  CameraKeepOut,
  CartesianPose,
  MotionAcceleration,
  MotionOptions,
  MotionSpeed,
  ProfileBinding,
  ScreenMotionSettings,
  ScreenVisibilityEvidence,
  ScreenVisibilityProbePattern,
  Vector3,
  VisionBinding,
} from './contracts.js';
export * from './calibration-recovery.js';
export * from './calibration-quality.js';

export const CALIBRATION_CLICK_RADIUS_PX = 13;
export const CALIBRATION_CLICK_COUNT = 15;
export const CALIBRATION_CLICK_REQUIRED = 15;
export const CALIBRATION_PHONE_PATH = '/phone-calibration';
export const CALIBRATION_PHONE_POLICY = {
  visibilityPattern: {
    columns: 8,
    rows: 12,
    colors: ['#9ec5ff', '#f6f8fb'],
    contrastColors: ['#245ba3', '#963f24'],
  },
  heartbeatMs: 750,
  stepAcknowledgementMs: 5000,
  measurementFreshMs: 10000,
  displayFreshMs: 10000,
} as const;
export interface PhoneTouchEvent {
  source?: 'document' | 'surface';
  targetElement?: string;
  defaultPrevented?: boolean;
  defaultPreventedAfterDispatch?: boolean;
  /** Browser event clock, separate from the time the listener ran. */
  nativeTimestampMs?: number;
  dispatchDelayMs?: number;
  sequence: number;
  elapsedMs: number;
  kind:
    | 'touchstart'
    | 'touchend'
    | 'touchcancel'
    | 'pointerdown'
    | 'pointerup'
    | 'pointercancel'
    | 'lostpointercapture'
    | 'target-reset'
    | 'step-feedback';
  targetId?: string;
  stepId?: string;
  detail?: string;
  point?: WebPoint;
}
export interface CalibrationPhoneStatus {
  displayRequirement?: 'home-screen' | 'fullscreen';
  model?: string;
  diagnostics?: {
    version?: 2;
    pageId: string;
    receivedAt: number;
    updateSequence: number;
    contact: boolean;
    wakeState?: CalibrationPageUpdate['wakeState'];
    fullscreen?: boolean;
    feedback?: CalibrationPageUpdate['stepFeedback'];
    events: PhoneTouchEvent[];
  };
  state: 'waiting' | 'connected' | 'paused' | 'reconnecting';
  links: Array<{ name: string; url: string }>;
}

export interface CalibrationSnapshot {
  session: AssistedCalibrationState | null;
  setup: AssistedCalibrationSetup;
  phone: CalibrationPhoneStatus;
}

export interface WebPoint {
  x: number;
  y: number;
}
// Outer markers supply the reference fit for scoring the inner check markers.
export const CALIBRATION_MARKER_CODES = [10, 11, 12, 13, 14, 15] as const;
export const CALIBRATION_MARKERS = CALIBRATION_MARKER_CODES.map((code, i) => ({
  code,
  x: [0.16, 0.84, 0.84, 0.16, 0.3, 0.7][i],
  y: [0.12, 0.12, 0.88, 0.88, 0.5, 0.5][i],
  purpose: i < 4 ? ('fit' as const) : ('check' as const),
}));
export function calibrationPageMarkers(width: number, height: number) {
  const size = Math.min(100, Math.min(width, height) * 0.18);
  return CALIBRATION_MARKERS.map((m) => ({
    ...m,
    x: m.x * width,
    y: m.y * height,
    size,
  }));
}
export interface CameraMappingAccuracy {
  fit: { count: number; meanErrorCssPx: number; maxErrorCssPx: number };
  validation: { count: number; meanErrorCssPx: number; maxErrorCssPx: number };
  points: Array<{ code: number; purpose: 'fit' | 'check'; errorCssPx: number }>;
}
/** Shared placement and engineering stability thresholds for point collection. */
export const CALIBRATION_POINT_POLICY = {
  holdMs: 300,
  windowMs: 1000,
  minimumInlierRatio: 0.8,
  maximumDriftRatio: 0.5,
  minimumReadings: 5,
  touchSpreadPx: 3,
  tipSpreadMm: 0.3,
  targetRadiusPx: 24,
  maximumHeartbeatGapMs: 350,
  maximumQueryMs: 100,
  maximumConfirmationMs: 500,
  /** Streamed step cadence while a host step is active; 25 Hz leaves margin over the 100 ms confirmation spacing. */
  streamStepFeedbackIntervalMs: 40,
} as const;
export function calibrationCaptureTargets(
  layout: Pick<CalibrationPageLayout, 'width' | 'height'>,
): WebPoint[] {
  return [
    [0.08, 0.08],
    [0.5, 0.08],
    [0.92, 0.08],
    [0.08, 0.5],
    [0.5, 0.5],
    [0.92, 0.5],
    [0.08, 0.92],
    [0.5, 0.92],
    [0.92, 0.92],
  ].map(([x, y]) => ({ x: layout.width * x, y: layout.height * y }));
}
export interface CapturedCalibrationPoint extends WebCalibrationSample {
  purpose?: 'direction' | 'fit' | 'check';
  readings: number;
  tipSpreadMm: number;
  touchSpreadPx: number;
  /** Original measured samples retained when a validation height is repeated. */
  repeatedSamples?: CapturedCalibrationPoint[];
  /** Touch is associated with this bounded step, not an exact contact-time pose. */
  probeStep?: {
    id: string;
    before: CartesianPose;
    after: CartesianPose;
    positionConvention: 'step-end' | 'contact-interval' | 'predicted';
    heightIntervalMm?: [number, number];
  };
}
export interface CalibrationPointProgress {
  heightRecheck?: boolean;
  mode?: AutomaticExplorationMode;
  index: number;
  total: number;
  phase: 'waiting' | 'holding' | 'captured';
  operation?:
    | 'travel'
    | 'search'
    | 'release'
    | 'refine'
    | 'press'
    | 'slide'
    | 'recover';
  targets?: WebPoint[];
  /** Recorded grid contacts in page CSS pixels, excluding direction probes. */
  measuredPoints?: WebPoint[];
  heightSearch?: {
    precision?: boolean;
    predictedZ: number;
    floorZ: number;
    measuredZ?: number;
    localSteps: number;
    totalSteps: number;
    touching?: boolean;
  };
  waitingReason?: 'movement' | 'latency';
  progress: number;
  readings: number;
  target: { id: string; point: WebPoint };
  step?: { id: string; phase: 'prepare' | 'result'; contactMode?: 'current' };
  /** A server challenge, acknowledged only after the phone renders this reply. */
  probe?: { id: string; contactId: string };
}

export interface CalibrationPageLayout {
  revision: number;
  width: number;
  height: number;
  /** Full display in CSS pixels, oriented with the phone UI; not the viewport. */
  screen: { width: number; height: number; devicePixelRatio: number };
  /** CSS pixels between screen top and page top, when the browser can measure it. */
  topInset?: number;
  /** Diagnostic evidence only; excluded from geometry identity and fitting. */
  insetDiagnostics?: {
    version: 1;
    userAgent: string;
    viewportMeta: string | null;
    reason: string;
    safeArea?: {
      top: number;
      bottom: number;
      paddingTop: string;
      paddingBottom: string;
    };
    touch?: {
      screenX: number;
      screenY: number;
      clientX: number;
      clientY: number;
    };
    measuredOrigin?: number;
    measurementMatchesViewport: boolean;
    visualViewport?: {
      width: number;
      height: number;
      scale: number;
      offsetTop: number;
      offsetLeft: number;
    };
  };
  /** Marker centres in the same client-coordinate frame as pointer events. */
  markers: Array<
    WebPoint & { code: number; size: number; purpose: 'fit' | 'check' }
  >;
}
export interface CalibrationPageUpdate {
  /** Reported by the optical marker page before capture. */
  platform?: 'android' | 'harmonyos' | 'ios' | 'other';
  displayMode?: 'browser' | 'fullscreen' | 'standalone';
  fullscreen?: boolean;
  wakeState?: 'system' | 'video' | 'pending' | 'blocked';
  /** View actually displayed by the phone. */
  view?: CalibrationPageReply['view'];
  markersPainted?: boolean;
  markerRequest?: string;
  imagingPatternSupported?: true;
  /** Version 3 also supports discarding an interrupted stroke. */
  logoCanvasSupported?: 2 | 3;
  logoCanvasAck?: string;
  visibilityProbeAck?: string;
  imagingPatternAck?: string;
  /** Painted height in CSS pixels when iOS sizes the first row around system overlays. */
  visibilityFirstRowHeight?: number;
  touchDiagnosticsVersion?: 2;
  /**
   * The page reports an active step continuously at `CALIBRATION_POINT_POLICY.streamStepFeedbackIntervalMs`
   * instead of only on touch events, paint and the heartbeat. The host can then
   * confirm a stationary result from two streamed frames instead of issuing two
   * extra result requests. Absent means the request/response protocol.
   */
  streamStepFeedback?: boolean;
  /** Bounded diagnostic history; never used as contact evidence. */
  touchEvents?: PhoneTouchEvent[];
  model?: string;
  /** Issued by the host when it serves this document. */
  pageId: string;
  browserInstanceId?: string;
  resumeBrowserInstanceId?: string;
  claimBrowserInstance?: boolean;
  sequence: number;
  visible: boolean;
  layout: CalibrationPageLayout;
  /** Identity lasts until release; motionRevision invalidates a read crossed by movement. */
  contact?: { id: string; motionRevision: number; point: WebPoint };
  /** Latched per probe, including touches released while a request is in flight. */
  contactStart?: { targetId: string; id: string; point: WebPoint };
  stepFeedback?: {
    id: string;
    phase: 'prepare' | 'result';
    outcome: 'ready' | 'no_touch' | 'touched' | 'unknown';
    /** Echoed only when the phone supports a fresh held-contact snapshot. */
    contactMode?: 'current';
    /** A pointer ended after this request arrived but before the browser's first painted reading. */
    releasedBeforeAck?: boolean;
    reason?: 'multiple_contacts' | 'pointer_cancelled';
    point?: WebPoint;
  };
  captureAck?: string;

  targetReady?: string;
  touches?: Array<{
    targetId: string;
    point: WebPoint;
    durationMs: number;
    travelPx: number;
  }>;
}
export interface CalibrationLogoStatus {
  id: string;
  expectedStrokes: number;
  state: 'drawing' | 'completed' | 'failed';
  retryFromStroke?: number;
  error?: string;
}
export interface DebugLogoDrawingStatus {
  screenId: string;
  status: 'running' | 'completed' | 'failed';
  error?: string;
}
export interface CalibrationPageReply {
  logo?: CalibrationLogoStatus;
  /** Batch status for this phone. Independent of its optical and touch views. */
  batchProgress?: {
    screenIndex: number;
    screenCount: number;
    phase:
      | 'queued'
      | 'reference'
      | 'transfer'
      | 'screen-complete'
      | 'batch-checks';
  };
  /** Briefly identify the phone selected in Playground. */
  selectionHint?: true;
  visibilityProbe?: {
    id: string;
    phase: 0 | 1;
    pattern?: ScreenVisibilityProbePattern;
  };
  /** Same-camera transition from camera-only preview to a paired Device. */
  pairingToken?: string;
  insetMarkers?: boolean;
  markerRequest?: string;
  imagingRequest?: string;
  boundaryGuide?: { group: 'hover' | 'contact'; corners: WebPoint[] };
  /** Distinguishes a pending or failed check on the phone's review screen. */
  reviewStage?: 'boundary-review' | 'verification-failed';
  imageTrial?: boolean;
  view:
    | 'markers'
    | 'camera-tuning'
    | 'waiting'
    | 'touch-preview'
    | 'collect'
    | 'reference-required'
    | 'capture-failed'
    | 'verify'
    | 'positioning'
    | 'return-ready'
    | 'returning'
    | 'safety'
    | 'review'
    | 'completed'
    | 'interrupted';
  capture?: CalibrationPointProgress;
  automaticPhase?: 'local' | 'height' | 'grid';
  error?: string;
  anchors: WebPoint[];
  target?: { id: string; point: WebPoint };
}
export interface AssistedCalibrationInput {
  robotProfileId: string;
  toolProfileId: string;
  cameraId: string;
  width: number;
  height: number;
  /** Adapters without defaults must supply explicit, validated motion settings. */
  motion?: ScreenMotionSettings;
}
export type AssistedMappingInput = Pick<
  AssistedCalibrationInput,
  'cameraId' | 'width' | 'height'
>;
export interface WebCalibrationMapping {
  vision: VisionBinding;
  webToImage: number[];
  layout: CalibrationPageLayout;
  /** Marker shape residual, not the four-centre interpolation residual. */
  markerErrorPx: number;
  accuracy: CameraMappingAccuracy;
}
/** One camera-side half-plane drawn in a preview, in that view's source pixels. */
export interface CalibrationBoundaryOverlay {
  /** Camera whose side of the line is forbidden, when the teaching names it. */
  cameraId?: string;
  /** The legacy primary boundary is `overhead`; the far camera is `side`. */
  role?: 'overhead' | 'side';
  /** Two distinct points on the boundary line. */
  start: WebPoint;
  end: WebPoint;
  /** A point on the allowed side of the line. */
  allowed: WebPoint;
  /** True for an approximate screen quad or a projection at probe height. */
  estimated?: boolean;
  /** The saved boundary direction was verified against the fitted lens side. */
  cameraPositionVerified?: true;
  /** Geometric line shown for review only, without a verified motion limit. */
  geometryPreview?: true;
  marginMm?: number;
}
/** Approximate stylus footprints in the original camera image, in source pixels. */
export interface CalibrationPreviewPositions {
  reference?: WebPoint;
  cameraBoundary?: WebPoint;
  cameraBoundaryEnd?: WebPoint;
  cameraBoundaryLine?: { start: WebPoint; end: WebPoint; allowed: WebPoint };
  /**
   * Every camera-side boundary this view can draw, primary first. The legacy
   * `cameraBoundaryLine` stays for readers that predate the two-camera strip.
   */
  boundaries?: CalibrationBoundaryOverlay[];
  /** Identity of the valid saved envelope used for the verified lines. */
  verifiedBoundaryPreviewKey?: string;
  /** The automatic multi-screen preview is waiting for a verified envelope. */
  boundaryPreviewDeferred?: true;
  /** Image horizon of the projected plane. Only its allowed side is visible. */
  visiblePlane?: Pick<CalibrationBoundaryOverlay, 'start' | 'end' | 'allowed'>;
  safe?: WebPoint;
}
export interface SideScreenRegion {
  sourceWidth: number;
  sourceHeight: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  /**
   * Visible screen corners in the raw frame, clockwise from the top-left-most
   * corner. Absent when the association could only bound the region.
   */
  quad?: [WebPoint, WebPoint, WebPoint, WebPoint];
}
export type ScreenAssociationResult = { screenId: string } & (
  | {
      status: 'associated';
      region: SideScreenRegion;
      /** Camera-side boundaries projected into the eye-level frame. */
      previewPositions?: CalibrationPreviewPositions;
    }
  | { status: 'overhead-mismatch'; patternMatch?: number }
  | {
      status: 'pending' | 'phone-offline' | 'side-not-visible' | 'ambiguous';
    }
);
export interface DualCameraScreenAssociations {
  sideCamera?: { id: string; name: string };
  screens: ScreenAssociationResult[];
}
/** Configuration prepared before any calibration task exists. */
export interface AssistedCalibrationSetup {
  selection?: Pick<
    AssistedCalibrationInput,
    'robotProfileId' | 'toolProfileId' | 'cameraId' | 'width' | 'height'
  >;
  teaching?: import('./contracts.js').InstallationTeaching;
  markerCapture?: { request: string; attempt: number; captureAt: number };
  /** Progress of the latest page-mapping check in this setup. */
  mappingCheck?: 'checking' | 'confirmed' | 'failed';
  prepared: boolean;
  phoneConnected: boolean;
  layout?: CalibrationPageLayout;
  mapping?: WebCalibrationMapping;
  imaging?: CalibrationImagingStatus;
}

export interface CalibrationImagingStatus {
  state:
    | 'idle'
    | 'unconfigured'
    | 'released'
    | 'exposure'
    | 'white-balance'
    | 'tone'
    | 'focus'
    | 'ready'
    | 'error'
    | 'unsupported';
  /** Screen whose independent camera profile owns this status. */
  screenId?: string;
  /** True when the profile is currently applied to the camera hardware. */
  active?: boolean;
  message?: string;
  focus?: number;
  /** DirectShow exposure value in the camera's reported hardware range. */
  exposure?: number;
  gain?: number;
  /** DirectShow white balance value, normally a colour temperature in kelvin. */
  whiteBalance?: number;
  brightness?: number;
  contrast?: number;
  updatedAt?: number;
}
export interface WebCalibrationSample {
  point: WebPoint;
  positionMm: Vector3;
  /** Confidence of the measured/predicted activation height. */
  weight?: number;
}
export type AutomaticExplorationMode = 'standard' | 'fast' | 'slide';
export interface WebVerificationResult {
  id: string;
  target: WebPoint;
  actual: WebPoint;
  errorPx: number;
  durationMs: number;
}
export interface WebVerificationAttempt {
  id: string;
  target: WebPoint;
  hit: boolean;
}
export interface WebVerificationEvidence {
  protocol: 'web-v1';
  /** Phone-only verification does not certify the camera mapping. */
  coordinateSpace: 'phone';
  layout: CalibrationPageLayout;
  results: WebVerificationResult[];
  attempts: WebVerificationAttempt[];
}
export interface AssistedCalibrationState {
  id: string;
  technicalSummary?: CalibrationTechnicalSummary;
  logoDetails?: CalibrationTechnicalLogoReading;
  drawLogo?: boolean;
  logo?: CalibrationLogoStatus;
  cameraBoundaryPosition?: CartesianPose;
  cameraBoundaryEndPosition?: CartesianPose;
  teachingId?: string;
  /**
   * First-screen calibration before any installation teaching exists.
   * The reference is captured after a supervised visual approach, and no
   * camera-boundary half-plane is required until the screen is calibrated.
   */
  bootstrap?: boolean;
  stage:
    | 'positioning-boundary'
    | 'avoiding-camera'
    | 'locating-reference'
    | 'ready'
    | 'positioning-safe'
    | 'boundary-review'
    | 'positioning'
    | 'collecting'
    | 'reference-required'
    | 'capture-failed'
    | 'return-ready'
    | 'returning'
    | 'safety'
    | 'verifying'
    | 'verification-failed'
    | 'reprobing'
    | 'review'
    | 'completed'
    | 'interrupted'
    | 'cancelled';
  motion?: ScreenMotionSettings;
  /** Starting pose used only for automatic calibration sampling. */
  referencePosition?: CartesianPose;
  /** Collection paused until a higher reference pose is recorded. */
  requiredReferenceZ?: number;
  /** Separately recorded after fitting; used for normal screen actions. */
  safePosition?: CartesianPose;
  phoneConnected: boolean;
  capture?: CalibrationPointProgress;
  layout?: CalibrationPageLayout;
  mapping?: WebCalibrationMapping;
  automaticPhase?: 'local' | 'height' | 'grid';
  samples: number;
  /** Travel to the reference before probing or after a sampling/fit check. */
  referenceTravel?: 'approach' | 'return';
  recheckingPayload?: boolean;
  /** Operator-authorized collection, safe return and verification sequence. */
  automaticWorkflow?: boolean;
  explorationMode?: AutomaticExplorationMode;
  /** Collection failed before boundary verification. */
  collectionFailed?: boolean;
  /** Stage at which this attempt was interrupted. */
  interruptedFrom?: AssistedCalibrationState['stage'];
  awaitingSocketRecovery?: boolean;
  finishingAutomatically?: boolean;
  automaticRecovery?: {
    kind: 'phone' | 'sampling' | 'verification';
    scope?: 'point' | 'height' | 'screen';
    targetId?: string;
    reason: string;
    attempt: number;
  };
  anchors: WebPoint[];
  points: CapturedCalibrationPoint[];
  /** Diagnostic 3D residuals, never a substitute for click verification. */
  fitResidualsMm?: number[];
  explorationQuality?: {
    gridRmsMm: number;
    holdoutMaxMm: number;
    coverage: number;
    shortSideMm?: number;
    warnings?: CalibrationQualityReading[];
  };
  /** The last attempt to record this Safe Position failed the camera visibility check. */
  canConfirmSafeVisibility?: boolean;
  error?: string;
  errorDetails?: {
    code: string;
    status: number;
    details?: Record<string, unknown>;
  };
  binding?: ProfileBinding;
  calibration?: CalibrationSession;
  verification: WebVerificationResult[];
  verificationAttempts?: WebVerificationAttempt[];
  imageTrial?: {
    attempts: WebVerificationAttempt[];
    results: WebVerificationResult[];
  };
  autoRepair?: { active: boolean; round: number; point: number; total: number };
  repair?: {
    attemptId: string;
    target: WebPoint;
    samples: CapturedCalibrationPoint[];
    heightDeltaMm: number;
    canApply: boolean;
  };
  target?: { id: string; point: WebPoint };
  result?: CalibrationProfile;
}
export interface AutomaticCaptureMotionTiming {
  beforeSubmitMs: number;
  adapterCompletionMs: number;
  stableMs: number;
}

export interface AutomaticCaptureHost {
  /** The same camera-side constraints that the active collection will enforce. */
  cameraBoundaries?(): readonly CameraKeepOut[] | undefined;
  preflight?(
    poses: CartesianPose[],
    motion?: Pick<MotionOptions, 'speed' | 'acceleration'>,
  ): Promise<void>;
  signal: AbortSignal;
  check(): void;
  read(): Promise<CartesianPose>;
  stop?(): Promise<void>;
  move(
    pose: CartesianPose,
    options?: {
      /** Rechecked until handoff to the motion executor; may reject an unsubmitted step. */
      beforeSubmit?(): void;
      maximumPositionErrorMm?: number;
      speed?: MotionSpeed;
      acceleration?: MotionAcceleration;
      timeoutMs?: number;
      onTiming?(timing: AutomaticCaptureMotionTiming): void;
      referenceTravel?: {
        attemptId: string;
        direction: 'approach' | 'return';
        leg: 'lift' | 'traverse' | 'lower' | 'direct';
      };
      /** Identifies the first actual translation in a shared parking search. */
      sharedParkingTravel?: { rank: number; leg: string };
    },
  ): Promise<CartesianPose | undefined>;
}

export interface AssistedCaptureHost {
  signal: AbortSignal;
  read(): Promise<CartesianPose>;
  check(): void;
  /** Exit Drag Mode and return a fresh, stable Base-frame pose under the lease. */
  finishDrag(): Promise<CartesianPose>;
}

export interface ScreenDetectionAttempt {
  input: {
    jpegBase64: string;
    width: number;
    height: number;
    prompt: string;
    modelName: string;
    modelFamily?: string;
  };
  /** Assistant text extracted by the SDK, before JSON parsing. */
  output?: { text: string; parsed?: unknown };
  error?: string;
}
export interface ScreenCornerDetection {
  points: {
    topLeft: WebPoint;
    topRight: WebPoint;
    bottomRight: WebPoint;
    bottomLeft: WebPoint;
  };
  attempt: ScreenDetectionAttempt;
}
export type AssistedCalibrationAction =
  | 'position-boundary'
  | 'record-boundary'
  | 'save-teaching'
  | 'auto-repair'
  | 'reprobe'
  | 'apply-reprobe'
  | 'restart'
  | 'position-reference'
  | 'record-reference'
  | 'position-safe'
  | 'record-safe'
  | 'auto-safe'
  | 'confirm-safe-visibility'
  | 'return-safe'
  | 'return-safe'
  | 'start'
  | 'start-automatic'
  | 'start-unattended-slide'
  | 'start-fast'
  | 'start-slide'
  | 'verify-boundary'
  | 'retry-standard'
  | 'stop-capture'
  | 'cancel'
  | 'verify'
  | 'image-trial'
  | 'accept';

/** Portable collected-point checkpoint; restoring it never moves the robot. */
export interface AssistedCalibrationRecording {
  /** The screen Device that collected these points, when running per Device. */
  deviceId?: string;
  /** Persisted geometry to preserve the exact plane and compensation on resume. */
  calibrationProfileId?: string;
  explorationMode?: AutomaticExplorationMode;
  points: CapturedCalibrationPoint[];
  input: AssistedCalibrationInput;
  mapping: WebCalibrationMapping;
  geometryKey: string;
  referencePosition: CartesianPose;
  safePosition?: CartesianPose;
  /** Previous failed targets are diagnostics only, never acceptance evidence. */
  failedAttempts?: WebVerificationAttempt[];
}

export type CalibrationBatchSamplingMode = Extract<
  AutomaticExplorationMode,
  'standard' | 'slide'
>;

export type ReferenceTravelClearance = 'clear' | 'too-low' | 'unknown';

export interface ReferenceLandingMarker {
  id: number;
  /** Marker center in the target page, normalized to 0–1000. */
  page: WebPoint;
  /** The black marker square in decoder corner order, in page coordinates. */
  pageCorners?: readonly WebPoint[];
  /** Marker center in the original overhead frame, normalized to 0–1000. */
  overhead: WebPoint;
}

/** Overlay coordinates in the original camera frame, normalized to 0–1000. */
export interface ReferenceLandingView {
  tip?: WebPoint;
  shaft?: WebPoint;
  center?: WebPoint;
  landing?: WebPoint;
}

export interface ReferenceLandingAxisDebug {
  source: 'model' | 'pixels';
  /** Transverse uncertainty in the normalized source image. */
  noise: number;
  modelTip: WebPoint;
  modelShaft: WebPoint;
  samples?: number;
  residualPx?: number;
}

export const REFERENCE_LANDING_CENTER_RADIUS = 75;

/**
 * The widest landing range that may still be recorded as the sampling seed.
 *
 * A recorded reference only starts the contact search; the geometry is fitted
 * again from the touches that search measures. So a pose that is merely near
 * the middle is still useful, while the precise radius stays the bar for
 * claiming the landing point was verified. 150 page units are about
 * 10 x 22 mm on a 69 x 147 mm screen.
 */
export const REFERENCE_LANDING_APPROXIMATE_RADIUS = 150;

/** A page-space range estimated from verified observations in this search. */
export interface ReferenceLandingPrediction {
  point: WebPoint;
  radius: number;
  mappingEpoch: number;
}

/** A normalized screen-plane line measured by one camera. */
export interface ReferenceLandingAxisConstraint {
  view: 'overhead' | 'side';
  normal: WebPoint;
  offset: number;
  noise: number;
}

export interface ReferenceLandingDebug {
  /** Where the downstroke intersects the target page plane. It may be outside the page. */
  point?: WebPoint;
  /** Identity of the live screen mapping shared by observations in this search. */
  mappingEpoch?: number;
  /** Previous epoch if matching markers confirmed a side projection upgrade at a stationary screen. */
  mappingUpgradeFromEpoch?: number;
  /** Current frame geometry used only to steer one intermediate move. */
  localTracking?: true;
  /** Latest controller submission time for this tracking pair. */
  localTrackingValidUntil?: number;
  /** Present when the current images confirmed a range estimated from motion. */
  predictionRadius?: number;
  /** Page-space measurement radius for a directly observed intersection. */
  measurementRadius?: number;
  axes?: ReferenceLandingAxisConstraint[];
  recoveryClear?: boolean;
  /**
   * The point came from the fused fallback (tip pixel, remaining screen lines
   * and the motion prior) because the two-line intersection was not stable.
   * It is usable for steering, but it carries no claim of centring precision.
   */
  degraded?: boolean;
  /** Which observations the fused point actually used. */
  evidence?: 'tip' | 'tip+axis' | 'axes';
  /** Page-space covariance of `point`, in page units squared. */
  sigma?: { xx: number; yy: number; xy: number };
  /**
   * Stylus-height parallax bound that is already folded into the reported
   * radius. A single view cannot separate a hovering tip from its ground point,
   * so this bound is reported instead of compensated.
   */
  biasBound?: number;
  /** Why the primary intersection was rejected. Newest reason last. */
  warnings?: string[];
  issue?:
    | 'missing-markers'
    | 'missing-axis'
    | 'unclear-view'
    | 'unstable-intersection';
  overhead?: ReferenceLandingView;
  side?: ReferenceLandingView;
  diagnostics?: {
    overheadMarkerIds: number[];
    sideMarkerIds: number[];
    sideCropMarkerIds?: number[];
    pairedMarkerIds?: number[];
    sideProjection?: 'marker-centers' | 'marker-corners';
    reusedScreenMapping?: boolean;
    overheadAxis?: ReferenceLandingAxisDebug;
    sideAxis?: ReferenceLandingAxisDebug;
    angleDeg?: number;
    /** Intersection before the stability checks, in normalized page coordinates. */
    candidate?: WebPoint;
    /** Page-space shift. Null means a perturbed pair no longer intersects reliably. */
    axisShift?: {
      overhead: number | null;
      side: number | null;
      joint: number | null;
    };
    axisShiftLimit?: number;
    /** Largest page-space shift under a side marker perturbation, or null if unbounded. */
    sideMarkerShift?: { id: number; shift: number | null };
    /** Largest page-axis scale over smallest; 1 means a true overhead view. */
    placement?: { anisotropy: number; elevationDeg: number };
    rejectedBy?:
      | 'axis-mapping'
      | 'intersection-angle'
      | 'outside-supported-area'
      | 'behind-tip'
      | 'axis-perturbation'
      | 'overhead-marker-perturbation'
      | 'side-marker-perturbation'
      | 'geometry-error';
  };
}

export interface ReferenceLocalTrackingDebug {
  mode: 'shadow' | 'single-step';
  result: 'candidate' | 'fallback' | 'returned';
  elapsedMs: number;
  reason?: string;
  point?: WebPoint;
  modelPoint?: WebPoint;
  difference?: number;
}

export interface ReferenceEntryTrackingViewDebug {
  reason?:
    | 'image-edge'
    | 'endpoint-unconfirmed'
    | 'shaft-unconfirmed'
    | 'scene-changed';
  local?: { tip: WebPoint; body: WebPoint };
  model?: { tip: WebPoint; body: WebPoint };
  /** Distances in normalized full-frame coordinates. */
  difference?: { tip: number; body: number };
}

export interface ReferenceEntryTrackingDebug {
  mode: 'shadow';
  result: 'candidate' | 'fallback';
  elapsedMs: number;
  reason?: string;
  views?: Record<'overhead' | 'side', ReferenceEntryTrackingViewDebug>;
  modelStatus?:
    | 'compared'
    | 'clear'
    | 'axis-unconfirmed'
    | 'unclear-view'
    | 'mapping-changed';
}

/** Evidence from the current reference frame, including the model verdict when available. */
export interface ReferenceObservationDebug {
  /** Screen whose reference the reading belongs to. */
  screenId?: string;
  at: string;
  model?: string;
  ok: boolean;
  targetVisible?: boolean;
  tipVisible?: boolean;
  viewClear?: boolean;
  obstructionVisible?: boolean;
  visibleGapAboveTarget?: boolean;
  /** The tip is clearly above every phone screen and can travel sideways. */
  aboveScreens?: boolean;
  travelClearance?: ReferenceTravelClearance;
  /** Model judgment before applying visibility and confidence requirements. */
  reportedTravelClearance?: ReferenceTravelClearance;
  /** Model-reported stylus tip in the full eye-level frame, 0–1000 coordinates. */
  sideTip?: WebPoint;
  confidence?: number;
  /** Model-reported stylus tip in the overhead frame, 0–1000 image coordinates. */
  overheadTip?: { x: number; y: number };
  landing?: ReferenceLandingDebug;
  localTracking?: ReferenceLocalTrackingDebug;
  entryTracking?: ReferenceEntryTrackingDebug;
  /** Technical reason when the call or the response could not be used. */
  error?: string;
}

export type CalibrationReferencePhase =
  | 'preparing'
  | 'probing-camera-sides'
  | 'checking-transfer'
  | 'checking-height'
  | 'rechecking-height'
  | 'lifting'
  | 'moving'
  | 'locating-tip'
  | 'locating-landing'
  | 'tracking-landing'
  | 'checking-tracking-scene'
  | 'rechecking-landing'
  | 'checking-hover'
  | 'verifying-position'
  | 'ready'
  | 'manual-placement'
  | 'failed';

/** Candidate evaluation alongside the normal boundary probe. */
export interface CalibrationMarkerProbeShadowSummary {
  status: 'collecting' | 'candidate' | 'verified' | 'rejected';
  reason?: string;
  holdoutCount?: number;
}

export interface CalibrationProbeProjectionDiagnostic {
  /** Zero-based index in the probe's screen group, with the target first. */
  screenIndex: number;
  screenId?: string;
  /** Zero-based page corner in clockwise order from the top left. */
  cornerIndex: number;
  /** Null when a validation projection has no finite intersection. */
  spreadMm: number | null;
  limitMm: number;
}

export interface CalibrationProbeSupplementProgress {
  remaining: number;
  before?: CalibrationProbeProjectionDiagnostic;
  after?: CalibrationProbeProjectionDiagnostic;
  completed?: true;
}

export interface CalibrationProbeProgress {
  stage: 'short-probe' | 'full-probe' | 'verified';
  /** Probe moves completed and observed by the session. */
  moves: number;
}

export interface CalibrationVisionRecovery {
  status: 'retrying' | 'waiting';
  reason: 'timeout' | 'network';
  attempt: number;
  /** Wall-clock deadline in milliseconds for the current recovery window. */
  deadlineAt: number;
  usingBackup?: boolean;
}

export interface CalibrationReferenceGuidance {
  screenId: string;
  phase: CalibrationReferencePhase;
  visionRecovery?: CalibrationVisionRecovery;
  usingBackupModel?: true;
  probeProjection?: CalibrationProbeProjectionDiagnostic;
  probeSupplement?: CalibrationProbeSupplementProgress;
  probeProgress?: CalibrationProbeProgress;
  markerProbeShadow?: CalibrationMarkerProbeShadowSummary;
  observation?: ReferenceObservationDebug;
  /** Latest overhead tip check. Null means the model returned no usable point. */
  overheadTip?: WebPoint | null;
  /** Retained while subsequent moves use overhead-only observations. */
  eyeLevel?: ReferenceObservationDebug;
  /** Advisory reading about the annotated entrances in the clearance images. */
  entryAssessment?: {
    edgeIndex: number;
    status: 'visible' | 'blocked' | 'unknown';
  }[];
  /** A candidate or selected entrance in the full overhead image, normalized to 0–1000. */
  entryPreview?: {
    edgeIndex: number;
    status: 'candidate' | 'selected';
    target: WebPoint;
    edge?: [WebPoint, WebPoint];
  };
  visionRequest?: { count: number; startedAt?: number };
  /** Operator-facing summary returned alongside the structured vision reading. */
  modelSummary?: {
    text: string;
    model: string;
    at: string;
    request?: number;
  };
}

/**
 * Live progress of the single-screen reference search.
 *
 * The assisted session owns its own stage and capture state, so the batch
 * guidance never reaches it. This is the slice the single-screen page needs to
 * show the same model observation, request clock and overlay the batch page
 * has. It is transient: the server removes it when the search ends.
 */
export interface SingleReferenceProgress {
  screenId: string;
  sessionId: string;
  phase: CalibrationReferencePhase;
  updatedAt: number;
  visionRequest: { count: number; startedAt?: number };
  /** Operator-facing summary returned alongside the structured vision reading. */
  modelSummary?: {
    text: string;
    model: string;
    at: string;
    request?: number;
  };
  observation?: ReferenceObservationDebug;
  /** Latest overhead tip check. Null means the model returned no usable point. */
  overheadTip?: WebPoint | null;
}

export type CalibrationBatchStage =
  | 'preparing'
  | 'locating-reference'
  | 'transferring'
  | 'sampling'
  | 'verifying-screen'
  | 'awaiting-acceptance'
  | 'returning'
  | 'checking-visibility'
  | 'fitting-boundaries';

export type CalibrationTechnicalStageKey =
  | CalibrationBatchStage
  | 'waiting'
  | 'saving'
  | 'boundary-review';

export interface CalibrationTechnicalStageReading {
  stage: CalibrationTechnicalStageKey;
  screenId?: string;
  durationMs: number;
  modelRequests: number;
}

export interface CalibrationTechnicalCameraReading {
  role: 'overhead' | 'side';
  status: 'verified' | 'preview' | 'pending';
  reason?: string;
  cornerCount?: number;
  expectedCornerCount?: number;
  sampleCount?: number;
  heightSpanMm?: number;
  /** Reprojection errors in full-frame 0–1000 coordinates per axis. */
  holdoutRms?: number;
  maxScreenError?: number;
  maxScreenErrorLimit?: number;
}

export interface CalibrationTechnicalModelReading {
  provider: string;
  modelName: string;
  role?: 'primary' | 'backup';
  requests: number;
  timeouts: number;
  retries: number;
  /** Per-request effort values as sent to the endpoint. Null omits the field. */
  reasoningEfforts?: { effort: string | null; requests: number }[];
}

export interface CalibrationTechnicalLogoReading {
  screenId?: string;
  status: 'completed' | 'failed' | 'interrupted' | 'not-started';
  durationMs?: number;
  expectedStrokes?: number;
  retries?: number;
  reason?: string;
}

export interface CalibrationTechnicalSummary {
  /** Foreground elapsed time, including pauses while the run awaits input. */
  elapsedMs: number;
  /** Outbound vision requests, including transport retries and boundary review. */
  modelRequests: number;
  modelTimeouts: number;
  modelRetries: number;
  /** Request attribution is unavailable on summaries recorded before this field. */
  models?: CalibrationTechnicalModelReading[];
  backgroundMs?: number;
  stages: CalibrationTechnicalStageReading[];
  cameras?: CalibrationTechnicalCameraReading[];
  logos?: CalibrationTechnicalLogoReading[];
}

/** Current command preview. Image points use full-frame 0–1000 coordinates. */
export interface CalibrationMotionPreview {
  kind: 'lift' | 'traverse' | 'lower' | 'approach' | 'sample' | 'return';
  status: 'preflight' | 'moving';
  /** Signed planned tip height change in robot coordinates. */
  heightChangeMm?: number;
  /** XY projection on the measured screen plane. */
  overhead?: { from: WebPoint; to: WebPoint };
}

export interface CalibrationBatchState {
  id: string;
  revision: number;
  technicalSummary?: CalibrationTechnicalSummary;
  status:
    | 'running'
    | 'waiting'
    | 'stopping'
    | 'stopped'
    | 'completed'
    | 'failed';
  cameraId?: string;
  robotProfileId?: string;
  toolProfileId?: string;
  samplingMode?: CalibrationBatchSamplingMode;
  automaticReference?: true;
  /** The operator confirmed the approach, transfer and return paths for this batch. */
  postponeBoundary?: true;
  postCalibrationSideCameraId?: string;
  /** Reconfirm the parking path after restoring the batch from disk. */
  parkingRetryNeedsConfirmation?: true;
  postCalibrationBoundary?: 'pending' | 'verified';
  postCalibrationBoundaryIssue?:
    | 'insufficient-evidence'
    | 'context-changed'
    | 'camera-unavailable';
  postCalibrationBoundaryPendingCamera?: 'overhead' | 'side';
  postCalibrationBoundaryReview?: 'retrying';
  postCalibrationBoundaryPreviews?: Partial<
    Record<
      'overhead' | 'side',
      {
        cameraId: string;
        width: number;
        height: number;
        lines: CalibrationBoundaryOverlay[];
      }
    >
  >;
  startedAt?: number;
  phaseStartedAt?: number;
  stage?: CalibrationBatchStage;
  motionPreview?: CalibrationMotionPreview;
  compliantSetupConfirmed?: true;
  usesSharedSafePosition?: true;
  /** Live while the batch searches for the shared Safe Position automatically. */
  automaticSharedParking?: true;
  /** Transient result of the Advanced Debugging motion, scoped to this batch. */
  sharedParkingDebug?: {
    status: 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';
    pose?: CartesianPose;
    visibility?: import('./contracts.js').ScreenVisibilityEvidence;
    error?: string;
  };
  /** Latest model reading while the batch locates a screen reference. */
  referenceDebug?: ReferenceObservationDebug;
  /** Live status for the current screen's reference positioning. */
  referenceGuidance?: CalibrationReferenceGuidance;
  sharedSafePosition?: CartesianPose;
  sharedSafePositionVerified?: boolean;
  sharedVisibility?: import('./contracts.js').ScreenVisibilityEvidence;
  sharedParkingOperatorConfirmedAt?: string;
  acceptance?: 'manual' | 'automatic';
  drawLogo?: boolean;
  error?: string;
  visibilityMissingScreens?: string[];
  sharedParkingFailureVisibility?: ScreenVisibilityEvidence;
  planVersion?: string;
  contextVersion?: string;
  /** Confirmed corridor recorded by an earlier version of batch calibration. */
  transfer?: {
    travelTipZMm: number;
    highestObstacleZMm: number;
    clearanceMm: number;
    corridor: { minX: number; maxX: number; minY: number; maxY: number };
    waypoints: WebPoint[];
    corridorConfirmed: true;
  };
  currentIndex: number;
  items: Array<{
    deviceId: string;
    screenId: string;
    screenProfileId?: string;
    name: string;
    runIds: string[];
    logoDetails?: CalibrationTechnicalLogoReading;
    /** Terminal marker comparison for the latest attempt on this screen. */
    markerProbeShadow?: CalibrationMarkerProbeShadowSummary;
    progress?: {
      phase: string;
      message?: string;
      index: number;
      total: number;
    };
    note?: string;
    /**
     * Why the reference step needs the operator:
     * - `clearance`: the eye-level model could not confirm travel clearance.
     *   Confirming it restarts the automatic search.
     * - `reference`: the model could not locate the reference position. The
     *   operator places the pen by hand and records that pose.
     */
    placementFallback?: 'clearance' | 'reference';
    qualityWarnings?: CalibrationQualityReading[];
    status:
      | 'pending'
      | 'preparing'
      | 'transferring'
      | 'awaiting-mapping'
      | 'awaiting-setup'
      | 'awaiting-phone'
      | 'awaiting-placement'
      | 'exploring'
      | 'awaiting-boundary-review'
      | 'awaiting-acceptance'
      | 'completed'
      | 'failed'
      | 'skipped'
      | 'stopped';
    attempts: number;
    error?: string;
    calibrationProfileId?: string;
  }>;
}

/** Below 12% frame margin a normal 10 mm first leg needs intermediate checks. */
export const PROBE_START_EDGE_MARGIN = 120;

export interface CalibrationProbeMarkerCoverage {
  missingFitIds: number[];
  missingCheckIds: number[];
}

export interface CalibrationProbeStartCheck {
  capturedAt: string;
  overheadTip: WebPoint | null;
  sideTip: WebPoint | null;
  tipError?: string;
  /** Candidate screen entries in the uncalibrated overhead image, never motion coordinates. */
  entrancePreview?: {
    width: number;
    height: number;
    screens: {
      screenId: string;
      name: string;
      edgeIndex: number;
      edge: [WebPoint, WebPoint];
      target: WebPoint;
    }[];
  };
  markerCoverage?: {
    /** Expected marker IDs in clockwise order from the page's top left. */
    fitIds: readonly number[];
    overhead?: CalibrationProbeMarkerCoverage;
    side?: CalibrationProbeMarkerCoverage;
  };
}

/** @deprecated Preview for the legacy pre-calibration camera boundary probe. */
export interface CalibrationBoundaryPreview {
  path:
    | 'screen-geometry'
    | 'stored-envelope'
    | 'fixed-camera'
    | 'full-probe'
    | 'missing-camera';
  reason: string;
  storedBoundaryReason?: string;
  markerProbeCheck?: 'pending';
  probeHeights?: { currentTipZmm: number; savedPlanesZmm: number[] };
}

export interface CalibrationBatchPlan {
  cameraId: string;
  version: string;
  postponeBoundary?: true;
  motionBlockedReason?: string;
  /** Saved boundary version used to refresh the camera preview. */
  envelopeFingerprint?: string;
  /** @deprecated Available only in the legacy pre-calibration boundary plan. */
  boundaryPreview?: CalibrationBoundaryPreview;
  screens: {
    screenId: string;
    name: string;
    calibrated: boolean;
    cameraMappingChanged?: boolean;
    startsHere: boolean;
    expectedEntryMm?: WebPoint;
    expectedCenterMm?: WebPoint;
    expectedSource?: 'calibration' | 'estimate';
  }[];
}
export interface WorkstationScreenState {
  cameraId: string;
  screenId: string;
  name: string;
  screenProfileId?: string;
  calibrationProfileId?: string;
  expectedCenterMm?: WebPoint;
  expectedSource?: 'calibration' | 'estimate';
  selected: boolean;
  ready: boolean;
  status:
    | 'unconfigured'
    | 'unavailable'
    | 'mapping-required'
    | 'camera-mapping-changed'
    | 'calibration-required'
    | 'acceptance-required'
    | 'ready';
}
export interface CalibrationBatchCommand {
  revision: number;
  /**
   * Set with `continue` on a placed screen: the operator has confirmed by eye
   * that the tip clears every screen, which is what an uncertain eye-level
   * reading cannot establish. It never overrides a "too-low" reading.
   */
  assertedClearance?: boolean;
  action:
    | 'continue'
    | 'retry'
    | 'skip'
    | 'stop'
    | 'extend-vision-recovery'
    | 'manual-vision-reference'
    | 'accept'
    | 'record-safe-position'
    | 'confirm-shared-parking'
    | 'debug-shared-parking'
    | 'recheck-shared-parking'
    | 'enter-drag'
    | 'exit-drag';
}
