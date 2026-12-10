import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  computeHomography,
  destinationCorners,
  quadToArray,
} from '@midscene/robotics-shared/camera/vision-geometry';
import { getDebug } from '@midscene/shared/logger';
import {
  type AssistedCalibrationInput,
  CALIBRATION_PHONE_POLICY,
  type CalibrationPageLayout,
  type CalibrationPageReply,
  type CalibrationPageUpdate,
  type ReferenceLandingMarker,
  type SideScreenRegion,
} from '../assisted-contracts.js';
import { fitStereoCameraModel } from '../calibration/camera-stereo.js';
import { screenPoseMm } from '../calibration/geometry.js';
import { project } from '../calibration/phone/geometry.js';
import {
  calibrationPhonePage,
  phoneMarkerElements,
} from '../calibration/phone/page.js';
import {
  sameLayout,
  sameLayoutGeometry,
} from '../calibration/phone/session.js';
import { pageOrderedQuad } from '../calibration/screen-position.js';
import {
  type AssistedCalibrationOptions,
  type CalibrationReferenceSource,
  CalibrationWorkflow,
  type ReferenceClearanceCheck,
  type ReferenceInspection,
  type ReferenceLandingCheck,
  type ReferencePositioningOptions,
} from '../calibration/workflow.js';
import {
  MARKER_CAPTURE_ATTEMPTS,
  calibrationMarkerBlackCorners,
  captureScreenMarkers,
  recognizeScreenMarkers,
} from '../camera/calibration-markers.js';
import { RobotVisionError } from '../camera/errors.js';
import type { CameraSession } from '../camera/session.js';
import type { CameraFrame } from '../camera/types.js';
import { calibrationAccepted } from '../contracts.js';
import {
  type CameraCorrection,
  RobotArmError,
  SCREEN_DRIFT_DETECTION_ENABLED,
  type ToolProfile,
  type WebPoint,
  semanticJson,
} from '../contracts.js';
import { controllerRuntime } from '../controller-runtime.js';
import type { ArmController } from '../controller.js';
import { contactPoint, flangePose, quaternionDistance } from '../domain.js';
import {
  cameraProbeImage,
  createScreenMarkerReader,
  observeStereoScreen,
  probeMarkerView,
} from './camera-stereo-observation.js';
import { createCalibrationHandler } from './handler.js';

import { PhoneSocketServer } from './phone-socket.js';
import {
  calibrationPreviewPositions,
  teachingHasCameraBoundary,
} from './preview-positions.js';

const REFERENCE_REPORT_MAX_AGE_MS = 3 * CALIBRATION_PHONE_POLICY.heartbeatMs;
const CALIBRATION_EVENT_INTERVAL_MS = 100;

/**
 * End the MJPEG response before closing the socket. Destroying a streaming
 * response outright leaves a dead keep-alive connection in the browser pool;
 * the next API request sent on it can hang until its timeout.
 */
function retirePreviewResponse(res: ServerResponse) {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.end();
  } catch {
    // The socket is already gone.
  }
  res.destroy();
}

export interface CalibrationHostOptions {
  arm: ArmController;
  camera: CameraSession;
  deviceId: string;
  input?: AssistedCalibrationInput;
  sharedTool?: boolean;
  markerCodes?: readonly number[];
  basePath?: string;
  phoneLinks?: () => { name: string; url: string }[];
  phoneBatchProgress?: () => CalibrationPageReply['batchProgress'];
  onImagingPattern?: (request?: string) => Promise<void>;
  probeScreenCorrections?: AssistedCalibrationOptions['probeScreenCorrections'];
  allowManualCameraBoundary?: AssistedCalibrationOptions['allowManualCameraBoundary'];
}

export interface ReferenceObservation {
  overhead: CameraFrame;
  /** Absent for a tip-only observation: only the overhead camera is read. */
  side?: CameraFrame;
  targetOutline: CameraCorrection['points'];
  centered: boolean;
  trackOverheadTip: boolean;
  tipOnly: boolean;
  overheadTipDetail?: { hint: WebPoint; only?: true };
  clearanceCheck?: ReferenceClearanceCheck;
  clearanceLift?: { side: CameraFrame; liftedMm: number };
  clearanceReference?: {
    overhead: CameraFrame;
    side: CameraFrame;
    deltaZMm: number;
    operatorConfirmedHeight?: true;
  };
  landingCheck?: ReferenceLandingCheck & {
    markers: readonly ReferenceLandingMarker[];
  };
  /** Aborts on cancellation or when the request's observation budget expires. */
  signal: AbortSignal;
}

export type HostReferenceOptions = Omit<
  ReferencePositioningOptions,
  'sideCameraId'
> & {
  readMarkerProbeTips?: (
    frames: CameraFrame[],
    signal: AbortSignal,
  ) => Promise<{ overheadTip: WebPoint | null; sideTip: WebPoint | null }>;
};

const REFERENCE_FRAME_MAX_AGE_MS = 1_000;
const REFERENCE_FRAME_MAX_SKEW_MS = 300;
const REFERENCE_INITIAL_MARKER_WAIT_MS = 3_000;
const REFERENCE_SCREEN_DRIFT_MM = 2;
const REFERENCE_OBSERVATION_MAX_AGE_MS = 25_000;
const REFERENCE_PROBE_TIP_DETAIL_TIMEOUT_MS = 12_000;
const SHADOW_MARKER_DECODE_TIMEOUT_MS = 3_000;
const MAX_STEREO_PROBE_ANGLE_RAD = (0.5 * Math.PI) / 180;
const debugStereo = getDebug('robot-arm:web-calibration');

