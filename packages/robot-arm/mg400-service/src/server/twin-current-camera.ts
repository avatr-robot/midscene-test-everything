import {
  type CameraProjectionObservation,
  postCalibrationScreenLensFitLimits,
} from '@midscene/arm-kit/internal/calibration/camera-stereo';
import {
  add,
  distance,
  length,
  rotate,
  scale,
  sub,
} from '@midscene/arm-kit/internal/domain';
import { isConvexQuad } from '@midscene/robotics-shared/camera/vision-geometry';
import type {
  CameraProbeImage,
  Vector3,
} from '@midscene/robotics-shared/contracts';
import {
  C922_FOCAL_PX_AT_1920,
  type TwinCameraPose,
  type TwinCameraProbeSample,
  estimateProbeCameraPose,
} from './twin-camera.js';

function validObservation({ tip, side }: TwinCameraProbeSample) {
  return (
    [tip.x, tip.y, tip.z].every(Number.isFinite) &&
    [side.x, side.y].every((value) => value >= 0 && value <= 1000)
  );
}

function screenPlane(group: readonly CameraProjectionObservation[]) {
  if (
    group.length !== 4 ||
    !isConvexQuad(group.map(({ pixel }) => pixel)) ||
    !isConvexQuad(group.map(({ tip }) => tip))
  )
    return;
  const [origin, right, opposite, bottom] = group.map(({ tip }) => tip);
  const x = sub(right, origin);
  const y = sub(bottom, origin);
  const width = length(x);
  const height = length(y);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !(width > 0 && height > 0) ||
    distance(add(right, y), opposite) > 1e-3
  )
    return;
  return {
    calibration: {
      origin,
      xAxis: scale(x, 1 / width),
      yAxis: scale(y, 1 / height),
    },
    screen: { physicalWidthMm: width, physicalHeightMm: height },
  };
}

function projectionError(
  pose: TwinCameraPose,
  { tip, side }: TwinCameraProbeSample,
  frame: CameraProbeImage,
) {
  const { x, y, z, w } = pose.quaternion;
  const local = rotate({ x: -x, y: -y, z: -z, w }, sub(tip, pose.positionMm));
  if (local.y <= 0 || ![local.x, local.y, local.z].every(Number.isFinite))
    return Number.POSITIVE_INFINITY;
  const focal = (C922_FOCAL_PX_AT_1920 * frame.width) / 1920;
  const horizontal = (1000 * focal * local.x) / local.y / frame.width;
  const vertical = (1000 * focal * local.z) / local.y / frame.height;
  const xImage = 500 + (frame.horizontalFlip ? -horizontal : horizontal);
  const yImage = 500 + (frame.verticalFlip ? vertical : -vertical);
  return Math.hypot(xImage - side.x, yImage - side.y);
}

/** Current C922 preview geometry, checked against each independently held-out full screen. */
export function estimateVerifiedScreenCameraPose(
  groups: readonly (readonly CameraProjectionObservation[])[],
  references: readonly TwinCameraProbeSample[],
  frame: CameraProbeImage,
):
  | {
      pose: TwinCameraPose;
      lensPositions: readonly Vector3[];
      screenHoldoutMaxErrors: number[];
    }
  | undefined {
  if (
    groups.length < 2 ||
    ![frame.width, frame.height].every(
      (size) => Number.isFinite(size) && size > 1,
    )
  )
    return;

  const screenSamples = groups.map((group) =>
    group.map(({ tip, pixel }) => ({ tip, side: pixel })),
  );
  const corners = screenSamples.flat();
  const samples = [...corners, ...references];
  if (
    !samples.every(validObservation) ||
    new Set(corners.map(({ tip }) => `${tip.x},${tip.y},${tip.z}`)).size !==
      corners.length ||
    new Set(corners.map(({ side }) => `${side.x},${side.y}`)).size !==
      corners.length
  )
    return;

  const screens = groups.flatMap((group) => {
    const screen = screenPlane(group);
    return screen ? [screen] : [];
  });
  if (screens.length !== groups.length) return;
  const highestCorner = Math.max(...corners.map(({ tip }) => tip.z));
  const fit = (training: readonly TwinCameraProbeSample[]) => {
    const pose = estimateProbeCameraPose(training, frame, screens);
    return pose && pose.positionMm.z > highestCorner ? pose : undefined;
  };
  const pose = fit(samples);
  if (!pose) return;

  const lensPositions = [pose.positionMm];
  const screenHoldoutMaxErrors: number[] = [];
  for (const [index, heldOut] of screenSamples.entries()) {
    const training = screenSamples.filter((_, i) => i !== index).flat();
    const holdoutPose = fit([...training, ...references]);
    if (!holdoutPose) return;
    const maxError = Math.max(
      ...heldOut.map((sample) => projectionError(holdoutPose, sample, frame)),
    );
    if (!(maxError <= postCalibrationScreenLensFitLimits.maxScreenHoldoutError))
      return;
    lensPositions.push(holdoutPose.positionMm);
    screenHoldoutMaxErrors.push(maxError);
  }
  return { pose, lensPositions, screenHoldoutMaxErrors };
}
