import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import type { ScreenPoint, Vector3 } from '../contracts.js';

type ProjectionRow = readonly [number, number, number, number];
type Projection = readonly [ProjectionRow, ProjectionRow, ProjectionRow];
type StereoImages = { overhead: ScreenPoint; side: ScreenPoint };
type CameraRole = keyof StereoImages;

export type StereoCameraSample = StereoImages & { tip: Vector3 };

export interface CameraProjectionObservation {
  /** Observed point in robot-base millimetres. */
  tip: Vector3;
  /** Its pixel location on the full-frame 0–1000 grid. */
  pixel: ScreenPoint;
}

export interface StereoCameraFit {
  /** Robot-base millimetres to full-frame coordinates on the 0–1000 grid. */
  projection: Projection;
  position: Vector3;
  rmsError: number;
  holdoutRmsError: number;
}

export interface StereoCameraModel {
  overhead: StereoCameraFit;
  side: StereoCameraFit;
  sampleCount: number;
  inlierCount: number;
}

const MIN_SAMPLES = 12;
const MIN_HEIGHT_SPAN_MM = 10;
const MIN_XY_VARIANCE_MM2 = 16;
const MIN_LIVE_SAMPLES = 4;
const MIN_LIVE_XY_SPAN_MM = 25;
const LIVE_XY_POSITION_TOLERANCE_MM = 0.5;
const MAX_FIT_RMS = 7;
const MAX_HOLDOUT_ERROR = 15;
const MIN_RAY_ANGLE_DEG = 3;
const MAX_POINT_REPROJECTION_ERROR = 8;

function imagePoint({ x, y }: ScreenPoint) {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    x <= 1000 &&
    y >= 0 &&
    y <= 1000
  );
}

function validSample({ tip, overhead, side }: StereoCameraSample) {
  return (
    [tip.x, tip.y, tip.z].every(Number.isFinite) &&
    imagePoint(overhead) &&
    imagePoint(side)
  );
}

function validProjectionObservation({
  tip,
  pixel,
}: CameraProjectionObservation) {
  return [tip.x, tip.y, tip.z].every(Number.isFinite) && imagePoint(pixel);
}

function projectionObservations(
  samples: readonly StereoCameraSample[],
  role: CameraRole,
): CameraProjectionObservation[] {
  return samples.map((sample) => ({ tip: sample.tip, pixel: sample[role] }));
}

function compareSamplePosition(a: { tip: Vector3 }, b: { tip: Vector3 }) {
  return a.tip.z - b.tip.z || a.tip.x - b.tip.x || a.tip.y - b.tip.y;
}

function mean(values: readonly number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function rms(values: readonly number[]) {
  return Math.sqrt(mean(values.map((value) => value ** 2)));
}

function median(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)] +
      sorted[Math.floor(sorted.length / 2)]) /
    2
  );
}

function leastSquares(rows: readonly number[][], values: readonly number[]) {
  const columns = rows[0].map((_, index) => rows.map((row) => row[index]));
  const dot = (a: readonly number[], b: readonly number[]) =>
    a.reduce((sum, value, index) => sum + value * b[index], 0);
  return solveLinearSystem(
    columns.map((a) => columns.map((b) => dot(a, b))),
    columns.map((column) => dot(column, values)),
  );
}

function hasXYCoverage(points: readonly ScreenPoint[]) {
  const cx = mean(points.map(({ x }) => x));
  const cy = mean(points.map(({ y }) => y));
  const xx = mean(points.map(({ x }) => (x - cx) ** 2));
  const yy = mean(points.map(({ y }) => (y - cy) ** 2));
  const xy = mean(points.map(({ x, y }) => (x - cx) * (y - cy)));
  return (xx + yy - Math.hypot(xx - yy, 2 * xy)) / 2 >= MIN_XY_VARIANCE_MM2;
}