/** One Device's calibration endpoints. Listening, origin checks and static assets belong to the host. */
export class CalibrationHost {
  readonly service: CalibrationWorkflow;
  readonly basePath: string;
  private readonly control;
  readonly phoneSocket: PhoneSocketServer;
  private readonly streams = new Set<ServerResponse>();
  /** At most one live MJPEG preview per browser tab and UI slot. */
  private readonly previews = new Map<string, ServerResponse>();
  private autoOutput = false;
  private input?: AssistedCalibrationInput;
  private preparing?: Promise<void>;
  constructor(private readonly options: CalibrationHostOptions) {
    this.basePath = (options.basePath ?? '/api/calibration').replace(
      /\/+$/,
      '',
    );
    this.input = options.input && structuredClone(options.input);
    this.service = new CalibrationWorkflow(controllerRuntime(options.arm), {
      deviceId: options.deviceId,
      vision: options.camera,
      phoneLinks: options.phoneLinks,
      markerCodes: options.markerCodes,
      onImagingPattern: options.onImagingPattern,
      probeScreenCorrections: options.probeScreenCorrections,
      allowManualCameraBoundary: options.allowManualCameraBoundary,
      onPhoneObservation: (update) => this.observePhone(update),
      referencePosition: () => {
        const saved = this.currentScreenCalibration();
        if (!saved) return undefined;
        const { calibration, screen, teaching, tool } = saved;
        const center = screenPoseMm(
          calibration,
          tool,
          { x: screen.physicalWidthMm / 2, y: screen.physicalHeightMm / 2 },
          -Math.max(20, screen.safeHeightMm),
        );
        const tip = contactPoint(center, tool.offsetMm);
        const floor = contactPoint(teaching.referencePose, tool.offsetMm).z;
        return flangePose(
          { ...tip, z: Math.max(tip.z, floor) },
          center.orientation,
          tool.offsetMm,
        );
      },
    });
    options.camera.referenceFrame = this.referenceFrame;
    this.phoneSocket = new PhoneSocketServer(
      this.service,
      options.phoneBatchProgress,
    );
    this.control = createCalibrationHandler({
      service: this.service,
      basePath: this.basePath,
    });
  }
  private currentScreenCalibration() {
    const store = controllerRuntime(this.options.arm).profileStore;
    const binding = store.deviceBinding(this.options.deviceId);
    if (!binding || !this.input) return undefined;
    const teaching = store.installationTeaching(this.input);
    const calibration = store.getCalibration(binding.calibrationProfileId);
    const screen = store.getScreen(binding.screenProfileId);
    const tool = store.getTool(binding.toolProfileId);
    if (
      !teaching ||
      !calibrationAccepted(calibration) ||
      binding.robotProfileId !== this.input.robotProfileId ||
      binding.toolProfileId !== this.input.toolProfileId ||
      calibration.robotGeometryRevision !==
        store.getRobot(binding.robotProfileId).geometryRevision ||
      calibration.toolGeometryRevision !== tool.geometryRevision ||
      calibration.screenGeometryRevision !== screen.geometryRevision ||
      binding.vision.fingerprint !==
        this.service.setup().mapping?.vision.fingerprint
    )
      return undefined;
    return { calibration, screen, teaching, tool };
  }
  locateReference(
    id: string,
    sideCamera: CameraSession,
    verifySide: (
      observation: ReferenceObservation,
    ) => Promise<Omit<ReferenceInspection, 'check'>>,
    signal: AbortSignal,
    batchSource?: () => CalibrationReferenceSource | undefined,
    options: HostReferenceOptions = {},
  ) {
    const source =
      batchSource ??
      (() => {
        const saved = this.currentScreenCalibration();
        if (!saved) return undefined;
        const { calibration, screen, tool } = saved;
        const centerContact = screenPoseMm(
          calibration,
          tool,
          { x: screen.physicalWidthMm / 2, y: screen.physicalHeightMm / 2 },
          0,
        );
        return {
          key: `${calibration.id}:${calibration.revision}`,
          centerContact,
          startPositions: [calibration.observationPose],
          widthMm: screen.physicalWidthMm,
          heightMm: screen.physicalHeightMm,
        };
      });
    return this.runReferencePositioning(
      id,
      sideCamera,
      verifySide,
      signal,
      source,
      Boolean(batchSource),
      options,
    );
  }
  /**
   * First-screen bootstrap: the target outline comes from the live camera
   * correction, not from a saved calibration or teaching. The workflow lifts
   * from the visible start and servos to the outline before recording the
   * reference.
   */
  locateBootstrapReference(
    id: string,
    sideCamera: CameraSession,
    verifySide: (
      observation: ReferenceObservation,
    ) => Promise<Omit<ReferenceInspection, 'check'>>,
    signal: AbortSignal,
    options: HostReferenceOptions = {},
  ) {
    const overheadCamera = this.options.camera;
    const source = () => {
      const correction = overheadCamera.getCorrection();
      if (!correction) return undefined;
      return {
        key: semanticJson({
          cameraId: overheadCamera.camera.id,
          correction,
        }),
        startPositions: [],
        outline: pageOrderedQuad(correction.points, correction.rotation).map(
          ({ x, y }) => ({
            x: (1000 * x) / correction.sourceWidth,
            y: (1000 * y) / correction.sourceHeight,
          }),
        ),
      };
    };
    return this.runReferencePositioning(
      id,
      sideCamera,
      verifySide,
      signal,
      source,
      false,
      { ...options, bootstrap: true },
    );
  }
  private runReferencePositioning(
    id: string,
    sideCamera: CameraSession,
    verifySide: (
      observation: ReferenceObservation,
    ) => Promise<Omit<ReferenceInspection, 'check'>>,
    signal: AbortSignal,
    source: () => CalibrationReferenceSource | undefined,
    batch: boolean,
    options: HostReferenceOptions,
  ) {
    const overheadCamera = this.options.camera;
    if (sideCamera.camera.id === overheadCamera.camera.id)
      throw new RobotArmError(
        'INVALID_MAPPING',
        'Select two distinct cameras for reference positioning.',
        409,
      );
    const checkCameras = () => {
      for (const camera of [overheadCamera, sideCamera]) {
        const status = camera.stream.getInfo();
        if (
          status.state !== 'running' ||
          (status.frameAgeMs ?? Number.POSITIVE_INFINITY) >
            REFERENCE_FRAME_MAX_AGE_MS
        )
          throw new RobotArmError(
            'VISION_UNAVAILABLE',
            'Both cameras must provide live frames during reference positioning.',
            409,
          );
      }
    };
    let needsInitialMarkerFrame = options.bootstrap === true;
    let lastClearanceSide: CameraFrame | undefined;
    let beforeLiftSide: CameraFrame | undefined;
    let confirmedClearance:
      | {
          overhead: CameraFrame;
          side: CameraFrame;
          operatorConfirmedHeight?: true;
        }
      | undefined;
    let stereoChecked = false;
    return this.service.locateReference(
      id,
      source,
      async (
        mapping,
        centered,
        observationSignal,
        overheadOnly,
        clearanceCheck,
        landingCheck,
      ) => {
        const tipOnly = overheadOnly ?? false;
        const captureStarted = performance.now();
        const markerRequest =
          clearanceCheck && this.service.phoneView().markerRequest;
        const markerPage = markerRequest
          ? this.service.markerObservation(markerRequest)
          : undefined;
        const capture = async () => {
          const startedAt = Date.now();
          const [overhead, side] = await Promise.all([
            overheadCamera.stream.getFrame({ fresh: true, timeoutMs: 3_000 }),
            tipOnly
              ? Promise.resolve(undefined)
              : sideCamera.stream.getFrame({ fresh: true, timeoutMs: 3_000 }),
          ]);
          observationSignal.throwIfAborted();
          const stale = side
            ? Math.min(overhead.capturedAt, side.capturedAt) < startedAt
            : overhead.capturedAt < startedAt;
          if (
            stale ||
            (side &&
              Math.abs(overhead.capturedAt - side.capturedAt) >
                REFERENCE_FRAME_MAX_SKEW_MS)
          ) {
            if (landingCheck) checkCameras();
            throw new RobotArmError(
              'VISION_UNAVAILABLE',
              'The two cameras did not produce matching fresh frames.',
              409,
              landingCheck
                ? { referenceLandingFrame: 'unsynchronized' }
                : undefined,
            );
          }
          return { overhead, side, startedAt };
        };
        const correction = overheadCamera.getCorrection();
        const saved = source();
        if (!correction || !saved)
          throw new RobotArmError(
            'MAPPING_REQUIRED',
            'Check camera mapping before starting calibration',
            409,
          );
        const deadline = Date.now() + REFERENCE_INITIAL_MARKER_WAIT_MS;
        let frames = await capture();
        const readMarkers = async () => {
          for (;;) {
            try {
              return await overheadCamera.detectMarkersInSource(
                mapping.vision,
                mapping.layout,
                frames.overhead.jpeg,
              );
            } catch (error) {
              if (
                !(error instanceof RobotVisionError) ||
                error.code !== 'NO_SCREEN_DETECTED'
              )
                throw error;
              if (landingCheck) return undefined;
              if (!needsInitialMarkerFrame || Date.now() >= deadline)
                throw error;
              // The phone's paint acknowledgement can arrive before the
              // camera sees the pattern. Recheck while the arm is stationary.
              await delay(250, undefined, { signal: observationSignal });
              frames = await capture();
            }
          }
        };
        const markerReading = await readMarkers();
        const { overhead, side, startedAt } = frames;
        const overheadSize = cameraProbeImage(overhead);
        const sideSize = side && cameraProbeImage(side);
        const cameraFrames =
          overheadSize &&
          sideSize &&
          overhead.capture?.deviceId === overheadCamera.camera.id &&
          side?.capture?.deviceId === sideCamera.camera.id
            ? { overheadSize, sideSize }
            : undefined;
        if (
          !stereoChecked &&
          landingCheck &&
          markerReading &&
          side &&
          overheadSize &&
          sideSize
        ) {
          stereoChecked = true;
          void this.logStereoComparison({
            id,
            layout: mapping.layout,
            sideCameraId: sideCamera.camera.id,
            overhead,
            side,
            overheadSize,
            sideSize,
            signal: observationSignal,
          }).catch(() => {
            if (!observationSignal.aborted)
              debugStereo(`Stereo reference comparison unavailable for ${id}`);
          });
        }
        const trackOverheadTip = 'outline' in saved;
        const scaleX =
          (trackOverheadTip ? 1 : saved.widthMm) / (mapping.vision.width - 1);
        const scaleY =
          (trackOverheadTip ? 1 : saved.heightMm) / (mapping.vision.height - 1);
        const driftLimit = trackOverheadTip ? 0.025 : REFERENCE_SCREEN_DRIFT_MM;
        if (markerReading) {
          for (const marker of mapping.layout.markers) {
            const expected = project(mapping.webToImage, marker);
            const observed = project(markerReading.webToImage, marker);
            const drift = Math.hypot(
              (expected.x - observed.x) * scaleX,
              (expected.y - observed.y) * scaleY,
            );
            if (!Number.isFinite(drift) || drift > driftLimit)
              throw new RobotArmError(
                'CALIBRATION_MISMATCH',
                'The selected phone no longer matches its saved overhead mapping.',
                409,
              );
          }
        }
        if (markerReading) needsInitialMarkerFrame = false;
        const landingObservation: ReferenceObservation['landingCheck'] =
          landingCheck && { ...landingCheck, markers: [] };
        if (landingObservation) {
          const reference = source();
          if (reference && 'widthMm' in reference)
            landingObservation.screenMm = {
              widthMm: reference.widthMm,
              heightMm: reference.heightMm,
            };
        }
        if (landingObservation && markerReading) {
          // Marker detection returns page coordinates mapped into the corrected
          // view. Move the verified points back to the raw frame the model sees.
          const toSource = computeHomography(
            destinationCorners(
              mapping.vision.width,
              mapping.vision.height,
              correction.rotation,
            ),
            quadToArray(correction.points),
          );
          const observed = new Set(
            markerReading.accuracy.points.map(({ code }) => code),
          );
          const normalizePage = ({ x, y }: { x: number; y: number }) => ({
            x: (1000 * x) / mapping.layout.width,
            y: (1000 * y) / mapping.layout.height,
          });
          landingObservation.markers = mapping.layout.markers
            .filter(({ code }) => observed.has(code))
            .map((marker) => {
              const image = project(
                toSource,
                project(markerReading.webToImage, marker),
              );
              return {
                id: marker.code,
                page: normalizePage(marker),
                pageCorners:
                  calibrationMarkerBlackCorners(marker).map(normalizePage),
                overhead: {
                  x: (1000 * image.x) / correction.sourceWidth,
                  y: (1000 * image.y) / correction.sourceHeight,
                },
              };
            });
        }
        const clearanceLift =
          clearanceCheck?.detail &&
          clearanceCheck.liftedMm !== undefined &&
          beforeLiftSide &&
          side &&
          beforeLiftSide.capturedAt < side.capturedAt
            ? { side: beforeLiftSide, liftedMm: clearanceCheck.liftedMm }
            : undefined;
        const previous = clearanceCheck?.previousClearance;
        const clearanceReference =
          previous &&
          confirmedClearance?.overhead.capturedAt === previous.capturedAt &&
          overhead.capturedAt > previous.capturedAt
            ? { ...confirmedClearance, deltaZMm: previous.deltaZMm }
            : undefined;
        observationSignal.throwIfAborted();
        const captureMs = performance.now() - captureStarted;
        // Motion observations from this frame pair share one deadline.
        const remainingFrameMs =
          startedAt + REFERENCE_OBSERVATION_MAX_AGE_MS - Date.now();
        const expiredObservation = (modelTimedOut = false) =>
          new RobotArmError(
            'VISION_UNAVAILABLE',
            'Reference positioning waited too long for the next motion step. Retry with fresh camera frames.',
            409,
            {
              referenceObservationExpired: true,
              ...(modelTimedOut && { modelFailure: 'timeout' }),
            },
          );
        if (remainingFrameMs <= 0) throw expiredObservation();
        const frameTimeout = AbortSignal.timeout(remainingFrameMs);
        const observationExpired = () =>
          frameTimeout.aborted ||
          Date.now() - startedAt >= REFERENCE_OBSERVATION_MAX_AGE_MS;
        const assertObservationFresh = () => {
          if (observationExpired()) throw expiredObservation();
        };
        const hint = clearanceCheck?.probeTip?.hint;
        const verifyStarted = performance.now();
        const observed = await verifySide({
          overhead,
          side,
          targetOutline: correction.points,
          centered,
          trackOverheadTip,
          tipOnly,
          ...(hint && { overheadTipDetail: { hint } }),
          clearanceCheck,
          clearanceLift,
          clearanceReference,
          landingCheck: landingObservation,
          signal: AbortSignal.any([observationSignal, frameTimeout]),
        }).catch((error: unknown) => {
          observationSignal.throwIfAborted();
          if (
            frameTimeout.aborted &&
            (error === frameTimeout.reason ||
              (error instanceof Error && error.cause === frameTimeout.reason))
          )
            throw expiredObservation(true);
          throw error;
        });
        const verifyMs = performance.now() - verifyStarted;
        observationSignal.throwIfAborted();
        const checkObservation = () => {
          checkCameras();
          assertObservationFresh();
        };
        checkObservation();
        if (clearanceCheck && !clearanceCheck.detail) {
          beforeLiftSide = lastClearanceSide;
          lastClearanceSide = side;
        }
        if (
          clearanceCheck &&
          !clearanceReference &&
          side &&
          observed.travelClearance === 'clear' &&
          observed.overheadTip &&
          observed.sideTip
        )
          confirmedClearance = {
            overhead,
            side,
            ...(clearanceCheck.operatorConfirmedHeight && {
              operatorConfirmedHeight: true,
            }),
          };
        const markerFrames =
          clearanceCheck && cameraFrames && side
            ? { overhead, side, ...cameraFrames }
            : undefined;
        const readScreenMarkers =
          markerFrames && createScreenMarkerReader(markerFrames);
        const probeScreenMarkers: ReferenceInspection['probeScreenMarkers'] =
          markerFrames &&
          readScreenMarkers &&
          markerPage &&
          markerRequest &&
          sameLayoutGeometry(mapping.layout, markerPage.layout)
            ? async () => {
                const currentPage = () => {
                  observationSignal.throwIfAborted();
                  if (observationExpired()) return false;
                  checkCameras();
                  const current = this.service.markerObservation(markerRequest);
                  return (
                    current?.pageId === markerPage.pageId &&
                    current.browserInstanceId ===
                      markerPage.browserInstanceId &&
                    sameLayout(current.layout, markerPage.layout) &&
                    overheadCamera.isBindingCurrent(mapping.vision)
                  );
                };
                if (!currentPage()) return;
                const pair = await readScreenMarkers(
                  markerPage.layout,
                  correction,
                  AbortSignal.any([
                    observationSignal,
                    frameTimeout,
                    AbortSignal.timeout(SHADOW_MARKER_DECODE_TIMEOUT_MS),
                  ]),
                );
                if (!currentPage() || !pair) return;
                const contextKey = createHash('sha256')
                  .update(
                    semanticJson([
                      this.options.deviceId,
                      markerPage.pageId,
                      markerPage.browserInstanceId,
                      markerRequest,
                      markerPage.layout.revision,
                      mapping.vision.fingerprint,
                      markerPage.layout.width,
                      markerPage.layout.height,
                      markerPage.layout.topInset,
                      markerPage.layout.screen,
                      markerPage.layout.markers,
                      correction,
                      overheadCamera.camera.id,
                      sideCamera.camera.id,
                      cameraFrames,
                    ]),
                  )
                  .digest('hex');
                return {
                  contextKey,
                  overhead: probeMarkerView(
                    markerPage.layout,
                    pair.overhead,
                    markerFrames.overheadSize,
                    markerFrames.overhead.capturedAt,
                  ),
                  side: probeMarkerView(
                    markerPage.layout,
                    pair.side,
                    markerFrames.sideSize,
                    markerFrames.side.capturedAt,
                  ),
                };
              }
            : undefined;
        const stereoScreenCorners: ReferenceInspection['stereoScreenCorners'] =
          clearanceCheck?.probeTip && markerFrames
            ? async (model, layout, correction) => {
                observationSignal.throwIfAborted();
                if (observationExpired()) return;
                checkCameras();
                const screen = await observeStereoScreen({
                  ...markerFrames,
                  readMarkers: readScreenMarkers,
                  model,
                  layout,
                  correction,
                }).catch(() => undefined);
                observationSignal.throwIfAborted();
                if (observationExpired()) return;
                checkCameras();
                return screen?.corners;
              }
            : undefined;
        const readTips = options.readMarkerProbeTips;
        return {
          ...observed,
          ...(readTips &&
            clearanceReference &&
            side &&
            probeScreenMarkers && {
              readIndependentProbeTips: async (auditSignal: AbortSignal) => {
                const signal = AbortSignal.any([
                  auditSignal,
                  observationSignal,
                  frameTimeout,
                ]);
                signal.throwIfAborted();
                checkObservation();
                const tips = await readTips([overhead, side], signal);
                signal.throwIfAborted();
                checkObservation();
                if (
                  tips.overheadTip &&
                  tips.sideTip &&
                  (await probeScreenMarkers()) &&
                  !signal.aborted
                )
                  return { overhead: tips.overheadTip, side: tips.sideTip };
              },
            }),
          usedPreviousClearance: Boolean(clearanceReference),
          cameraFrames,
          probeScreenMarkers,
          stereoScreenCorners,
          ...(cameraFrames &&
            clearanceCheck &&
            observed.overheadTip &&
            observed.sideTip && {
              currentProbeTips: {
                overhead: observed.overheadTip,
                side: observed.sideTip,
                cameraFrames,
                probeScreenMarkers,
                check: checkObservation,
                ...(clearanceReference && { compared: true as const }),
              },
            }),
          ...(cameraFrames &&
            clearanceCheck &&
            !clearanceReference &&
            !clearanceCheck.operatorConfirmedHeight &&
            clearanceCheck.targetGlassGapMm === undefined &&
            observed.travelClearance === 'clear' &&
            observed.overheadTip &&
            observed.sideTip && { independentProbeFrame: true as const }),
          ...(clearanceCheck?.probeTip && {
            // Re-read geometry from the captured frame with its own budget.
            refineOverheadTip: async (hint: WebPoint) => {
              observationSignal.throwIfAborted();
              const timeout = AbortSignal.timeout(
                REFERENCE_PROBE_TIP_DETAIL_TIMEOUT_MS,
              );
              const refined = await verifySide({
                overhead,
                targetOutline: correction.points,
                centered,
                trackOverheadTip,
                tipOnly: true,
                overheadTipDetail: { hint, only: true },
                signal: AbortSignal.any([observationSignal, timeout]),
              }).catch(() => undefined);
              observationSignal.throwIfAborted();
              if (!timeout.aborted) return refined?.overheadTip;
            },
          }),
          timing: { captureMs, capturedAt: overhead.capturedAt, verifyMs },
          check: checkObservation,
        };
      },
      signal,
      batch,
      { ...options, sideCameraId: sideCamera.camera.id },
    );
  }
  private async logStereoComparison(args: {
    id: string;
    layout: CalibrationPageLayout;
    sideCameraId: string;
    overhead: CameraFrame;
    side: CameraFrame;
    overheadSize: NonNullable<ReturnType<typeof cameraProbeImage>>;
    sideSize: NonNullable<ReturnType<typeof cameraProbeImage>>;
    signal: AbortSignal;
  }) {
    const input = this.input;
    if (!input) return;
    const store = controllerRuntime(this.options.arm).profileStore;
    const probes = store.installationCameraProbes({
      robotProfileId: input.robotProfileId,
      toolProfileId: input.toolProfileId,
      cameraId: input.cameraId,
      sideCameraId: args.sideCameraId,
      overheadSize: args.overheadSize,
      sideSize: args.sideSize,
    });
    if (probes.length < 2) return;
    const anchor = probes[0].orientation;
    const matching = probes.filter(
      ({ orientation }) =>
        quaternionDistance(anchor, orientation) <= MAX_STEREO_PROBE_ANGLE_RAD,
    );
    if (matching.length < 2) return;
    const model = fitStereoCameraModel(
      matching.flatMap(({ samples }) => samples),
    );
    if (!model) {
      debugStereo(`Stereo camera fit rejected for ${args.id}`);
      return;
    }
    const screen = await observeStereoScreen({ ...args, model });
    if (!screen || args.signal.aborted) return;
    debugStereo(
      `Stereo reference comparison ${JSON.stringify({
        attemptId: args.id,
        screenId: this.options.deviceId,
        capturedAt: args.overhead.capturedAt,
        contactFrame: store.getTool(input.toolProfileId).contactFrame,
        planes: matching.length,
        inliers: model.inlierCount,
        holdoutError: {
          overhead: model.overhead.holdoutRmsError,
          side: model.side.holdoutRmsError,
        },
        ...screen,
      })}`,
    );
  }
  private reference?: {
    key: string;
    since: number;
    seen: number;
    layout: CalibrationPageUpdate['layout'];
    frame?: CameraFrame;
  };
  private readonly referenceFrame = () => {
    const ref = this.activeReference();
    if (ref?.frame) return { ...ref.frame, pageLayout: ref.layout };
  };
  private activeReference() {
    const ref = this.reference;
    if (
      ref &&
      controllerRuntime(this.options.arm).allowsOutlineFrame(
        ref.frame?.capturedAt ?? Date.now(),
      ) &&
      Date.now() - ref.seen < REFERENCE_REPORT_MAX_AGE_MS &&
      !this.service.phoneView().visibilityProbe &&
      this.service.phoneView().view !== 'waiting'
    )
      return ref;
  }
  private observePhone(update?: CalibrationPageUpdate) {
    const view = this.service.phoneView();
    // Older phone pages can still confirm the marker surface after paint.
    const shown =
      update?.view ?? (update?.markersPainted ? 'markers' : undefined);
    if (
      !update ||
      view.visibilityProbe ||
      view.view === 'waiting' ||
      shown !== view.view ||
      (shown === 'markers' &&
        (!update.markersPainted || update.markerRequest !== view.markerRequest))
    ) {
      this.reference = undefined;
      return;
    }
    const now = Date.now();
    const key = JSON.stringify([
      update.pageId,
      update.layout.revision,
      shown,
      update.markerRequest,
    ]);
    if (
      !this.reference ||
      this.reference.key !== key ||
      now - this.reference.seen >= REFERENCE_REPORT_MAX_AGE_MS
    )
      this.reference = { key, since: now, seen: now, layout: update.layout };
    const ref = this.reference;
    ref.seen = now;
    // Only use a frame bracketed by foreground reports from this display.
    const frame = this.options.camera.stream?.currentFrame;
    ref.frame = frame && frame.capturedAt > ref.since ? frame : undefined;
  }
  prepare(force = true): Promise<void> {
    if (this.preparing)
      return force ? this.preparing.then(() => this.prepare()) : this.preparing;
    this.preparing = this.prepareInput(force).finally(() => {
      this.preparing = undefined;
    });
    return this.preparing;
  }
  private async prepareInput(force: boolean): Promise<void> {
    const runtime = controllerRuntime(this.options.arm);
    const store = runtime.profileStore;
    const shared =
      (this.options.sharedTool || !this.input) &&
      store.sharedCalibrationTool(runtime.id, runtime.connectionIdentity);
    const prepared = shared && this.service.setup().selection;
    if (
      this.input &&
      !force &&
      (!shared ||
        (this.input.robotProfileId === shared.robotProfileId &&
          this.input.toolProfileId === shared.toolProfileId &&
          prepared &&
          prepared.robotProfileId === shared.robotProfileId &&
          prepared.toolProfileId === shared.toolProfileId))
    )
      return;
    if (!this.input) {
      const remembered = store.calibrationSetup(this.options.deviceId);
      const robot = remembered && store.getRobot(remembered.robotProfileId);
      if (
        remembered &&
        remembered.cameraId === this.options.camera.camera.id &&
        robot?.adapterId === runtime.id &&
        robot.connectionIdentity === runtime.connectionIdentity
      ) {
        const { deviceId: _deviceId, autoOutput, ...selection } = remembered;
        this.input = selection;
        this.autoOutput = autoOutput;
      }
      const saved = store.deviceBinding(this.options.deviceId);
      if (!this.input && saved) {
        const screen = store.getScreen(saved.screenProfileId);
        this.input = {
          robotProfileId: saved.robotProfileId,
          toolProfileId: saved.toolProfileId,
          cameraId: this.options.camera.camera.id,
          width: saved.vision.width,
          height: saved.vision.height,
          motion: screen,
        };
      }
      if (
        !this.input &&
        shared &&
        runtime.describeCapabilities().setupDefaults?.motion
      ) {
        const selection = {
          ...shared,
          cameraId: this.options.camera.camera.id,
          width: 720,
          height: 1280,
        };
        await this.service.prepare(selection);
        if (!this.input) {
          this.input = selection;
          this.autoOutput = true;
        }
        return;
      }
    }
    if (this.input) {
      if (this.input.cameraId !== this.options.camera.camera.id)
        throw new RobotArmError(
          'VISION_BINDING_CHANGED',
          'Calibration input references another camera',
        );
      const selection =
        this.options.sharedTool && shared
          ? { ...this.input, ...shared }
          : this.input;
      await this.service.prepare(selection);
      this.input = selection;
    }
  }
  /** Save measured setup without replacing an accepted Device binding. */
  async configure(
    input: {
      width?: number;
      height?: number;
      tool: Pick<
        ToolProfile,
        'offsetMm' | 'contactDirection' | 'payload' | 'contactFrame'
      >;
      motion?: AssistedCalibrationInput['motion'];
    },
    selectSharedTool = this.options.sharedTool,
  ) {
    this.editable();
    await this.prepare(false);
    // A fresh session needs an initial render size before the phone connects.
    const width = input?.width ?? this.input?.width ?? 720;
    const height = input?.height ?? this.input?.height ?? 1280;
    if (
      !input ||
      !input.tool ||
      (input.width === undefined) !== (input.height === undefined) ||
      ![width, height].every(
        (value) => Number.isInteger(value) && value >= 180 && value <= 4096,
      )
    )
      throw new RobotArmError(
        'INVALID_MAPPING',
        'Select a corrected output size between 180 and 4096 pixels',
        400,
      );
    const arm = controllerRuntime(this.options.arm);
    let robot = this.input
      ? arm.profileStore.getRobot(this.input.robotProfileId)
      : arm.profileStore
          .list()
          .robots.find(
            (entry) =>
              entry.adapterId === arm.id &&
              entry.connectionIdentity === arm.connectionIdentity,
          );
    if (
      robot &&
      (robot.adapterId !== arm.id ||
        robot.connectionIdentity !== arm.connectionIdentity)
    )
      robot = undefined;
    robot ??= await arm.putRobot({
      id: randomUUID(),
      name: arm.id,
      installation: this.options.deviceId,
      adapterId: arm.id,
      connectionIdentity: arm.connectionIdentity,
    });
    // Devices on this arm share a physical tool. Reuse an identical accepted
    // tool; changed measured geometry creates a draft and never mutates it.
    const geometryKey = (
      tool: Pick<
        ToolProfile,
        'offsetMm' | 'contactDirection' | 'payload' | 'contactFrame'
      >,
    ) =>
      semanticJson([
        tool.offsetMm,
        tool.contactDirection,
        tool.payload,
        tool.contactFrame,
      ]);
    const currentTool =
      this.input?.robotProfileId === robot.id
        ? arm.profileStore.getTool(this.input.toolProfileId)
        : undefined;
    const existing =
      (currentTool && geometryKey(currentTool) === geometryKey(input.tool)
        ? currentTool
        : undefined) ??
      arm.profileStore
        .list()
        .devices?.filter((binding) => binding.robotProfileId === robot.id)
        .map((binding) => arm.profileStore.getTool(binding.toolProfileId))
        .find((tool) => geometryKey(tool) === geometryKey(input.tool)) ??
      arm.profileStore
        .list()
        .tools.find((tool) => geometryKey(tool) === geometryKey(input.tool));
    const tool =
      existing ??
      (await arm.putTool({
        ...input.tool,
        id: randomUUID(),
        name: 'Touch tool',
      }));
    const selection: AssistedCalibrationInput = {
      robotProfileId: robot.id,
      toolProfileId: tool.id,
      cameraId: this.options.camera.camera.id,
      width,
      height,
      motion: input.motion ?? this.input?.motion,
    };
    await this.service.prepare(selection);
    const autoOutput =
      input.width === undefined && (!this.input || this.autoOutput);
    await arm.profileStore.saveCalibrationSetup(
      {
        ...selection,
        deviceId: this.options.deviceId,
        autoOutput,
      },
      selectSharedTool,
    );
    this.input = selection;
    this.autoOutput = autoOutput;
    return this.configuration();
  }
  async enable(syncPayload = false) {
    this.editable();
    await this.prepare(false);
    if (!this.input)
      throw new RobotArmError(
        'SETUP_REQUIRED',
        'Save tool configuration first',
        409,
      );
    const arm = controllerRuntime(this.options.arm);
    const tool = arm.profileStore.getTool(this.input.toolProfileId);
    const request = {
      robotProfileId: this.input.robotProfileId,
      toolProfileId: tool.id,
      toolRevision: tool.revision,
    };
    if (syncPayload) await arm.applySavedPayload(request);
    else await arm.lifecycle('enable', request);
    return this.configuration();
  }
  async recover() {
    this.editable();
    await this.options.arm.recover();
    return this.configuration();
  }
  private autoOutputSize() {
    const screen = this.service.setup().layout?.screen;
    if (!this.autoOutput || !screen) return undefined;
    const bounded = (n: number) => Math.min(4096, Math.max(180, Math.round(n)));
    return { width: bounded(screen.width), height: bounded(screen.height) };
  }

