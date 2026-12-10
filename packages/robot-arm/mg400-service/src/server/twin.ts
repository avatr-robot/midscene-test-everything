import type { ServerResponse } from 'node:http';
import {
  type ArmController,
  calibrationAccepted,
  hasScreenMapping,
} from '@midscene/arm-kit';
import { controllerRuntime } from '@midscene/arm-kit/internal/controller-runtime';
import { applyHomography } from '@midscene/robotics-shared/camera/vision-geometry';
import type {
  InstallationEnvelope,
  ProfileData,
} from '@midscene/robotics-shared/contracts';
import type { PlaygroundDevices } from './devices.js';
import { C922_NAME, selectOverheadCameraSource } from './twin-camera-source.js';
import {
  type TwinCameraPose,
  type TwinCameraProbeSample,
  estimateCameraPose,
  estimateProbeCameraPose,
} from './twin-camera.js';
import { estimateVerifiedScreenCameraPose } from './twin-current-camera.js';
import { visualScreenOriginMm, visualTipOffsetMm } from './twin-geometry.js';
import {
  type CurrentTwinScreen,
  readCurrentTwinSideEvidence,
  recentTwinBoundaryBatch,
} from './twin-side-evidence.js';
import type {
  TwinBlockedReason,
  TwinCameraSnapshot,
  TwinHello,
  TwinMotionMessage,
  TwinSceneSnapshot,
  TwinScreenSnapshot,
  TwinStateMessage,
} from './twin-types.js';

const SAMPLE_INTERVAL_MS = 33;
const STATE_INTERVAL_MS = 2000;
const HEARTBEAT_MS = 15_000;

/** The installed webcam whose body mesh the twin carries. */
const C922_BODY = {
  modelUrl: '/models/mg400/logitech-c922-body.stl',
  assetUnits: 'mm' as const,
  /** Centre of the +Y lens bezel, just above its 55.16 mm front surface. */
  lensOffsetMm: { x: 47.025, y: 55.18, z: 73.22 },
};

type ScreenTarget = ReturnType<PlaygroundDevices['screens']>[number];
type TwinStore = ReturnType<typeof controllerRuntime>['profileStore'];
type CameraSettings = NonNullable<
  Awaited<ReturnType<PlaygroundDevices['cameras']['cameraPreferences']>>
>;
type CameraSource = {
  name: string;
  robotProfileId: string;
  toolProfileId: string;
  samples: CurrentTwinScreen[];
};

function cameraSnapshot(
  id: string,
  name: string,
  role: TwinCameraSnapshot['role'],
  pose: TwinCameraPose,
): TwinCameraSnapshot {
  return { id, name, role, ...C922_BODY, ...pose, source: 'estimated' };
}

/** Older installations may only have the measured probe-plane homography. */
function envelopeProbeSamples(
  envelope: InstallationEnvelope,
  sideCameraId: string,
): TwinCameraProbeSample[] {
  const camera = envelope.cameras.find(
    (entry) => entry.role === 'side' && entry.cameraId === sideCameraId,
  );
  const probe = envelope.probe;
  const h = camera?.probeHomography;
  const reference = camera?.probeReference;
  if (!h || !reference || !probe) return [];
  const half = probe.spanMm / (2 * Math.SQRT2);
  const depth = ({ x, y }: { x: number; y: number }) =>
    h[6] * x + h[7] * y + h[8];
  const referenceDepth = depth(reference);
  const samples: TwinCameraProbeSample[] = [];
  for (const dx of [-half, half]) {
    for (const dy of [-half, half]) {
      const tip = {
        x: reference.x + dx,
        y: reference.y + dy,
        z: probe.planeZmm,
      };
      if (!(depth(tip) / referenceDepth > 0.1)) return [];
      samples.push({ tip, side: applyHomography(h, tip) });
    }
  }
  return samples;
}