function coverage(samples: readonly { tip: Vector3 }[]) {
  if (samples.length < MIN_SAMPLES) return false;
  const heights = samples.map(({ tip }) => tip.z).sort((a, b) => a - b);
  const quartile = Math.floor(heights.length / 4);
  // A few lifted observations over one otherwise flat sweep give a weak fit.
  if (
    heights[heights.length - quartile - 1] - heights[quartile] <
    MIN_HEIGHT_SPAN_MM
  )
    return false;
  return hasXYCoverage(samples.map(({ tip }) => tip));
}

function project(
  projection: Projection,
  { x, y, z }: Vector3,
): ScreenPoint | undefined {
  const [u, v, depth] = projection.map(
    ([a, b, c, d]) => a * x + b * y + c * z + d,
  );
  if (!(depth > 0) || !Number.isFinite(depth)) return;
  const point = { x: u / depth, y: v / depth };
  if (Number.isFinite(point.x) && Number.isFinite(point.y)) return point;
}

function projectionError(
  projection: Projection,
  tip: Vector3,
  observed: ScreenPoint,
) {
  const predicted = project(projection, tip);
  return predicted
    ? Math.hypot(predicted.x - observed.x, predicted.y - observed.y)
    : Number.POSITIVE_INFINITY;
}

function fitProjection(
  samples: readonly CameraProjectionObservation[],
): Projection | undefined {
  const world = samples.map(({ tip }) => [tip.x, tip.y, tip.z]);
  const image = samples.map(({ pixel }) => [pixel.x, pixel.y]);
  const centroid = (points: number[][]) =>
    points[0].map((_, index) => mean(points.map((point) => point[index])));
  const worldCenter = centroid(world);
  const imageCenter = centroid(image);
  const centered = (points: number[][], center: number[]) =>
    points.map((p) => p.map((value, index) => value - center[index]));
  const centeredWorld = centered(world, worldCenter);
  const centeredImage = centered(image, imageCenter);
  const worldScale =
    Math.sqrt(3) / rms(centeredWorld.map((point) => Math.hypot(...point)));
  const imageScale =
    Math.SQRT2 / rms(centeredImage.map((point) => Math.hypot(...point)));
  if (![worldScale, imageScale].every(Number.isFinite)) return;

  // Solve with unit depth at the normalized world centroid.
  const equations: number[][] = [];
  const values: number[] = [];
  for (const [index, point] of centeredWorld.entries()) {
    const [x, y, z] = point.map((value) => value * worldScale);
    const [u, v] = centeredImage[index].map((value) => value * imageScale);
    equations.push(
      [x, y, z, 1, 0, 0, 0, 0, -u * x, -u * y, -u * z],
      [0, 0, 0, 0, x, y, z, 1, -v * x, -v * y, -v * z],
    );
    values.push(u, v);
  }
  try {
    const p = leastSquares(equations, values);
    const denormalize = (
      a: number,
      b: number,
      c: number,
      d: number,
    ): ProjectionRow => {
      const x = a * worldScale;
      const y = b * worldScale;
      const z = c * worldScale;
      return [
        x,
        y,
        z,
        d - x * worldCenter[0] - y * worldCenter[1] - z * worldCenter[2],
      ];
    };
    const depth = denormalize(p[8], p[9], p[10], 1);
    const imageRow = (index: number, i: number): ProjectionRow => {
      const row = denormalize(
        p[index],
        p[index + 1],
        p[index + 2],
        p[index + 3],
      );
      const value = (j: number) =>
        row[j] / imageScale + imageCenter[i] * depth[j];
      return [value(0), value(1), value(2), value(3)];
    };
    const projection: Projection = [imageRow(0, 0), imageRow(4, 1), depth];
    if (samples.every(({ tip }) => project(projection, tip))) return projection;
  } catch {
    // A coplanar or singular sample set cannot determine this projection.
  }
}

