import {
  applyHomography,
  computeHomography,
  invertHomography,
  isConvexQuad,
  pointDistance,
  polygonArea,
  solveLinearSystem,
} from '../camera/vision-geometry.js';
import type { CameraCorrection, ScreenPoint, Vector3 } from '../contracts.js';
import {
  type EnvelopeBoundary,
  deriveProbeEnvelope,
} from './camera-envelope.js';
import { projectProbeScreens } from './probe-derivation.js';

export const cameraRoles = ['overhead', 'side'] as const;
type Role = (typeof cameraRoles)[number];
type Stereo<T> = Record<Role, T>;

export interface ProbeMarker {
  id: number;
  purpose: 'fit' | 'check';
  /** Black marker corners in page CSS pixels and corresponding raw image pixels. */
  page: readonly ScreenPoint[];
  image: readonly ScreenPoint[];
}
export interface ProbeMarkerView {
  width: number;
  height: number;
  capturedAt: number;
  markers: readonly ProbeMarker[];
}
export interface ProbeScreenMarkers extends Stereo<ProbeMarkerView> {
  contextKey: string;
}
export interface MarkerObservation extends Stereo<ScreenPoint> {
  tip: Vector3;
}
export interface MarkerProbeInput {
  correction: CameraCorrection;
  additionalCorrections?: readonly CameraCorrection[];
  cameraIds: { overhead: string; side: string };
  workAreaCorners?: readonly ScreenPoint[];
}

/** Diagnostics only. A passing shadow candidate has no motion authority. */
export class MarkerProbeFailure extends Error {}

export function finitePoint(p: ScreenPoint | undefined): p is ScreenPoint {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
}
function markerMatrix(markers: readonly ProbeMarker[]) {
  return computeHomography(
    markers.flatMap((m) => [...m.page]),
    markers.flatMap((m) => [...m.image]),
  );
}
function cornerError(
  matrix: number[],
  markers: readonly ProbeMarker[],
  inverse = false,
) {
  return Math.max(
    ...markers.flatMap((m) =>
      m.page.map((p, i) =>
        inverse
          ? pointDistance(p, applyHomography(matrix, m.image[i]))
          : pointDistance(m.image[i], applyHomography(matrix, p)),
      ),
    ),
  );
}
export interface MarkerPageFit {
  /** Transforms from page CSS pixels to raw full-frame pixels. */
  matrix: number[];
  leaveOneMarkerOut: number[][];
  checkImagePx: number;
  checkCssPx: number;
}

export type MarkerFrameUse = 'independent-tip' | 'page-recheck';

function markerGroups(view: ProbeMarkerView, minimumFit: 3 | 4) {
  const { markers, width, height } = view;
  const fit = markers.filter((m) => m.purpose === 'fit');
  const check = markers.filter((m) => m.purpose === 'check');
  if (
    fit.length < minimumFit ||
    fit.length > 4 ||
    !check.length ||
    new Set(markers.map((m) => m.id)).size !== markers.length ||
    !markers.every(
      (m) =>
        m.page.length === 4 &&
        m.image.length === 4 &&
        [...m.page, ...m.image].every(finitePoint) &&
        isConvexQuad([...m.image]) &&
        isConvexQuad([...m.page]),
    )
  )
    throw new MarkerProbeFailure('marker-coverage');
  const centres = fit.map((m) => centroid(m.image));
  const centre = centroid(centres);
  centres.sort(
    (a, b) =>
      Math.atan2(a.y - centre.y, a.x - centre.x) -
      Math.atan2(b.y - centre.y, b.x - centre.x),
  );
  // A handful of codes occupying a tiny sliver gives an ill-conditioned perspective estimate.
  if (
    (centres.length === 4 && !isConvexQuad(centres)) ||
    polygonArea(centres) < width * height * 0.01
  )
    throw new MarkerProbeFailure('marker-coverage');
  return { fit, check };
}

