import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CameraProjectionObservation } from '@midscene/arm-kit/internal/calibration/camera-stereo';
import { screenContactMm } from '@midscene/arm-kit/internal/calibration/geometry';
import { pageOrderedQuad } from '@midscene/arm-kit/internal/calibration/screen-position';
import type {
  CalibrationProfile,
  CameraProbeImage,
  RobotActionAuditRecord,
  Vector3,
} from '@midscene/robotics-shared/contracts';
import type {
  TwinCameraProbeSample,
  TwinCameraScreenSample,
} from './twin-camera.js';

export interface CurrentTwinScreen extends TwinCameraScreenSample {
  screenId: string;
  rawCalibration: CalibrationProfile;
}

interface CurrentSideEvidence {
  screenGroups: CameraProjectionObservation[][];
  references: TwinCameraProbeSample[];
  supplemental: TwinCameraProbeSample[];
}

const CAMERA_GEOMETRY_TOLERANCE = 1e-3;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function vector(value: unknown): value is Vector3 {
  const point = record(value);
  return Boolean(
    point && finite(point.x) && finite(point.y) && finite(point.z),
  );
}

function imagePoint(value: unknown): value is TwinCameraProbeSample['side'] {
  const point = record(value);
  return Boolean(
    point &&
      finite(point.x) &&
      finite(point.y) &&
      point.x >= 0 &&
      point.x <= 1000 &&
      point.y >= 0 &&
      point.y <= 1000,
  );
}

function sameFrame(value: unknown, expected: CameraProbeImage) {
  const frame = record(value);
  return (
    frame &&
    frame.width === expected.width &&
    frame.height === expected.height &&
    (frame.horizontalFlip ?? false) === (expected.horizontalFlip ?? false) &&
    (frame.verticalFlip ?? false) === (expected.verticalFlip ?? false)
  );
}

function cornerGroup(value: unknown) {
  if (!Array.isArray(value) || value.length !== 4) return;
  const corners: CameraProjectionObservation[] = [];
  for (const item of value) {
    const corner = record(item);
    if (!corner || !vector(corner.tip) || !imagePoint(corner.pixel)) return;
    corners.push({ tip: corner.tip, pixel: corner.pixel });
  }
  return corners;
}

function readSamples(value: unknown, wrapped: boolean) {
  if (!Array.isArray(value)) return;
  const samples: TwinCameraProbeSample[] = [];
  for (const item of value) {
    const entry = record(item);
    const sample = wrapped ? record(entry?.sample) : entry;
    if (!sample || !vector(sample.tip) || !imagePoint(sample.side)) return;
    samples.push({ tip: sample.tip, side: sample.side });
  }
  return samples;
}

function matchesScreen(
  screen: CurrentTwinScreen,
  overhead: CameraProjectionObservation[],
  side: CameraProjectionObservation[],
) {
  const { physicalWidthMm: width, physicalHeightMm: height } = screen.screen;
  const { points, rotation, sourceWidth, sourceHeight } = screen.correction;
  const pixels = pageOrderedQuad(points, rotation);
  const surface = { ...screen.rawCalibration, surface: undefined };
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].every((corner, index) => {
    const tip = screenContactMm(surface, corner);
    const matches = (point: Vector3) =>
      Math.hypot(point.x - tip.x, point.y - tip.y, point.z - tip.z) <=
      CAMERA_GEOMETRY_TOLERANCE;
    return (
      matches(overhead[index].tip) &&
      matches(side[index].tip) &&
      Math.hypot(
        overhead[index].pixel.x - (pixels[index].x * 1000) / sourceWidth,
        overhead[index].pixel.y - (pixels[index].y * 1000) / sourceHeight,
      ) <= CAMERA_GEOMETRY_TOLERANCE
    );
  });
}

export function recentTwinBoundaryBatch(
  records: readonly RobotActionAuditRecord[],
  cameraId: string,
) {
  return records.find(({ detail, kind }) => {
    if (
      kind !== 'calibration' ||
      detail?.stage !== 'post-calibration-boundary-fit'
    )
      return false;
    return record(record(detail.cameraFit)?.overhead)?.cameraId === cameraId;
  });
}

export async function readCurrentTwinSideEvidence(input: {
  auditFile?: string;
  batchId: string;
  cameraId: string;
  sideCameraId: string;
  overheadFrame: CameraProbeImage;
  sideFrame: CameraProbeImage;
  screens: readonly CurrentTwinScreen[];
}): Promise<CurrentSideEvidence | undefined> {
  const { auditFile, batchId, screens } = input;
  if (
    !auditFile ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(batchId) ||
    screens.length < 2 ||
    screens.some(
      ({ correction }) =>
        correction.sourceWidth !== input.overheadFrame.width ||
        correction.sourceHeight !== input.overheadFrame.height,
    )
  )
    return;
  const archive = join(dirname(auditFile), 'boundary-motion', batchId);
  let payload: Record<string, unknown> | undefined;
  for (const name of ['fit-inputs-after-retry.json', 'fit-inputs.json']) {
    try {
      payload = record(JSON.parse(await readFile(join(archive, name), 'utf8')));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
  }
  const ids = record(payload?.cameraIds);
  if (
    payload?.version !== 1 ||
    payload.batchId !== batchId ||
    ids?.overhead !== input.cameraId ||
    ids?.side !== input.sideCameraId ||
    typeof payload.frameKey !== 'string'
  )
    return;
  let frameKey: Record<string, unknown> | undefined;
  try {
    frameKey = record(JSON.parse(payload.frameKey));
  } catch {
    return;
  }
  if (
    !sameFrame(frameKey?.overheadSize, input.overheadFrame) ||
    !sameFrame(frameKey?.sideSize, input.sideFrame)
  )
    return;

  const { screenIds } = payload;
  const groups = record(payload.screenGroups);
  const overhead = groups?.overhead;
  const side = groups?.side;
  if (
    !Array.isArray(screenIds) ||
    screenIds.length !== screens.length ||
    new Set(screenIds).size !== screens.length ||
    !Array.isArray(overhead) ||
    overhead.length !== screens.length ||
    !Array.isArray(side) ||
    side.length !== screens.length
  )
    return;
  const screenGroups: CameraProjectionObservation[][] = [];
  for (const screen of screens) {
    const index = screenIds.indexOf(screen.screenId);
    const overheadCorners = cornerGroup(overhead[index]);
    const sideCorners = cornerGroup(side[index]);
    if (
      !overheadCorners ||
      !sideCorners ||
      !matchesScreen(screen, overheadCorners, sideCorners)
    )
      return;
    screenGroups.push(sideCorners);
  }

  const references = readSamples(
    payload.sideReferenceWitnesses === undefined
      ? payload.referenceWitnesses
      : payload.sideReferenceWitnesses,
    true,
  );
  const supplemental = readSamples(payload.supplementalSamples ?? [], false);
  if (!references || !supplemental) return;
  return { screenGroups, references, supplemental };
}
