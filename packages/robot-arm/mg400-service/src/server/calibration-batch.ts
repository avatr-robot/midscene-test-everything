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
  fitCameraPositionFromScreenProbes,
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
import { controllerRuntime } from '@midscene/arm-kit/internal/controller-runtime';
import { contactPoint, flangePose } from '@midscene/arm-kit/internal/domain';
import {
  CALIBRATION_MARKERS,
  type CalibrationBatchPlan,
  type CalibrationBatchSamplingMode,
  type CalibrationBatchState,
  type CalibrationBoundaryPreview,
  type CalibrationProbeMarkerCoverage,
  type CalibrationProbeStartCheck,
  type CalibrationReferenceGuidance,
  type CalibrationVisionRecovery,
  type ReferenceObservationDebug,
  type WorkstationScreenState,
} from '@midscene/robotics-shared/assisted-contracts';
import { readCalibrationMarkerCorners } from '@midscene/robotics-vision/camera/calibration-markers';
import {
  CalibrationRecoveryMemory,
  createCalibrationRecoveryAdvisor,
} from './calibration-recovery.js';
import type { PlaygroundDevices } from './devices.js';
import { modelFailure } from './model-failure.js';
import type { ReferenceLandingSession } from './reference-landing.js';
import {
  logReferenceModelTrace,
  logReferenceObservation,
} from './reference-model-log.js';
import {
  markerProbeTipReader,
  readProbeStartTips,
  verifyReferenceObservation,
} from './reference-observation.js';
import {
  type ViewpointModelConfig,
  type VisionTrace,
  classifyCameraViewpoints,
  requireViewpointModel,
} from './viewpoint-classifier.js';