async function eyeLevelCameraSnapshot(
  devices: PlaygroundDevices,
  store: TwinStore,
  data: ProfileData,
  cameraId: string,
  source: CameraSource,
  overheadSettings: CameraSettings,
): Promise<TwinCameraSnapshot | undefined> {
  const side = await devices.dualCameraScreens.sideCamera(cameraId);
  if (!side) return;
  const session = devices.entries.get(side.id)?.camera;
  if (!session || !C922_NAME.test(session.camera.name)) return;

  const sideSettings = await devices.cameras.cameraPreferences(side.id);
  if (sideSettings?.label !== 'front') return;
  const { width, height } = session.stream.getInfo();
  const screen = source.samples[0];
  const scope = {
    robotProfileId: source.robotProfileId,
    toolProfileId: source.toolProfileId,
    cameraId,
  };
  const sideSize = {
    width,
    height,
    horizontalFlip: sideSettings.horizontalFlip,
    verticalFlip: sideSettings.verticalFlip,
  };
  const overheadSize = {
    width: screen.correction.sourceWidth,
    height: screen.correction.sourceHeight,
    horizontalFlip: overheadSettings.horizontalFlip,
    verticalFlip: overheadSettings.verticalFlip,
  };
  const tool = store.getTool(scope.toolProfileId);
  const state = data.calibrationBatch;
  const batch =
    state?.postponeBoundary && state.cameraId === cameraId ? state : undefined;
  const audit = controllerRuntime(devices.arm).auditStore;
  const recent = batch
    ? undefined
    : recentTwinBoundaryBatch(audit?.recent(200) ?? [], cameraId);
  const current = batch ?? recent;
  if (current) {
    // A postponed batch establishes the current screen geometry. Returning to
    // a previous planar probe here would draw a different installation.
    if (
      source.samples.some(
        ({ rawCalibration }) =>
          rawCalibration.robotProfileId !== scope.robotProfileId ||
          rawCalibration.toolProfileId !== scope.toolProfileId,
      ) ||
      (batch &&
        (batch.status !== 'completed' ||
          batch.postCalibrationBoundaryIssue === 'context-changed' ||
          batch.robotProfileId !== scope.robotProfileId ||
          batch.toolProfileId !== scope.toolProfileId ||
          batch.items.length !== source.samples.length ||
          !source.samples.every(({ screenId, rawCalibration }) =>
            batch.items.some(
              (item) =>
                item.deviceId === screenId &&
                item.status === 'completed' &&
                item.calibrationProfileId === rawCalibration.id,
            ),
          ))) ||
      (recent &&
        (recent.outcome === 'stopped' ||
          recent.detail?.issue === 'context-changed' ||
          source.samples.some(
            ({ rawCalibration }) =>
              Date.parse(rawCalibration.updatedAt) > Date.parse(recent.at),
          )))
    )
      return;
    const evidence = await readCurrentTwinSideEvidence({
      auditFile: audit?.filePath,
      batchId: current.id,
      cameraId,
      sideCameraId: side.id,
      overheadFrame: overheadSize,
      sideFrame: sideSize,
      screens: source.samples,
    }).catch(() => undefined);
    if (!evidence) return;
    const { screenGroups, references, supplemental } = evidence;
    const verified =
      estimateVerifiedScreenCameraPose(screenGroups, references, sideSize) ??
      (supplemental.length
        ? estimateVerifiedScreenCameraPose(
            screenGroups,
            [...references, ...supplemental],
            sideSize,
          )
        : undefined);
    if (!verified) return;
    const { pose } = verified;
    return cameraSnapshot(side.id, side.name, 'eye-level', {
      ...pose,
      positionMm: visualScreenOriginMm(pose.positionMm, tool),
    });
  }

  const probes = store.installationCameraProbes({
    ...scope,
    sideCameraId: side.id,
    overheadSize,
    sideSize,
  });
  const fit = (samples: readonly TwinCameraProbeSample[]) =>
    estimateProbeCameraPose(
      samples.map(({ tip, side }) => ({
        tip: visualScreenOriginMm(tip, tool),
        side,
      })),
      sideSize,
      source.samples,
    );
  for (const probe of probes) {
    const pose = fit(probe.samples);
    if (pose) return cameraSnapshot(side.id, side.name, 'eye-level', pose);
  }
  // A newer record also carries the capture dimensions and flips. Avoid an
  // unversioned fallback when that record cannot be used with this setup.
  if (
    data.installationCameraProbes?.some(
      (probe) =>
        probe.cameraId === cameraId &&
        probe.sideCameraId === side.id &&
        probe.robotProfileId === scope.robotProfileId &&
        probe.toolProfileId === scope.toolProfileId,
    )
  )
    return;
  const envelope = store.installationEnvelope(scope);
  if (!envelope?.probe) return;
  const pose = fit(envelopeProbeSamples(envelope, side.id));
  if (pose)
    return cameraSnapshot(side.id, side.name, 'eye-level', {
      ...pose,
      samples: envelope.probe.samples,
    });
}