/** Each fit code is one independent group. The separate check codes never enter the fit. */
export function fitMarkerPage(view: ProbeMarkerView): MarkerPageFit {
  const { fit, check } = markerGroups(view, 4);
  const matrix = markerMatrix(fit);
  const checkImagePx = cornerError(matrix, check);
  const checkCssPx = cornerError(invertHomography(matrix), check, true);
  if (!(checkImagePx <= 4 && checkCssPx <= 8 && cornerError(matrix, fit) <= 4))
    throw new MarkerProbeFailure('marker-fit');
  const leaveOneMarkerOut = fit.map((held, i) => {
    const alternative = markerMatrix(fit.filter((_, j) => j !== i));
    if (!(cornerError(alternative, [held]) <= 8))
      throw new MarkerProbeFailure('marker-fit');
    return alternative;
  });
  return { matrix, leaveOneMarkerOut, checkImagePx, checkCssPx };
}

export function confirmMarkerPage(
  view: ProbeMarkerView,
  frozen: MarkerPageFit,
) {
  const { fit } = markerGroups(view, 3);
  // Every incoming original corner is a new witness for the frozen camera/page mapping.
  if (!(cornerError(frozen.matrix, view.markers) <= 4))
    throw new MarkerProbeFailure('marker-drift');
  return fit.length === 4;
}

export function centroid(points: readonly ScreenPoint[]) {
  return {
    x: points.reduce((n, p) => n + p.x, 0) / points.length,
    y: points.reduce((n, p) => n + p.y, 0) / points.length,
  };
}

interface CameraModel {
  homography: number[];
  inverse: number[];
  towardCamera: ScreenPoint;
}

function fitCamera(
  anchors: readonly MarkerObservation[],
  role: Role,
  pageToImage: number[],
  view: ProbeMarkerView,
): CameraModel {
  const imageToPage = invertHomography(pageToImage);
  const rectifiedTips = anchors.map((a) =>
    applyHomography(imageToPage, {
      x: (a[role].x * view.width) / 1000,
      y: (a[role].y * view.height) / 1000,
    }),
  );
  const xy = anchors.map((a) => [a.tip.x, a.tip.y, 1]);
  const affineX = solveLinearSystem(
    xy,
    rectifiedTips.map((p) => p.x),
  );
  const affineY = solveLinearSystem(
    xy,
    rectifiedTips.map((p) => p.y),
  );
  // H = normalizeImage * pageToImage * affineRobotToPage. Fix projective sign
  // and depth scale at the centre of the three measured, positive-depth points.
  const scales = [1000 / view.width, 1000 / view.height, 1];
  const h = pageToImage.map((_, index) => {
    const row = Math.floor(index / 3);
    const col = index % 3;
    return (
      scales[row] *
      (pageToImage[3 * row] * affineX[col] +
        pageToImage[3 * row + 1] * affineY[col] +
        (col === 2 ? pageToImage[3 * row + 2] : 0))
    );
  });
  const depth = (p: ScreenPoint) => h[6] * p.x + h[7] * p.y + h[8];
  const centre = centroid(anchors.map((a) => a.tip));
  const hCentre = depth(centre);
  const homography = h.map((v) => v / hCentre);
  const depths = anchors.map((a) => depth(a.tip) / hCentre);
  const length = Math.hypot(homography[6], homography[7]);
  if (
    !homography.every(Number.isFinite) ||
    !(
      Math.min(...depths) > 0.1 &&
      Math.max(...depths) - Math.min(...depths) >= 0.01 &&
      length > 0
    )
  )
    throw new MarkerProbeFailure('unstable-direction');
  const origin = applyHomography(homography, centre);
  const a = homography[0] - origin.x * homography[6];
  const b = homography[1] - origin.x * homography[7];
  const c = homography[3] - origin.y * homography[6];
  const d = homography[4] - origin.y * homography[7];
  const halfTrace = (a * a + b * b + c * c + d * d) / 2;
  const det = a * d - b * c;
  const major =
    halfTrace + Math.sqrt(Math.max(0, halfTrace * halfTrace - det * det));
  if (!(Math.abs(det) / major >= 0.025))
    throw new MarkerProbeFailure('unstable-direction');
  return {
    homography,
    inverse: invertHomography(homography),
    towardCamera: { x: -homography[6] / length, y: -homography[7] / length },
  };
}
export interface MarkerPlane {
  cameras: Stereo<CameraModel>;
  quads: ScreenPoint[][];
  boundaries: EnvelopeBoundary[];
}
export function markerPlane(
  anchors: readonly MarkerObservation[],
  pages: Stereo<number[]>,
  frame: ProbeScreenMarkers,
  input: MarkerProbeInput,
): MarkerPlane {
  const overhead = fitCamera(
    anchors,
    'overhead',
    pages.overhead,
    frame.overhead,
  );
  const side = fitCamera(anchors, 'side', pages.side, frame.side);
  const projection = projectProbeScreens(
    [input.correction, ...(input.additionalCorrections ?? [])],
    { homography: overhead.homography, validationHomographies: [] },
  );
  if (!projection?.quads.length)
    throw new MarkerProbeFailure('unstable-screen-projection');
  const { quads } = projection;
  if (
    !quads.flat().every((p) =>
      cameraRoles.every((role) => {
        const h = (role === 'overhead' ? overhead : side).homography;
        return h[6] * p.x + h[7] * p.y + h[8] > 0.1;
      }),
    )
  )
    throw new MarkerProbeFailure('unstable-screen-projection');
  const fits = cameraRoles.map((role) => ({
    role,
    towardCamera: (role === 'overhead' ? overhead : side).towardCamera,
  }));
  const boundaries = deriveProbeEnvelope({
    quads,
    fits,
    cameraIds: input.cameraIds,
  });
  if (!boundaries || boundaries.length !== 2)
    throw new MarkerProbeFailure('unstable-boundary');
  return { cameras: { overhead, side }, quads, boundaries };
}