const terminal = (status: string) => ['completed', 'skipped'].includes(status);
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
  private referenceCameraWitnesses?: {
    batchId: string;
    samples: ReferenceCameraWitness[];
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
    if (this.sharedParkingDebug)
      snapshot.sharedParkingDebug = structuredClone(this.sharedParkingDebug);
    if (snapshot.status === 'running' && this.automaticSharedParking)
      snapshot.automaticSharedParking = true;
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
    this.state!.revision++;
    const snapshot = structuredClone(this.state!);
    this.writes = this.writes.then(() =>
      this.runtime.profileStore.saveCalibrationBatch(snapshot),
    );
    return this.writes;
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
  private async assertResumeContext() {
    this.assertNoScreenCalibration();
    const state = this.state!;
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
    await this.refineInstallationEnvelope(
      state.cameraId!,
      selection,
      estimates,
      () => this.check(signal),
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
    const parked = await this.runtime.parkScreenGroup(
      source,
      source.id,
      {
        obstacles,
        estimatedObstacles,
        complete: obstacles.length === otherScreens.length,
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
      },
    );
    return { parked, profiles, source, guard };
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
  private async overheadBoundaryLensPositions(
    envelope: InstallationEnvelope,
    entries: ReturnType<CalibrationBatch['entries']>,
  ) {
    const planeZmm = envelope.probe?.planeZmm;
    const sideCameraId = envelope.cameras.find(
      ({ role }) => role === 'side',
    )?.cameraId;
    if (planeZmm === undefined || !sideCameraId || entries.length < 2)
      return null;

    const groups: CameraProjectionObservation[][] = [];
    let frame: { width: number; height: number } | undefined;
    for (const { target, calibration, screen } of entries) {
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
      )
        return null;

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
      frame ??= {
        width: correction.sourceWidth,
        height: correction.sourceHeight,
      };
    }
    if (!frame) return null;

    const side = await this.devices.dualCameraScreens.sideCamera(
      envelope.cameraId,
    );
    if (!side) return;
    if (side.id !== sideCameraId) return null;
    const overheadFrame = this.devices.entries.get(entries[0].target.id)?.camera
      .stream.currentFrame;
    const sideFrame =
      this.devices.entries.get(sideCameraId)?.camera.stream.currentFrame;
    if (!overheadFrame?.capture || !sideFrame?.capture) return;
    const overheadSize = cameraProbeImage(overheadFrame);
    const sideSize = cameraProbeImage(sideFrame);
    if (
      !overheadSize ||
      !sideSize ||
      overheadFrame.capture.deviceId !== envelope.cameraId ||
      sideFrame.capture.deviceId !== sideCameraId ||
      overheadSize.width !== frame.width ||
      overheadSize.height !== frame.height
    )
      return null;
    const probe = this.runtime.profileStore
      .installationCameraProbes({
        robotProfileId: envelope.robotProfileId,
        toolProfileId: envelope.toolProfileId,
        cameraId: envelope.cameraId,
        sideCameraId,
        overheadSize,
        sideSize,
      })
      .find(({ planeZmm: saved }) => probePlaneMatchesHeight(planeZmm, saved));
    if (!probe) return null;

    const samples = probe.samples.map(({ tip, overhead }) => ({
      tip,
      pixel: overhead,
    }));
    const positions = fitCameraPositionFromScreenProbes(samples, groups);
    const highestCorner = Math.max(...groups.flat().map(({ tip }) => tip.z));
    if (!positions?.every(({ z }) => z > highestCorner)) return null;
    const witnesses = this.referenceCameraWitnesses;
    if (!witnesses || witnesses.batchId !== this.state?.id) return positions;
    const frames = semanticJson({ overheadSize, sideSize });
    const extra = witnesses.samples.flatMap((observation) =>
      observation.envelopeId === envelope.id &&
      observation.sideCameraId === sideCameraId &&
      semanticJson(observation.frames) === frames
        ? [{ tip: observation.sample.tip, pixel: observation.sample.overhead }]
        : [],
    );
    if (!extra.length) return positions;
    const extended = fitCameraPositionFromScreenProbes(
      [...samples, ...extra],
      groups,
    );
    return extended?.every(({ z }) => z > highestCorner)
      ? [...positions, ...extended]
      : positions;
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
    const lensPositions = await this.overheadBoundaryLensPositions(
      envelope,
      entries,
    );
    const hadVerifiedDirection = envelope.boundaries.some(
      ({ source }) => source === 'derived-camera-position',
    );
    if (lensPositions === undefined && hadVerifiedDirection) return;
    const refined = refineEnvelopeWithQuads({
      envelope,
      quads,
      cameraPositions: new Map([[cameraId, lensPositions ?? []]]),
    });
    if (
      !refined ||
      (envelope.fidelity === refined.fidelity &&
        envelope.fingerprint === refined.fingerprint)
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
    await store.saveInstallationEnvelope(refined, undefined, () => {
      check?.();
      const current = store.installationEnvelope(scope);
      const currentEntries = this.entries(cameraId);
      if (
        current?.id !== envelope.id ||
        current.fingerprint !== envelope.fingerprint ||
        (changesVerifiedBoundary &&
          this.runtime.current()?.status === 'running') ||
        currentEntries.length !== entries.length ||
        entries.some(({ target, calibration }, index) => {
          const next = currentEntries[index];
          return (
            next.target.id !== target.id ||
            next.calibration?.id !== calibration?.id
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
  ): Promise<CalibrationBatchPlan> {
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
    const teaching = await this.ensureInstallationTeaching(
      cameraId,
      input,
      estimates,
    );
    /*
     * Once the screens have measured geometry, replace the probe-stage
     * standoff with the real group and recheck the camera side using the
     * measured screens and the saved probe.
     */
    await this.refineInstallationEnvelope(cameraId, input, estimates);
    if (!entries.length)
      throw new RobotArmError(
        'MAPPING_REQUIRED',
        'Apply the screen perspective results first',
        409,
      );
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
      (e) => e.target.id === teaching.referenceDeviceId && !e.calibration,
    );
    const first = selected >= 0 ? selected : current >= 0 ? current : reference;
    if (first > 0) entries.unshift(...entries.splice(first, 1));
    const version = createHash('sha256')
      .update(
        semanticJson([
          cameraId,
          teaching.id,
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
    return {
      cameraId,
      version,
      envelopeFingerprint:
        this.runtime.profileStore.installationEnvelope(input)?.fingerprint,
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
      screens: entries.map((e, index) => {
        const quad =
          e.calibration && e.screen && calibrationQuad(e.calibration, e.screen);
        const expected = quad
          ? quadCenter(quad)
          : estimates.get(e.target.id)?.center;
        return {
          screenId: e.target.id,
          name: e.target.name,
          calibrated: Boolean(e.calibration),
          ...(e.cameraMappingChanged ? { cameraMappingChanged: true } : {}),
          startsHere: Boolean(index === 0 && quad && insideQuad(tip, quad, 0)),
          expectedCenterMm: expected,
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
      const { samplingMode = 'standard' } = input;
      if (samplingMode !== 'standard' && samplingMode !== 'slide')
        throw new RobotArmError('INVALID_ARGUMENT', 'Unknown sampling mode');
      if (input.drawLogo !== undefined && typeof input.drawLogo !== 'boolean')
        throw new RobotArmError(
          'INVALID_ARGUMENT',
          'drawLogo must be a boolean',
        );
      this.assertNoScreenCalibration();
      const plan = await this.plan(input.cameraId, input.firstScreenId);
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
      if (
        (referenceBackupModel && !referenceModel) ||
        (input.startWithBackup && !referenceBackupModel)
      )
        throw new RobotArmError(
          'INVALID_ARGUMENT',
          'Set up the primary and backup vision models before starting.',
          409,
        );
      if (referenceModel) {
        if (!(await this.devices.dualCameraScreens.sideCamera(input.cameraId)))
          throw new RobotArmError(
            'VISION_UNAVAILABLE',
            'Set the screen camera to Overhead and assign exactly one Eye-level camera.',
            409,
          );
      }
      await this.runtime.assertCalibrationMotionReady(selected.toolProfileId);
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
      this.state = {
        id: randomUUID(),
        revision: 0,
        cameraId: input.cameraId,
        robotProfileId: selected.robotProfileId,
        toolProfileId: selected.toolProfileId,
        status: 'running',
        currentIndex: 0,
        samplingMode,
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
        })),
      };
      await this.update(() => {});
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
        'Refresh the screen selection before checking the probe start.',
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
        'Refresh the eye-level preview before checking the probe start.',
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
    return {
      capturedAt,
      ...(observation.tips ?? { overheadTip: null, sideTip: null }),
      ...(observation.error && { tipError: observation.error.message }),
      ...(coverage && { markerCoverage: coverage }),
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
  ) {
    this.assertLaunchCurrent(revision);
    const state = this.state!;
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
            this.check(signal);
            if (state.contextVersion !== this.contextVersion(state.cameraId!))
              throw new RobotArmError(
                'STALE_CONTEXT',
                'Review the calibration plan again before starting.',
                409,
              );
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
            const last = await this.run(signal, mode === 'manual');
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
    if (!teaching)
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
      teaching.referencePose,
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
    const source =
      saved ??
      (estimated || {
        outline: pageOrderedQuad(correction.points, correction.rotation).map(
          ({ x, y }) => ({
            x: (1000 * x) / correction.sourceWidth,
            y: (1000 * y) / correction.sourceHeight,
          }),
        ),
      });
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
    const owner = `batch-reference:${state.id}:${attemptId}`;
    const side = await this.devices.cameras.acquire(sideId, owner);
    const bootstrap = !saved && !estimated;
    let modelRequestCount = 0;
    let visionReadSucceeded = false;
    const landingSession: ReferenceLandingSession = {};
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
      const updateDebug = !observation.overheadTipDetail?.only;
      const deadline = guidance.visionRecovery?.deadlineAt;
      const remaining =
        deadline === undefined ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0)
        throw modelFailure(new Error('Vision recovery timed out.'));
      const budget =
        remaining === undefined ? undefined : AbortSignal.timeout(remaining);
      const modelObservation = budget
        ? {
            ...observation,
            signal: AbortSignal.any([observation.signal, budget]),
          }
        : observation;
      let requestedModel = false;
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
            model,
            observed.region,
            fetch,
            (trace) => this.logReferenceModel(deviceId, trace),
            landingSession,
            () => {
              modelRequestCount++;
              requestedModel = true;
            },
          ),
        );
        budget?.throwIfAborted();
        if (updateDebug) {
          visionReadSucceeded = requestedModel;
          await this.recordReferenceDebug(guidance, outcome.debug, observation);
        }
        return outcome;
      } catch (error) {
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
          onVisionFailure: recoverVision,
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
            const { samples } = this.referenceCameraWitnesses;
            samples.push(witness);
            if (samples.length > 16) samples.shift();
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
          readMarkerProbeTips: (frames, tipSignal) =>
            markerProbeTipReader(model, () => {
              modelRequestCount++;
            })(frames, tipSignal),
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
      let note =
        'Automatic reference positioning is unavailable. Place the stylus above the screen by hand, then confirm the placement.';
      if (clearanceUnknown)
        note =
          'Travel clearance is uncertain. Retry at this pose, or confirm clearance after inspecting all screens and the travel area.';
      else if (landingUnknown)
        note =
          'The model could not locate the screen reference. Place the stylus above the center of the selected screen by hand, then confirm the placement.';
      await this.update(() => {
        const fallback = this.state!.items[this.state!.currentIndex];
        fallback.status = 'awaiting-placement';
        fallback.note = note;
        fallback.placementFallback = clearanceUnknown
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
    let last: CalibrationProfile | undefined;
    let sharedParkingVisibility: CalibrationBatchState['sharedParkingFailureVisibility'];
    try {
      if (!state.items.some((row) => row.runIds.length))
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
            state.status = 'running';
            row.status = 'preparing';
            row.attempts++;
            row.markerProbeShadow = undefined;
            row.calibrationProfileId = undefined;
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
            /*
             * A screen next to a calibrated one already has a geometric
             * reference, so the batch moves straight to it. Keep the eye-level
             * search as a fallback for the first screen: from a neighbouring
             * screen's parking pose its own tool hides this screen's markers.
             */
            const estimate = estimates.get(row.deviceId);
            if (
              state.automaticReference &&
              !this.referenceModelFailed &&
              !estimate
            ) {
              const guidance: CalibrationReferenceGuidance = {
                screenId: row.deviceId,
                phase: 'preparing',
              };
              this.referenceGuidance = guidance;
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
            } else if (!session.referencePosition) {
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
              }
            }
            while (!session.referencePosition) {
              if (row.status !== 'awaiting-placement')
                await this.update(() => {
                  row.status = 'awaiting-placement';
                  row.note = `Place the stylus 2–5 cm above "${row.name}" and confirm its page mapping`;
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
              state.status = 'running';
              row.status = 'preparing';
              row.runIds.push(session.id);
              row.note = undefined;
              row.qualityWarnings = undefined;
            });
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
                  const result = await host.service.acceptAutomatically();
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
            this.activeAttempt = undefined;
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
        await this.update(() => {
          state.status = 'running';
          this.automaticSharedParking = !operatorConfirmedParking;
        });
        const { parked, profiles, source, guard } =
          await this.findSharedParking(state, signal, {
            last,
            operatorConfirmedParking,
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
      this.check(signal);
      await this.update(() => {
        const failed = state.items.findIndex(
          (item) => item.status === 'failed',
        );
        state.status = failed >= 0 ? 'failed' : 'completed';
        state.currentIndex =
          failed >= 0
            ? failed
            : Math.min(state.currentIndex, state.items.length - 1);
      });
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
          if (action === 'retry') this.referenceUsingBackup = false;
          this.referenceModelFailed = false;
        }
        if (
          assertedClearance &&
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
          await this.assertResumeContext();
          this.assertLaunchCurrent(launchRevision);
          await this.update(() => {
            if (!parkingOnly)
              row.status = action === 'skip' ? 'skipped' : 'pending';
            this.state!.status = 'running';
            this.state!.error = undefined;
            this.state!.visibilityMissingScreens = undefined;
            this.state!.sharedParkingFailureVisibility = undefined;
          });
          this.stopRevision = this.runtime.stopRevision;
          this.launch(launchRevision);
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
    this.state = undefined;
    this.referenceModel = undefined;
    this.referenceBackupModel = undefined;
    this.referenceUsingBackup = false;
    this.visionRecoveryChoice = undefined;
    this.referenceGuidance = undefined;
    this.referenceModelFailed = false;
    this.verifiedReferenceStart = undefined;
    this.sharedParkingDebug = undefined;
    await this.runtime.profileStore.clearCalibrationBatch();
  }
  async close() {
    await this.stopActive(false);
    await this.writes;
  }
}