/**
 * Pick the calibration a target's screen can actually be drawn from.
 *
 * The persisted model has no single foreign key from a screen target to a
 * calibration: accepted devices keep one, measured setups keep dimensions, and
 * older installs only have the screen profile. Prefer an explicit binding,
 * fall back to a setup with the same image dimensions, then rank accepted
 * calibrations ahead of an unverified one. A pending calibration is still
 * drawable and is labelled as such in the snapshot.
 */
export function resolveCalibration(data: ProfileData, target: ScreenTarget) {
  const screens = data.screens ?? [];
  const calibrations = data.calibrations ?? [];
  const binding = data.devices?.find((entry) => entry.deviceId === target.id);
  if (binding) {
    const bound = calibrations.find(
      (entry) => entry.id === binding.calibrationProfileId,
    );
    if (bound) return bound.geometryStatus === 'valid' ? bound : undefined;
  }
  const setup = data.calibrationSetups?.find(
    (entry) => entry.deviceId === target.id,
  );
  const workstation = data.workstation;
  const candidates = calibrations.filter((entry) => {
    const screen = screens.find((item) => item.id === entry.screenProfileId);
    if (!screen || entry.geometryStatus !== 'valid') return false;
    if (
      workstation &&
      workstation.calibrationProfileId === entry.id &&
      workstation.vision?.perspectiveProfileKey === target.id
    )
      return true;
    if (!setup) return true;
    if (
      screen.pixelWidth !== setup.width ||
      screen.pixelHeight !== setup.height
    )
      return false;
    return (
      entry.robotProfileId === setup.robotProfileId &&
      entry.toolProfileId === setup.toolProfileId
    );
  });
  return [...candidates].sort((left, right) => {
    const accepted =
      Number(calibrationAccepted(right)) - Number(calibrationAccepted(left));
    if (accepted) return accepted;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  })[0];
}