  previewPositions(
    teachingView = false,
    side?: SideScreenRegion & { cameraId: string },
  ) {
    const { arm, camera, deviceId } = this.options;
    if (!camera.getCorrection()) return;
    return calibrationPreviewPositions(
      controllerRuntime(arm),
      camera,
      deviceId,
      {
        selection: this.input,
        session: this.service.status(),
        teachingView,
        ...(side && { side }),
      },
    );
  }
  /** The same boundaries, seen by the current eye-level camera. */
  sidePreviewPositions(region: SideScreenRegion, cameraId: string) {
    return this.previewPositions(false, { ...region, cameraId });
  }
  async configuration(teachingView = false) {
    await this.prepare(false);
    const { camera, deviceId } = this.options;
    const arm = controllerRuntime(this.options.arm);
    const state = await arm.state(this.input?.toolProfileId);
    const correction = camera.getCorrection();
    const saved = arm.profileStore.deviceBinding(deviceId);
    const { selection, teaching, mapping } = this.service.setup();
    const cameraBoundaryTaught = teachingHasCameraBoundary(teaching);
    return {
      deviceId,
      capabilities: arm.describeCapabilities(),
      armState: state,
      input: this.input,
      installationTaught: Boolean(teaching),
      cameraBoundaryTaught,
      mappingReady: Boolean(mapping),
      correctionOutput: this.autoOutputSize(),
      // The exact rectangle the live corrected stream uses. Without a saved
      // setup size the UI otherwise falls back to the camera frame's aspect.
      perspectiveTarget: camera.getRectifiedPreviewTarget(),
      output: selection
        ? {
            cameraId: selection.cameraId,
            width: selection.width,
            height: selection.height,
          }
        : undefined,
      camera: {
        ...camera.camera,
        online: camera.stream.getInfo().state === 'running',
        profileKey: correction ? camera.camera.id : undefined,
      },
      correction,
      previewPositions: correction && this.previewPositions(teachingView),
      perspectiveValidity: camera.getPerspectiveValidity(),
      correctionKey:
        correction && selection
          ? (
              await camera.binding({
                cameraId: camera.camera.id,
                width: selection.width,
                height: selection.height,
              })
            ).fingerprint
          : undefined,
      result:
        saved &&
        (!this.options.sharedTool ||
          (saved.robotProfileId === this.input?.robotProfileId &&
            saved.toolProfileId === this.input?.toolProfileId))
          ? arm.profileStore.getCalibration(saved.calibrationProfileId)
          : undefined,
      editable: this.isEditable(),
      measuredSetup: this.input
        ? {
            width: this.input.width,
            height: this.input.height,
            tool: arm.profileStore.getTool(this.input.toolProfileId),
          }
        : undefined,
      ready: Boolean(
        this.input &&
          state.state.connected &&
          state.state.enabled &&
          ['applied', 'not-required'].includes(
            state.payloadApplication?.status ?? 'unknown',
          ) &&
          !state.recoveryRequired &&
          !state.softwarePaused,
      ),
    };
  }
  private isEditable() {
    const state = this.service.status();
    return (
      !state ||
      ['ready', 'completed', 'cancelled', 'interrupted'].includes(state.stage)
    );
  }
  private editable() {
    if (!this.isEditable())
      throw new RobotArmError(
        'BUSY',
        'Finish or cancel calibration before changing the camera correction',
        409,
      );
  }
  private async saveCorrection(
    correction: CameraCorrection,
    allowMismatch = false,
    output?: { width: number; height: number },
    assertCurrent?: () => void,
    options: { preserveImaging?: boolean } = {},
  ) {
    const validity = await this.options.camera.checkCorrection(
      correction,
      undefined,
      allowMismatch,
      this.activeReference()?.layout,
    );
    this.editable();
    assertCurrent?.();
    if (output)
      await this.options.camera.setPerspective(
        correction,
        {
          ...output,
          rotation: correction.rotation,
        },
        options,
      );
    else await this.options.camera.setCorrection(correction, options);
    const size = this.autoOutputSize();
    if (size && this.input) {
      const selection = { ...this.input, ...size };
      await this.service.prepare(selection);
      await controllerRuntime(
        this.options.arm,
      ).profileStore.saveCalibrationSetup({
        ...selection,
        deviceId: this.options.deviceId,
        autoOutput: this.autoOutput,
      });
      this.input = selection;
    }
    return validity;
  }