function projectionCentre(projection: Projection): Vector3 | undefined {
  try {
    const [x, y, z] = solveLinearSystem(
      projection.map((row) => row.slice(0, 3)),
      projection.map((row) => -row[3]),
    );
    if ([x, y, z].every(Number.isFinite)) return { x, y, z };
  } catch {
    // A singular camera projection has no finite lens centre.
  }
}

function fitCamera(
  samples: readonly CameraProjectionObservation[],
): StereoCameraFit | undefined {
  const projection = fitProjection(samples);
  if (!projection) return;
  const rmsError = rms(
    samples.map(({ tip, pixel }) => projectionError(projection, tip, pixel)),
  );
  if (!(rmsError <= MAX_FIT_RMS)) return;
  const holdoutErrors: number[] = [];
  for (let fold = 0; fold < 3; fold++) {
    const validation = fitProjection(
      samples.filter((_, index) => index % 3 !== fold),
    );
    if (!validation) return;
    for (const [index, { tip, pixel }] of samples.entries()) {
      if (index % 3 === fold)
        holdoutErrors.push(projectionError(validation, tip, pixel));
    }
  }
  const holdoutRmsError = rms(holdoutErrors);
  if (
    !(holdoutRmsError <= MAX_FIT_RMS) ||
    holdoutErrors.some((error) => error > MAX_HOLDOUT_ERROR)
  )
    return;
  const position = projectionCentre(projection);
  if (position) return { projection, position, rmsError, holdoutRmsError };
}

function validScreenCorners(corners: readonly CameraProjectionObservation[]) {
  if (corners.length !== 4 || !corners.every(validProjectionObservation))
    return false;
  const world = new Set(corners.map(({ tip }) => `${tip.x},${tip.y},${tip.z}`));
  const image = new Set(corners.map(({ pixel }) => `${pixel.x},${pixel.y}`));
  return world.size === 4 && image.size === 4;
}

/** Fit a lens centre with the full geometry and with each screen left out in turn. */
export function fitCameraPositionFromScreenProbes(
  probeSamples: readonly CameraProjectionObservation[],
  screenSamples: readonly (readonly CameraProjectionObservation[])[],
): readonly Vector3[] | undefined {
  if (
    !probeSamples.length ||
    !probeSamples.every(validProjectionObservation) ||
    screenSamples.length < 2 ||
    !screenSamples.every(validScreenCorners)
  )
    return;
  const observations = [...probeSamples, ...screenSamples.flat()].sort(
    compareSamplePosition,
  );
  if (!coverage(observations)) return;
  const fit = fitCamera(observations);
  if (!fit) return;
  const centres = [fit.position];
  for (const [index, heldOut] of screenSamples.entries()) {
    const training = [
      ...probeSamples,
      ...screenSamples.filter((_, i) => i !== index).flat(),
    ].sort(compareSamplePosition);
    // Validate the omitted screen as a group using the projection that never
    // saw its corners. It still has to place all training and held-out points
    // in front of the lens, even when the omitted screen reduces Z coverage.
    const projection = fitProjection(training);
    if (
      !projection ||
      !heldOut.every(
        ({ tip, pixel }) =>
          projectionError(projection, tip, pixel) <= MAX_HOLDOUT_ERROR,
      )
    )
      return;
    const centre = projectionCentre(projection);
    if (!centre) return;
    centres.push(centre);
  }
  return centres;
}