export async function buildTwinScene(
  arm: ArmController,
  devices: PlaygroundDevices,
): Promise<TwinSceneSnapshot> {
  const capabilities = arm.describeCapabilities();
  const runtime = controllerRuntime(arm);
  const data = runtime.profileStore.list();
  const blocked = new Set<TwinBlockedReason>();
  const screens: TwinScreenSnapshot[] = [];
  const skippedScreens: TwinSceneSnapshot['skippedScreens'] = [];
  let firstToolId: string | undefined;
  const cameraSources = new Map<string, CameraSource>();

  const skip = (target: ScreenTarget, reason: TwinBlockedReason) => {
    blocked.add(reason);
    skippedScreens.push({ id: target.id, name: target.name, reason });
  };

  for (const target of devices.screens()) {
    const calibration = resolveCalibration(data, target);
    if (!calibration) {
      skip(target, 'calibration-required');
      continue;
    }
    const screen = data.screens?.find(
      (entry) => entry.id === calibration.screenProfileId,
    );
    if (!screen || !hasScreenMapping(screen)) {
      skip(target, 'screen-mapping-required');
      continue;
    }
    const entry = devices.entries.get(target.id);
    if (!entry || entry.cameraId !== target.cameraId) {
      skip(target, 'camera-not-running');
      continue;
    }
    const correction = entry.camera.getCorrection();
    if (!correction) {
      skip(target, 'perspective-required');
      continue;
    }
    if (!entry.camera.getRectifiedPreviewTarget()) {
      skip(target, 'perspective-required');
      continue;
    }
    const params = new URLSearchParams({
      id: target.cameraId,
      screen: target.id,
      view: 'corrected',
    });
    const frameUrl = `/api/cameras/frame?${params}`;
    params.set('viewer', `twin-${target.id}`);
    const screenTool = data.tools?.find(
      (entry) => entry.id === calibration.toolProfileId,
    );
    const originMm = visualScreenOriginMm(calibration.origin, screenTool);
    screens.push({
      id: target.id,
      name: target.name,
      cameraId: target.cameraId,
      calibrationId: calibration.id,
      accepted: calibrationAccepted(calibration),
      physicalWidthMm: screen.physicalWidthMm,
      physicalHeightMm: screen.physicalHeightMm,
      pixelWidth: screen.pixelWidth!,
      pixelHeight: screen.pixelHeight!,
      originMm,
      xAxis: { ...calibration.xAxis },
      yAxis: { ...calibration.yAxis },
      inward: { ...calibration.inward },
      frameUrl,
      previewUrl: `/api/cameras/preview?${params.toString()}`,
      cameraLive: entry.camera.stream.getInfo().state === 'running',
    });
    firstToolId ??= calibration.toolProfileId;
    // The camera prop is only meaningful when the calibration spans the whole
    // screen. Legacy page-frame calibrations would put the lens in the wrong
    // place, so they still draw screens but do not contribute a camera pose.
    if (calibration.geometryFrame === 'screen') {
      const source = cameraSources.get(target.cameraId) ?? {
        name: entry.camera.camera.name,
        robotProfileId: calibration.robotProfileId,
        toolProfileId: calibration.toolProfileId,
        samples: [],
      };
      source.samples.push({
        screenId: target.id,
        rawCalibration: calibration,
        calibration: {
          origin: originMm,
          xAxis: { ...calibration.xAxis },
          yAxis: { ...calibration.yAxis },
        },
        screen: {
          physicalWidthMm: screen.physicalWidthMm,
          physicalHeightMm: screen.physicalHeightMm,
        },
        correction,
      });
      cameraSources.set(target.cameraId, source);
    }
  }

  const visual = capabilities.kinematics.visual;
  if (!visual) blocked.add('visual-model-missing');
  if (!screens.length) {
    if (!(data.calibrations ?? []).some((c) => c.geometryStatus === 'valid'))
      blocked.add('calibration-required');
  }
  const toolId = data.workstation?.toolProfileId ?? firstToolId;
  const tool = data.tools?.find((entry) => entry.id === toolId);
  const sources = await Promise.all(
    [...cameraSources].map(async ([id, source]) => ({
      id,
      source,
      settings: await devices.cameras.cameraPreferences(id),
    })),
  );
  const cameraEntry = selectOverheadCameraSource(sources, (entry) => ({
    name: entry.source.name,
    label: entry.settings?.label,
  }));
  const cameraPose = cameraEntry
    ? estimateCameraPose(cameraEntry.source.samples)
    : undefined;
  const camera =
    cameraEntry && cameraPose
      ? cameraSnapshot(
          cameraEntry.id,
          cameraEntry.source.name,
          'overhead',
          cameraPose,
        )
      : undefined;
  const cameras = camera ? [camera] : [];
  for (const { id, source, settings } of sources) {
    if (settings?.label !== 'top') continue;
    const side = await eyeLevelCameraSnapshot(
      devices,
      runtime.profileStore,
      data,
      id,
      source,
      settings,
    );
    if (!side) continue;
    cameras.push(side);
    break;
  }

  return {
    ready: Boolean(visual && screens.length),
    blockedReasons: [...blocked],
    ...(visual
      ? {
          robot: {
            visual,
            visualTipOffsetMm: visualTipOffsetMm(tool),
            joints: capabilities.kinematics.joints,
          },
        }
      : {}),
    ...(tool
      ? {
          tool: {
            offsetMm: { ...tool.offsetMm },
            contactDirection: { ...tool.contactDirection },
          },
        }
      : {}),
    ...(camera ? { camera } : {}),
    cameras,
    screens,
    skippedScreens,
    generatedAt: new Date().toISOString(),
  };
}