  get deviceId() {
    return this.options.deviceId;
  }
  get cameraId() {
    return this.options.camera.camera.id;
  }
  async clearAppliedCorrection() {
    this.editable();
    await this.service.clearMapping();
    await this.options.camera.clearCorrection();
  }
  async applyMarkerCorrection(
    correction: CameraCorrection,
    allowMismatch = false,
    output?: { width: number; height: number },
    assertCurrent?: () => void,
    /** The frame whose markers produced the correction, when still available. */
    sourceFrame?: Buffer,
  ) {
    this.editable();
    const validity = await this.saveCorrection(
      correction,
      allowMismatch,
      output,
      assertCurrent,
      { preserveImaging: true },
    );
    if (validity?.state === 'invalid') {
      await this.service.clearMapping();
      return 'The screen outline does not match the camera view. Recalibrate before moving.';
    }
    if (this.input) {
      try {
        await this.service.mapSetup(undefined, {
          reuseVisibleMarkers: true,
          deferImagingCalibration: true,
          ...(sourceFrame ? { sourceFrame } : {}),
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
  }
  private alignmentTask?: Promise<void>;
  alignForBatch(
    signal: AbortSignal,
    fast = false,
    { reuseAppliedPerspective = false } = {},
  ) {
    if (this.alignmentTask) return this.alignmentTask;
    const abort = new AbortController();
    this.alignment = abort;
    const task = this.alignScreen(
      AbortSignal.any([signal, abort.signal]),
      fast,
      reuseAppliedPerspective,
    );
    this.alignmentTask = task.finally(() => {
      this.alignmentTask = undefined;
      this.alignment = undefined;
    });
    return this.alignmentTask;
  }
  private alignment?: AbortController;
  private async alignScreen(
    signal: AbortSignal,
    fast: boolean,
    reuseAppliedPerspective: boolean,
  ) {
    this.editable();
    const session = this.service.status();
    if (
      (session?.stage === 'interrupted' && session.samples > 0) ||
      (session?.stage === 'ready' &&
        (session.referencePosition || session.safePosition))
    )
      throw new RobotArmError(
        'BUSY',
        'Resume or cancel the current calibration first',
        409,
      );
    const camera = this.options.camera;
    if (reuseAppliedPerspective && camera.getCorrection()) {
      try {
        await this.service.mapSetup(undefined, {
          reuseAppliedPerspective,
          signal,
        });
        signal.throwIfAborted();
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (
          !(error instanceof RobotVisionError) ||
          !['NO_SCREEN_DETECTED', 'CALIBRATION_MISMATCH'].includes(error.code)
        )
          throw error;
        // Require a successful raw marker scan before replacing the perspective.
      }
    }
    let request = this.service.requestMarkerDisplay();
    let accepted = false;
    try {
      for (let attempt = 1; ; attempt++) {
        let deadline = Date.now() + 12000;
        let observed = this.service.markerObservation(request);
        while (!observed) {
          // The operator may need time to enter fullscreen or reopen the iOS home screen app.
          if (!this.service.setup().phoneConnected)
            deadline = Date.now() + 12000;
          if (Date.now() >= deadline)
            throw new RobotArmError(
              'PAGE_CHANGED',
              'The phone did not report visible screen markers. Keep the paired page in the foreground.',
              409,
            );
          await delay(80, undefined, { signal });
          observed = this.service.markerObservation(request);
        }
        const { pageId, browserInstanceId, layout } = observed;
        const check = () => {
          signal.throwIfAborted();
          this.editable();
          const current = this.service.markerObservation(request);
          if (
            current?.pageId !== pageId ||
            current.browserInstanceId !== browserInstanceId ||
            !sameLayout(layout, current.layout)
          )
            throw new RobotArmError(
              'PAGE_CHANGED',
              'The phone display changed during marker detection',
              409,
            );
        };
        const output = this.autoOutputSize() ?? this.input ?? layout.screen;
        let correction: CameraCorrection;
        const recognize = async (
          rawFrame: () => Promise<Buffer>,
          useBoundedFrame = false,
        ) => {
          const result = await recognizeScreenMarkers(() => {
            check();
            return rawFrame();
          }, layout);
          check();
          // Check the candidate in the corrected image before replacing the saved corners.
          const frame = await camera.correctedFrame(
            result.correction,
            output,
            useBoundedFrame ? await rawFrame() : undefined,
          );
          await camera.detectMarkers(frame, layout.markers);
          check();
          return result.correction;
        };
        try {
          correction = await camera.withMarkerImaging(async () => {
            check();
            const readyAt = Date.now();
            const captureAt = readyAt + 3000;
            this.service.setMarkerCapture({ request, attempt, captureAt });
            const stream = fast ? camera.stream : undefined;
            const early = stream
              ? await recognize(async () => {
                  const remaining = readyAt + 1000 - Date.now();
                  if (remaining <= 0)
                    throw new RobotArmError(
                      'VISION_UNAVAILABLE',
                      'Early marker capture timed out',
                    );
                  // Keep a stalled stream from blocking the fixed-delay retry.
                  const frame = await Promise.race([
                    stream.getFrame({ fresh: true, timeoutMs: remaining }),
                    delay(remaining, undefined, { ref: false }).then(() => {
                      throw new RobotArmError(
                        'VISION_UNAVAILABLE',
                        'Early marker capture timed out',
                      );
                    }),
                  ]);
                  check();
                  if (frame.capturedAt <= readyAt)
                    throw new RobotArmError(
                      'VISION_UNAVAILABLE',
                      'Camera frame predates marker capture',
                    );
                  return frame.jpeg;
                }, true).catch(() => {
                  check();
                  return undefined;
                })
              : undefined;
            if (early) return early;
            await delay(Math.max(0, captureAt - Date.now()), undefined, {
              signal,
            });
            return recognize(() => camera.rawFrame());
          });
        } catch (error) {
          signal.throwIfAborted();
          const current = this.service.markerObservation(request);
          if (
            !current ||
            current.pageId !== pageId ||
            current.browserInstanceId !== browserInstanceId ||
            !sameLayout(layout, current.layout)
          ) {
            // Discard the whole batch when the phone leaves fullscreen or is reopened.
            request = this.service.requestMarkerDisplay();
            attempt = 0;
            continue;
          }
          if (
            attempt >= MARKER_CAPTURE_ATTEMPTS ||
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            !['CALIBRATION_MISMATCH', 'NO_SCREEN_DETECTED'].includes(
              String(error.code),
            )
          )
            throw error;
          check();
          request = this.service.requestMarkerDisplay(true);
          continue;
        }
        if (
          !reuseAppliedPerspective ||
          semanticJson(correction) !== semanticJson(camera.getCorrection())
        )
          await this.saveCorrection(correction, false, undefined, check);
        if (this.input)
          await this.service.mapSetup(undefined, {
            reuseAppliedPerspective,
            signal,
          });
        check();
        accepted = true;
        return;
      }
    } finally {
      this.service.setMarkerCapture();
      this.service.finishMarkerDisplay(request, accepted);
    }
  }
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    assertAssistedWrite?: () => void,
  ): Promise<boolean> {
    if (
      req.method === 'GET' &&
      new URL(req.url ?? '/', 'http://localhost').pathname ===
        `${this.basePath}/assisted-calibration/events`
    ) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      this.streams.add(res);
      let last: string | undefined;
      let publishTimer: ReturnType<typeof setTimeout> | undefined;
      const publish = () => {
        if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
        try {
          const data = JSON.stringify({
            session: this.service.status(),
            phone: this.service.phoneStatus(),
            setup: this.service.setup(),
          });
          if (data !== last) {
            res.write(`data: ${data}\n\n`);
            last = data;
          }
        } catch {
          res.destroy();
        }
      };
      // Phone observations can arrive much faster than the browser needs a
      // full snapshot. Keep cloning and serialization out of that path.
      const schedulePublish = () => {
        if (publishTimer) return;
        publishTimer = setTimeout(() => {
          publishTimer = undefined;
          publish();
        }, CALIBRATION_EVENT_INTERVAL_MS);
      };
      const unsubscribe = this.service.subscribe(schedulePublish);
      const heartbeat = setInterval(() => {
        if (!res.writableNeedDrain) res.write(': heartbeat\n\n');
      }, 15000);
      res.on('drain', schedulePublish);
      res.once('close', () => {
        unsubscribe();
        clearInterval(heartbeat);
        clearTimeout(publishTimer);
        this.streams.delete(res);
      });
      publish();
      return true;
    }
    if (await this.control(req, res, assertAssistedWrite)) return true;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith(`${this.basePath}/`)) return false;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(value));
    };
    const relative = path.slice(this.basePath.length);
    try {
      if (relative === '/installation-teaching' && req.method === 'POST') {
        await this.prepare(false);
        if (!this.input)
          throw new RobotArmError(
            'SETUP_REQUIRED',
            'Save tool configuration first',
            409,
          );
        const runtime = controllerRuntime(this.options.arm);
        const input = await readJson(req);
        const binding = {
          ...this.input,
          screenProfileId: this.options.deviceId,
        };
        switch (input.action) {
          case 'read':
            send(
              200,
              runtime.profileStore.installationTeaching(binding) ?? null,
            );
            break;
          case 'draft':
            send(200, runtime.installationTeachingDraft(binding));
            break;
          case 'state':
            send(200, await runtime.state(binding.toolProfileId));
            break;
          case 'capture':
            send(
              200,
              await runtime.captureInstallationPoint(
                binding,
                input.point,
                Boolean(await this.options.allowManualCameraBoundary?.()),
              ),
            );
            break;
          case 'save':
            send(
              200,
              await runtime.teachInstallation(
                {
                  binding,
                  draftId: input.draftId,
                  corridorConfirmed: input.corridorConfirmed,
                  safeStartOnly: input.safeStartOnly === true,
                },
                Boolean(await this.options.allowManualCameraBoundary?.()),
              ),
            );
            break;
          case 'enter-drag':
            if (!(await runtime.state(binding.toolProfileId)).state.enabled)
              await this.enable();
            await runtime.enterDragMode(binding);
            send(200, {});
            break;
          case 'exit-drag':
            await runtime.exitDragMode(
              Boolean(await this.options.allowManualCameraBoundary?.()),
            );
            send(200, {});
            break;
          case 'position':
            runtime.assertStopRevision(input.stopRevision);
            if (
              runtime.profileStore.installationTeaching(binding)?.id !==
              input.teachingId
            )
              throw new RobotArmError(
                'STALE_CONTEXT',
                'Installation teaching changed',
                409,
              );
            if (input.confirmed !== true)
              throw new RobotArmError(
                'CONFIRMATION_REQUIRED',
                'Confirm before returning to a taught position',
                409,
              );
            await runtime.positionInstallationPoint(binding, input.point);
            send(200, {});
            break;
          default:
            throw new RobotArmError(
              'INVALID_COMMAND',
              'Unknown teaching command',
            );
        }
      } else if (relative === '/configuration' && req.method === 'GET')
        send(200, await this.configuration(url.searchParams.has('teaching')));
      else if (relative === '/configuration' && req.method === 'POST')
        send(200, await this.configure(await readJson(req)));
      else if (
        (relative === '/enable' || relative === '/payload') &&
        req.method === 'POST'
      ) {
        const input = await readJson(req);
        if (input.confirmed !== true)
          throw new RobotArmError(
            'CONFIRMATION_REQUIRED',
            'Confirm enabling the arm or applying its saved tool payload',
            400,
          );
        send(200, await this.enable(relative === '/payload'));
      } else if (relative === '/recover' && req.method === 'POST') {
        send(200, await this.recover());
      } else if (relative === '/camera/validity' && req.method === 'GET') {
        if (!SCREEN_DRIFT_DETECTION_ENABLED) {
          send(200, { skipped: 'disabled' });
          return true;
        }
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once('close', cancel);
        try {
          const check = this.activeReference()
            ? await this.options.camera.checkPerspective({
                signal: abort.signal,
              })
            : undefined;
          send(200, {
            ...(check ?? { skipped: 'reference-page-unavailable' }),
            summary: this.options.camera.getPerspectiveValidity(),
          });
        } finally {
          res.off('close', cancel);
        }
      } else if (relative === '/camera/frame' && req.method === 'GET') {
        const jpeg = await this.options.camera.rawFrame();
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
        });
        res.end(jpeg);
      } else if (relative === '/camera/preview' && req.method === 'GET') {
        const stream = this.options.camera.stream;
        if (!['starting', 'running'].includes(stream.getInfo().state))
          throw new RobotArmError(
            'VISION_UNAVAILABLE',
            'Camera is not running',
          );
        // Re-renders open a new multipart response for the same UI slot. Retire
        // that slot's previous response and keep at most two slots per tab so
        // previews cannot exhaust the browser's connection pool.
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const client = query.get('client');
        const viewer = query.get('viewer') ?? 'preview';
        if (client) {
          const key = `${client}\u0000${viewer}`;
          const previous = this.previews.get(key);
          if (previous && previous !== res) retirePreviewResponse(previous);
          this.previews.set(key, res);
          const prefix = `${client}\u0000`;
          const keys = [...this.previews.keys()].filter((candidate) =>
            candidate.startsWith(prefix),
          );
          while (keys.length > 2) {
            const oldest = keys.shift()!;
            const response = this.previews.get(oldest);
            this.previews.delete(oldest);
            if (response) retirePreviewResponse(response);
          }
          res.once('close', () => {
            if (this.previews.get(key) === res) this.previews.delete(key);
          });
        }
        res.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
          'Cache-Control': 'no-store',
          Connection: 'close',
        });
        let blocked = false;
        const frame = ({ jpeg }: { jpeg: Buffer }) => {
          if (blocked || res.destroyed) return;
          blocked = !res.write(
            Buffer.concat([
              Buffer.from(
                `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
              ),
              jpeg,
              Buffer.from('\r\n'),
            ]),
          );
        };
        const end = () => res.end();
        res.on('drain', () => {
          blocked = false;
        });
        stream.on('frame', frame);
        stream.once('stopped', end);
        stream.once('failed', end);
        res.once('close', () => {
          stream.off('frame', frame);
          stream.off('stopped', end);
          stream.off('failed', end);
        });
      } else if (
        (relative === '/camera/markers' || relative === '/camera/detect') &&
        req.method === 'POST'
      ) {
        this.editable();
        const setup = this.service.setup();
        const layout = setup.layout;
        if (!layout || !setup.phoneConnected)
          throw new RobotArmError('INVALID_MAPPING', 'Connect Phone', 409);
        const camera = this.options.camera;
        const result = await camera.withMarkerImaging(() =>
          captureScreenMarkers(() => camera.rawFrame(), layout),
        );
        const current = this.service.setup();
        this.editable();
        if (
          !current.phoneConnected ||
          !current.layout ||
          !sameLayout(current.layout, layout)
        )
          throw new RobotArmError(
            'INVALID_MAPPING',
            'The phone page changed during marker detection',
            409,
          );
        send(
          200,
          relative === '/camera/detect'
            ? {
                ...result.correction,
                frameDataUrl: `data:image/jpeg;base64,${result.jpeg}`,
              }
            : result.correction,
        );
      } else if (relative === '/camera/align' && req.method === 'POST') {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once('close', cancel);
        try {
          await this.alignForBatch(abort.signal);
          send(200, await this.configuration());
        } finally {
          res.off('close', cancel);
        }
      } else if (relative === '/camera/check' && req.method === 'POST') {
        const correction = await readJson(req);
        const setup = this.service.setup();
        const output = this.autoOutputSize() ?? setup.selection;
        if (!output || !setup.phoneConnected || !setup.layout)
          throw new RobotArmError('INVALID_MAPPING', 'Connect Phone', 409);
        const frame = await this.options.camera.correctedFrame(
          correction,
          output,
        );
        const { accuracy } = await this.options.camera.detectMarkers(
          frame,
          setup.layout.markers,
        );
        send(200, { ok: true, accuracy });
      } else if (relative === '/camera/correction' && req.method === 'POST') {
        this.editable();
        const input = await readJson(req);
        this.editable();
        if (!this.service.setup().phoneConnected)
          throw new RobotArmError(
            'PHONE_UNAVAILABLE',
            'Enter the required phone display mode first',
            409,
          );
        await this.saveCorrection(input, false, undefined, undefined, {
          preserveImaging: true,
        });
        await this.service.rebindCameraMapping();
        send(200, await this.configuration());
      } else if (relative === '/camera/correction' && req.method === 'DELETE') {
        // Clearing keeps the screen, its page link and its saved size; the
        // camera simply stops applying the perspective to that screen. Drop the
        // page mapping first: a busy calibration must fail before anything is
        // released.
        await this.clearAppliedCorrection();
        send(200, await this.configuration());
      } else send(404, { error: '404 Not Found' });
    } catch (error) {
      if (!res.headersSent)
        send(error instanceof RobotArmError ? error.status : 500, {
          error: error instanceof Error ? error.message : String(error),
          ...(relative === '/camera/validity'
            ? { summary: this.options.camera.getPerspectiveValidity() }
            : {}),
        });
      else res.destroy();
    }
    return true;
  }
  /** Serve this only behind the host's per-session phone access token. No arm commands are exposed here. */
  async handlePhone(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    try {
      if (
        (path === '/phone-calibration' || path === '/phone-calibration/') &&
        req.method === 'GET'
      ) {
        const pageId = this.service.openPhonePage();
        if (req.headers.accept === 'application/json') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(
            JSON.stringify({
              pageId,
              markers: phoneMarkerElements(this.options.markerCodes),
            }),
          );
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(calibrationPhonePage(pageId, this.options.markerCodes));
      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (error) {
      res.writeHead(error instanceof RobotArmError ? error.status : 400, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  async close() {
    if (this.options.camera.referenceFrame === this.referenceFrame)
      this.options.camera.referenceFrame = undefined;
    this.reference = undefined;
    this.alignment?.abort();
    this.phoneSocket.close();
    for (const res of this.streams) res.end();
    await this.service.stop();
  }
}
async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 65536)
      throw new RobotArmError('INVALID_REQUEST', 'Request too large', 413);
    chunks.push(bytes);
  }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new Error();
    return result;
  } catch {
    throw new RobotArmError('INVALID_REQUEST', 'Expected JSON object', 400);
  }
}
