import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  calibrationMarkerBlackCorners,
  detectCalibrationMarkers,
} from '@midscene/robotics-vision/camera/calibration-markers';
import { jpegSize } from '@midscene/robotics-vision/camera/jpeg-size';
import type { CalibrationPageLayout } from '../assisted-contracts.js';
import {
  type StereoCameraModel,
  triangulateStereoPoint,
} from '../calibration/camera-stereo.js';
import { fitSamplePlane } from '../calibration/exploration/plane.js';
import type { CameraFrame } from '../camera/types.js';
import { isConvexQuad } from '../camera/vision-geometry.js';
import type { CameraProbeImage, ScreenPoint, Vector3 } from '../contracts.js';
import { distance, dot } from '../domain.js';

const MAX_MARKER_ERROR_MM = 5;

export function cameraProbeImage(
  frame: CameraFrame,
): CameraProbeImage | undefined {
  if (!frame.capture) return;
  try {
    return {
      ...jpegSize(frame.jpeg),
      verticalFlip: frame.capture.verticalFlip,
      horizontalFlip: frame.capture.horizontalFlip,
    };
  } catch {
    return undefined;
  }
}

/** Recover a screen in the probe's coordinate frame for comparison only. */
export async function observeStereoScreen(input: {
  model: StereoCameraModel;
  layout: CalibrationPageLayout;
  overhead: CameraFrame;
  side: CameraFrame;
  overheadSize: CameraProbeImage;
  sideSize: CameraProbeImage;
}) {
  const { model, layout, overheadSize, sideSize } = input;
  const [overhead, side] = await Promise.all(
    [input.overhead, input.side].map(({ jpeg }) =>
      detectCalibrationMarkers(jpeg, layout.markers),
    ),
  );
  if (
    [overhead, side].some(
      ({ markerErrorPx }) =>
        !Number.isFinite(markerErrorPx) || markerErrorPx > 8,
    )
  )
    return;

  const { width, height } = layout;
  const normalized = ({ x, y }: ScreenPoint, size: CameraProbeImage) => ({
    x: (1000 * x) / size.width,
    y: (1000 * y) / size.height,
  });
  const markers = layout.markers.flatMap((marker) => {
    const top = overhead.markerCorners.find(({ id }) => id === marker.code);
    const eye = side.markerCorners.find(({ id }) => id === marker.code);
    if (!top || !eye) return [];
    const observations = calibrationMarkerBlackCorners(marker).flatMap(
      ({ x, y }, index) => {
        if (!top.corners[index] || !eye.corners[index]) return [];
        const hit = triangulateStereoPoint(model, {
          overhead: normalized(top.corners[index], overheadSize),
          side: normalized(eye.corners[index], sideSize),
        });
        return hit
          ? [{ ...hit, page: { x: x / width - 0.5, y: y / height - 0.5 } }]
          : [];
      },
    );
    return observations.length >= 3 ? [observations] : [];
  });
  if (markers.length < 3) return;
  const observations = markers.flat();
  const surface = fitScreen(observations);
  // Holding out whole markers keeps nearby corners from validating a
  // projection that does not agree across the screen.
  const maximumMarkerErrorMm = Math.max(
    ...markers.map((heldOut) => {
      const fit = fitScreen(
        markers.filter((group) => group !== heldOut).flat(),
      );
      return Math.max(
        ...heldOut.map(({ page, point }) => distance(fit(page), point)),
      );
    }),
  );
  if (!(maximumMarkerErrorMm <= MAX_MARKER_ERROR_MM)) return;
  const corners = [
    { x: -0.5, y: -0.5 },
    { x: 0.5, y: -0.5 },
    { x: 0.5, y: 0.5 },
    { x: -0.5, y: 0.5 },
  ].map(surface);
  if (
    !isConvexQuad(corners) ||
    corners.some((point, i) => distance(point, corners[(i + 1) % 4]) < 20)
  )
    return;
  const plane = fitSamplePlane(corners, { x: 0, y: 0, z: 1 });
  const maximumPlaneErrorMm = Math.max(
    ...observations.map(({ point }) =>
      Math.abs(dot(plane.normal, point) - plane.offset),
    ),
  );
  if (maximumPlaneErrorMm > 4) return;
  return {
    center: surface({ x: 0, y: 0 }),
    corners,
    plane,
    sharedMarkers: markers.length,
    maximumMarkerErrorMm,
    maximumPlaneErrorMm,
    minimumRayAngleDeg: Math.min(
      ...observations.map(({ angleDeg }) => angleDeg),
    ),
  };
}

function fitScreen(
  observations: readonly { page: ScreenPoint; point: Vector3 }[],
) {
  const rows = observations.map(({ page }) => [page.x, page.y, 1]);
  const transpose = [0, 1, 2].map((i) => rows.map((row) => row[i]));
  const multiply = (a: number[], b: number[]) =>
    a.reduce((sum, value, i) => sum + value * b[i], 0);
  const normal = transpose.map((a) => transpose.map((b) => multiply(a, b)));
  const axis = (name: keyof Vector3) =>
    solveLinearSystem(
      normal,
      transpose.map((row) =>
        multiply(
          row,
          observations.map(({ point }) => point[name]),
        ),
      ),
    );
  const [x, y, z] = [axis('x'), axis('y'), axis('z')];
  return (page: ScreenPoint): Vector3 => {
    const apply = ([u, v, origin]: number[]) =>
      u * page.x + v * page.y + origin;
    return { x: apply(x), y: apply(y), z: apply(z) };
  };
}
