import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  calibrationMarkerBlackCorners,
  detectCalibrationMarkers,
  screenMarkerLayout,
} from '@midscene/robotics-vision/camera/calibration-markers';
import { jpegSize } from '@midscene/robotics-vision/camera/jpeg-size';
import type { CalibrationPageLayout } from '../assisted-contracts.js';
import {
  type StereoCameraModel,
  triangulateStereoPoint,
} from '../calibration/camera-stereo.js';
import { fitSamplePlane } from '../calibration/exploration/plane.js';
import { pageOrderedQuad } from '../calibration/screen-position.js';
import type { CameraFrame } from '../camera/types.js';
import {
  applyHomography,
  isConvexQuad,
  quadToArray,
} from '../camera/vision-geometry.js';
import type {
  CameraCorrection,
  CameraProbeImage,
  ScreenPoint,
  Vector3,
} from '../contracts.js';
import { distance, dot } from '../domain.js';

const MAX_MARKER_ERROR_MM = 5;
const MAX_MAPPING_DRIFT_RATIO = 0.03;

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

/** Recover a screen in the probe's coordinate frame from shared markers. */
export async function observeStereoScreen(input: {
  model: StereoCameraModel;
  layout: CalibrationPageLayout;
  /** Require the fresh overhead markers to agree with this screen's mapping. */
  correction?: CameraCorrection;
  overhead: CameraFrame;
  side: CameraFrame;
  overheadSize: CameraProbeImage;
  sideSize: CameraProbeImage;
}) {
  const { model, layout, correction, overheadSize, sideSize } = input;
  if (
    correction &&
    (correction.sourceWidth !== overheadSize.width ||
      correction.sourceHeight !== overheadSize.height)
  )
    return;
  const readings = await Promise.all(
    [input.overhead, input.side].map(({ jpeg }) =>
      detectCalibrationMarkers(jpeg, layout.markers),
    ),
  ).catch((error: unknown) => {
    if (!correction) throw error;
    return undefined;
  });
  if (!readings) return;
  const [overhead, side] = readings;
  if (
    [overhead, side].some(
      ({ markerErrorPx }) =>
        !Number.isFinite(markerErrorPx) || markerErrorPx > 8,
    )
  )
    return;

  const { width, height } = layout;
  const displayCorners = correction
    ? quadToArray(screenMarkerLayout(layout).points)
    : [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: width, y: height },
        { x: 0, y: height },
      ];
  if (
    correction &&
    !matchesCurrentScreen(overhead.webToImage, displayCorners, correction)
  )
    return;
  const normalizedPage = ({ x, y }: ScreenPoint) => ({
    x: x / width - 0.5,
    y: y / height - 0.5,
  });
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
        return hit ? [{ ...hit, page: normalizedPage({ x, y }) }] : [];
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
  const corners = displayCorners.map((point) => surface(normalizedPage(point)));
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
  const [first, , opposite] = displayCorners;
  return {
    center: surface(
      normalizedPage({
        x: (first.x + opposite.x) / 2,
        y: (first.y + opposite.y) / 2,
      }),
    ),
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

function matchesCurrentScreen(
  pageToImage: number[],
  displayCorners: readonly ScreenPoint[],
  correction: CameraCorrection,
) {
  const expected = pageOrderedQuad(correction.points, correction.rotation);
  if (!isConvexQuad(expected)) return false;
  const shortEdge = Math.min(
    ...expected.map(({ x, y }, i) => {
      const next = expected[(i + 1) % expected.length];
      return Math.hypot(x - next.x, y - next.y);
    }),
  );
  // Small marker/correction differences are expected, but no corner may drift
  // far enough for a nearby or rotated screen to supply this screen's geometry.
  const tolerancePx = Math.max(
    4,
    Math.min(16, shortEdge * MAX_MAPPING_DRIFT_RATIO),
  );
  try {
    const seen = displayCorners.map((point) =>
      applyHomography(pageToImage, point),
    );
    return (
      isConvexQuad(seen) &&
      seen.every(
        ({ x, y }, i) =>
          Math.hypot(x - expected[i].x, y - expected[i].y) <= tolerancePx,
      )
    );
  } catch {
    return false;
  }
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