export type MarkerPlaneReference = Pick<MarkerPlane, 'quads' | 'boundaries'>;
function signedDistance(p: ScreenPoint, b: EnvelopeBoundary) {
  return (p.x - b.point.x) * b.normal.x + (p.y - b.point.y) * b.normal.y;
}
/** Positive overrun is the dangerous side: the candidate permits more travel. */
export function compareMarkerPlanes(
  candidate: MarkerPlaneReference,
  reference: MarkerPlaneReference,
  extraPoints: readonly ScreenPoint[] = [],
) {
  if (
    candidate.quads.length !== reference.quads.length ||
    candidate.quads.some((q, i) => q.length !== reference.quads[i].length)
  )
    return;
  let maxCornerMm = 0;
  candidate.quads.forEach((quad, i) =>
    quad.forEach((p, j) => {
      maxCornerMm = Math.max(
        maxCornerMm,
        pointDistance(p, reference.quads[i][j]),
      );
    }),
  );
  const points = [
    ...reference.quads.flat(),
    ...candidate.quads.flat(),
    ...extraPoints,
  ];
  const lines = [];
  for (const role of cameraRoles) {
    const test = candidate.boundaries.find((b) => b.role === role);
    const ref = reference.boundaries.find((b) => b.role === role);
    if (!test || !ref) return;
    const errors = points.map(
      (p) => signedDistance(p, ref) - signedDistance(p, test),
    );
    lines.push({
      role,
      maxAbsoluteMm: Math.max(...errors.map(Math.abs)),
      maxOverrunMm: Math.max(0, ...errors),
      directionDegrees:
        (Math.acos(
          Math.max(
            -1,
            Math.min(
              1,
              ref.normal.x * test.normal.x + ref.normal.y * test.normal.y,
            ),
          ),
        ) *
          180) /
        Math.PI,
    });
  }
  return { maxCornerMm, lines };
}

export function tipErrors(plane: MarkerPlane, observation: MarkerObservation) {
  const measure = (role: Role) => {
    const cam = plane.cameras[role];
    const h = cam.homography;
    if (!(h[6] * observation.tip.x + h[7] * observation.tip.y + h[8] > 0.1))
      throw new MarkerProbeFailure('unstable-direction');
    const image = applyHomography(cam.homography, observation.tip);
    const bench = applyHomography(cam.inverse, observation[role]);
    return {
      image1000: pointDistance(image, observation[role]),
      benchMm: pointDistance(bench, observation.tip),
    };
  };
  return { overhead: measure('overhead'), side: measure('side') };
}