interface TwinClient {
  res: ServerResponse;
  blocked: boolean;
  lastSeq: number;
}

/**
 * One shared SSE hub for every browser tab. Samples come from the adapter's
 * passive 30004 cache, so an idle browser costs no controller traffic; state
 * flags are polled at 2 s and only while a viewer exists.
 */
export class TwinStream {
  private readonly clients = new Set<TwinClient>();
  private sampleTimer?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private stateBusy = false;

  constructor(private readonly getArm: () => ArmController | undefined) {}

  handle(
    req: { on: (event: string, listener: () => void) => void },
    res: ServerResponse,
  ) {
    const arm = this.getArm();
    if (!arm) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Connect the arm first' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const hello: TwinHello = {
      type: 'hello',
      intervalMs: SAMPLE_INTERVAL_MS,
      generatedAt: new Date().toISOString(),
    };
    res.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
    res.socket?.setKeepAlive(true, 10_000);

    const client: TwinClient = { res, blocked: false, lastSeq: -1 };
    this.clients.add(client);
    res.on('drain', () => {
      client.blocked = false;
    });
    const remove = () => {
      if (!this.clients.delete(client)) return;
      if (!this.clients.size) this.stop();
    };
    res.on('close', remove);
    res.on('error', remove);
    this.pumpSamples();
    void this.pumpState();
    this.start();
  }

  private start() {
    if (this.sampleTimer) return;
    this.sampleTimer = setInterval(
      () => this.pumpSamples(),
      SAMPLE_INTERVAL_MS,
    );
    this.stateTimer = setInterval(() => this.pumpState(), STATE_INTERVAL_MS);
    this.heartbeatTimer = setInterval(() => this.ping(), HEARTBEAT_MS);
  }

  private stop() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.stateTimer) clearInterval(this.stateTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.sampleTimer = undefined;
    this.stateTimer = undefined;
    this.heartbeatTimer = undefined;
  }

  private write(client: TwinClient, event: string, data: unknown) {
    if (client.blocked || client.res.writableEnded || client.res.destroyed)
      return;
    const ok = client.res.write(
      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    );
    if (!ok) client.blocked = true;
  }

  private pumpSamples() {
    const arm = this.getArm();
    if (!arm) return;
    const sample = controllerRuntime(arm).motionSample();
    if (!sample) return;
    const message: TwinMotionMessage = {
      type: 'sample',
      seq: sample.seq,
      t: sample.receivedAt,
      joints: [...sample.joints],
      source: sample.source,
      stale: sample.stale,
    };
    for (const client of this.clients) {
      if (client.lastSeq === message.seq) continue;
      client.lastSeq = message.seq;
      this.write(client, 'sample', message);
    }
  }

  private pumpState() {
    return this.sendState();
  }

  private async sendState() {
    if (this.stateBusy) return;
    const arm = this.getArm();
    if (!arm) return;
    this.stateBusy = true;
    try {
      const runtime = await controllerRuntime(arm).state();
      const message: TwinStateMessage = {
        type: 'state',
        connected: runtime.state.connected,
        enabled: runtime.state.enabled,
        moving: runtime.state.moving,
        paused: Boolean(runtime.state.paused),
        dragMode: runtime.state.dragMode,
        faults: runtime.state.faults.length,
        stale: Boolean(runtime.state.status?.quality.stale),
        ...(runtime.state.pose
          ? {
              pose: {
                positionMm: { ...runtime.state.pose.positionMm },
                quaternion: { ...runtime.state.pose.orientation },
              },
            }
          : {}),
      };
      for (const client of this.clients) this.write(client, 'state', message);
    } catch {
      // A dropped controller connection is reported by the next successful read;
      // the stream itself stays open so a reconnect is visible without a reload.
    } finally {
      this.stateBusy = false;
    }
  }

  private ping() {
    for (const client of this.clients) {
      if (client.blocked || client.res.writableEnded) continue;
      if (!client.res.write(': ping\n\n')) client.blocked = true;
    }
  }

  close() {
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        // Already closed.
      }
    }
    this.clients.clear();
    this.stop();
  }
}