/** Fit a fixed camera pair from visible stylus observations at several heights. */
export function fitStereoCameraModel(
  samples: readonly StereoCameraSample[],
): StereoCameraModel | undefined {
  const valid = samples.filter(validSample);
  if (!coverage(valid)) return;
  const overheadDraft = fitProjection(
    projectionObservations(valid, 'overhead'),
  );
  const sideDraft = fitProjection(projectionObservations(valid, 'side'));
  if (!overheadDraft || !sideDraft) return;
  const errors = valid.map(({ tip, overhead, side }) =>
    Math.max(
      projectionError(overheadDraft, tip, overhead),
      projectionError(sideDraft, tip, side),
    ),
  );
  const middle = median(errors);
  const spread = median(errors.map((error) => Math.abs(error - middle)));
  const cutoff = Math.max(5, Math.min(12, middle + 4 * spread));
  const inliers = valid
    .filter((_, index) => errors[index] <= cutoff)
    .sort(compareSamplePosition);
  if (inliers.length < 0.75 * valid.length || !coverage(inliers)) return;
  const overhead = fitCamera(projectionObservations(inliers, 'overhead'));
  const side = fitCamera(projectionObservations(inliers, 'side'));
  if (overhead && side)
    return {
      overhead,
      side,
      sampleCount: valid.length,
      inlierCount: inliers.length,
    };
}

/** Confirm both cached cameras against fresh, independently observed poses. */
export function stereoCameraMatchesLive(
  model: StereoCameraModel,
  observations: readonly StereoCameraSample[],
): boolean {
  if (
    observations.length < MIN_LIVE_SAMPLES ||
    !observations.every(validSample)
  )
    return false;
  const positions: ScreenPoint[] = [];
  let spanMm = 0;
  for (const { tip } of observations) {
    const distances = positions.map(({ x, y }) =>
      Math.hypot(tip.x - x, tip.y - y),
    );
    if (distances.some((distance) => distance <= LIVE_XY_POSITION_TOLERANCE_MM))
      continue;
    positions.push(tip);
    spanMm = Math.max(spanMm, ...distances);
  }
  return (
    positions.length >= MIN_LIVE_SAMPLES &&
    spanMm >= MIN_LIVE_XY_SPAN_MM &&
    hasXYCoverage(positions) &&
    observations.every(
      ({ tip, overhead, side }) =>
        projectionError(model.overhead.projection, tip, overhead) <=
          MAX_POINT_REPROJECTION_ERROR &&
        projectionError(model.side.projection, tip, side) <=
          MAX_POINT_REPROJECTION_ERROR,
    )
  );
}

/** Reconstruct a visible point when both cameras agree and have separate rays. */
export function triangulateStereoPoint(
  model: StereoCameraModel,
  images: StereoImages,
) {
  if (!imagePoint(images.overhead) || !imagePoint(images.side)) return;
  const rows: number[][] = [];
  const values: number[] = [];
  for (const role of ['overhead', 'side'] as const) {
    const [u, v, depth] = model[role].projection;
    const { x, y } = images[role];
    for (const [row, coordinate] of [
      [u, x],
      [v, y],
    ] as const) {
      const equation = row.map(
        (coefficient, index) => coefficient - coordinate * depth[index],
      );
      const scale = Math.hypot(...equation.slice(0, 3));
      if (!(scale > 0) || !Number.isFinite(scale)) return;
      rows.push(equation.slice(0, 3).map((value) => value / scale));
      values.push(-equation[3] / scale);
    }
  }
  try {
    const [x, y, z] = leastSquares(rows, values);
    const point = { x, y, z };
    const ray = (position: Vector3) => [
      x - position.x,
      y - position.y,
      z - position.z,
    ];
    const a = ray(model.overhead.position);
    const b = ray(model.side.position);
    const cosine =
      Math.abs(a.reduce((sum, value, index) => sum + value * b[index], 0)) /
      (Math.hypot(...a) * Math.hypot(...b));
    const angleDeg = (Math.acos(Math.min(1, cosine)) * 180) / Math.PI;
    if (!(angleDeg >= MIN_RAY_ANGLE_DEG)) return;
    const reprojectionError = {
      overhead: projectionError(
        model.overhead.projection,
        point,
        images.overhead,
      ),
      side: projectionError(model.side.projection, point, images.side),
    };
    if (
      Math.max(reprojectionError.overhead, reprojectionError.side) <=
      MAX_POINT_REPROJECTION_ERROR
    )
      return { point, angleDeg, reprojectionError };
  } catch {
    // A singular ray intersection cannot resolve a point.
  }
}
