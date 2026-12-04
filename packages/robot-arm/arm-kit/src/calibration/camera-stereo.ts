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

type FoldPointSource =
  | { source: 'probe'; probeIndex: number }
  | { source: 'screen'; screenIndex: number; cornerIndex: number };

interface FoldCameraObservation extends CameraProjectionObservation {
  foldSource?: FoldPointSource;
}

export type ScreenLensFoldPoint = FoldPointSource & {
  fold: number;
  /** Coordinates and error on the full-frame 0–1000 grid. */
  observed: ScreenPoint;
  predicted: ScreenPoint | null;
  error: number | null;
};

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

interface CameraSampleDistribution {
  sampleCount: number;
  xSpanMm: number;
  ySpanMm: number;
  zSpanMm: number;
  middleHeightSpanMm: number;
  minorXYVarianceMm2: number;
}

type ScreenHoldoutFailure =
  | 'screen-holdout-projection'
  | 'screen-holdout-error'
  | 'screen-holdout-lens-centre';

interface ScreenHoldoutDiagnostics {
  screenIndex: number;
  trainingCoverage: CameraSampleDistribution;
  /** Errors in full-frame 0–1000 coordinates, in input corner order. */
  cornerErrors?: (number | null)[];
  maxError: number | null;
  worstCornerIndex?: number;
  failure?: ScreenHoldoutFailure;
}

export interface ScreenLensFitDiagnostics {
  probeSampleCount?: number;
  screenCornerCounts?: number[];
  invalidProbeCount?: number;
  invalidScreenIndexes?: number[];
  stylusDistribution?: CameraSampleDistribution;
  coverage?: CameraSampleDistribution;
  fitRms?: number | null;
  holdoutRms?: number | null;
  holdoutMax?: number | null;
  failedFold?: number;
  worstFoldPoint?: ScreenLensFoldPoint;
  screenHoldouts?: ScreenHoldoutDiagnostics[];
  failedScreenIndex?: number;
  failure?:
    | 'invalid-observations'
    | 'sample-count'
    | 'height-coverage'
    | 'xy-coverage'
    | 'projection'
    | 'fit-error'
    | 'fold-projection'
    | 'fold-error'
    | 'lens-centre'
    | ScreenHoldoutFailure;
}

export interface ScreenLensFitLimits {
  readonly minSampleCount: number;
  readonly minMiddleHeightSpanMm: number;
  readonly minMinorXYVarianceMm2: number;
  /** Full fit RMS in full-frame 0–1000 coordinates. */
  readonly maxRms: number;
  /** RMS and single-point limits for the interleaved validation folds. */
  readonly maxHoldoutRms: number;
  readonly maxHoldoutError: number;
  /** Single-corner limit when the entire screen is withheld. */
  readonly maxScreenHoldoutError: number;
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

export const screenLensFitLimits = {
  minSampleCount: MIN_SAMPLES,
  minMiddleHeightSpanMm: MIN_HEIGHT_SPAN_MM,
  minMinorXYVarianceMm2: MIN_XY_VARIANCE_MM2,
  maxRms: MAX_FIT_RMS,
  maxHoldoutRms: MAX_FIT_RMS,
  maxHoldoutError: MAX_HOLDOUT_ERROR,
  maxScreenHoldoutError: MAX_HOLDOUT_ERROR,
} as const satisfies ScreenLensFitLimits;

export const postCalibrationScreenLensFitLimits = {
  minSampleCount: 11,
  minMiddleHeightSpanMm: 8,
  minMinorXYVarianceMm2: 14,
  maxRms: 7.5,
  maxHoldoutRms: 8.5,
  maxHoldoutError: 32,
  maxScreenHoldoutError: 30,
} as const satisfies ScreenLensFitLimits;

/** Exploratory geometry for camera previews. Motion limits use the fit policy above. */
export const postCalibrationScreenLensPreviewLimits = {
  minSampleCount: 10,
  minMiddleHeightSpanMm: 5,
  minMinorXYVarianceMm2: 9,
  maxRms: 10,
  maxHoldoutRms: 12,
  maxHoldoutError: 40,
  maxScreenHoldoutError:
    postCalibrationScreenLensFitLimits.maxScreenHoldoutError,
} as const satisfies ScreenLensFitLimits;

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

function minorXYVariance(points: readonly ScreenPoint[]) {
  const cx = mean(points.map(({ x }) => x));
  const cy = mean(points.map(({ y }) => y));
  const xx = mean(points.map(({ x }) => (x - cx) ** 2));
  const yy = mean(points.map(({ y }) => (y - cy) ** 2));
  const xy = mean(points.map(({ x, y }) => (x - cx) * (y - cy)));
  return (xx + yy - Math.hypot(xx - yy, 2 * xy)) / 2;
}

function middleHeightSpan(points: readonly Vector3[]) {
  const heights = points.map(({ z }) => z).sort((a, b) => a - b);
  const quartile = Math.floor(heights.length / 4);
  // A few lifted observations over one otherwise flat sweep give a weak fit.
  return heights[heights.length - quartile - 1] - heights[quartile];
}

function sampleDistribution(
  points: readonly Vector3[],
  middleHeightSpanMm = middleHeightSpan(points),
  minorXYVarianceMm2 = minorXYVariance(points),
): CameraSampleDistribution {
  const span = (axis: keyof Vector3) => {
    const values = points.map((point) => point[axis]);
    return Math.max(...values) - Math.min(...values);
  };
  return {
    sampleCount: points.length,
    xSpanMm: span('x'),
    ySpanMm: span('y'),
    zSpanMm: span('z'),
    middleHeightSpanMm,
    minorXYVarianceMm2,
  };
}

function coverage(
  samples: readonly { tip: Vector3 }[],
  diagnostics?: ScreenLensFitDiagnostics,
  limits: ScreenLensFitLimits = screenLensFitLimits,
) {
  if (samples.length < limits.minSampleCount && !diagnostics) return false;
  const points = samples.map(({ tip }) => tip);
  const middleHeightSpanMm = middleHeightSpan(points);
  if (middleHeightSpanMm < limits.minMiddleHeightSpanMm && !diagnostics)
    return false;
  const minorXYVarianceMm2 = minorXYVariance(points);
  if (diagnostics) {
    diagnostics.coverage = sampleDistribution(
      points,
      middleHeightSpanMm,
      minorXYVarianceMm2,
    );
    diagnostics.failure =
      samples.length < limits.minSampleCount
        ? 'sample-count'
        : middleHeightSpanMm < limits.minMiddleHeightSpanMm
          ? 'height-coverage'
          : minorXYVarianceMm2 >= limits.minMinorXYVarianceMm2
            ? undefined
            : 'xy-coverage';
  }
  return (
    samples.length >= limits.minSampleCount &&
    middleHeightSpanMm >= limits.minMiddleHeightSpanMm &&
    minorXYVarianceMm2 >= limits.minMinorXYVarianceMm2
  );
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

/** Approximate image positions for ranking optional observations. Fit uses measured pixels. */
export function estimateCameraImageProjection(
  samples: readonly CameraProjectionObservation[],
) {
  if (
    samples.length < MIN_SAMPLES ||
    !samples.every(validProjectionObservation)
  )
    return;
  const projection = fitProjection(samples);
  if (!projection) return;
  return (tip: Vector3) => {
    const estimated = project(projection, tip);
    return estimated && imagePoint(estimated) ? estimated : undefined;
  };
}

function fitCamera(
  samples: readonly FoldCameraObservation[],
  diagnostics?: ScreenLensFitDiagnostics,
  limits: ScreenLensFitLimits = screenLensFitLimits,
): StereoCameraFit | undefined {
  const projection = fitProjection(samples);
  if (!projection) {
    if (diagnostics) diagnostics.failure = 'projection';
    return;
  }
  const rmsError = rms(
    samples.map(({ tip, pixel }) => projectionError(projection, tip, pixel)),
  );
  if (diagnostics)
    diagnostics.fitRms = Number.isFinite(rmsError) ? rmsError : null;
  if (!(rmsError <= limits.maxRms)) {
    if (diagnostics) diagnostics.failure = 'fit-error';
    return;
  }
  const holdoutErrors: number[] = [];
  let largestError = Number.NEGATIVE_INFINITY;
  for (let fold = 0; fold < 3; fold++) {
    const validation = fitProjection(
      samples.filter((_, index) => index % 3 !== fold),
    );
    if (!validation) {
      if (diagnostics) {
        diagnostics.failure = 'fold-projection';
        diagnostics.failedFold = fold;
      }
      return;
    }
    for (const [index, { tip, pixel, foldSource }] of samples.entries()) {
      if (index % 3 !== fold) continue;
      const predicted = project(validation, tip);
      const error = predicted
        ? Math.hypot(predicted.x - pixel.x, predicted.y - pixel.y)
        : Number.POSITIVE_INFINITY;
      holdoutErrors.push(error);
      if (diagnostics && foldSource && error > largestError) {
        largestError = error;
        diagnostics.worstFoldPoint = {
          ...foldSource,
          fold,
          observed: pixel,
          predicted: predicted ?? null,
          error: Number.isFinite(error) ? error : null,
        };
      }
    }
  }
  const holdoutRmsError = rms(holdoutErrors);
  if (diagnostics) {
    const holdoutMax = Math.max(...holdoutErrors);
    diagnostics.holdoutRms = Number.isFinite(holdoutRmsError)
      ? holdoutRmsError
      : null;
    diagnostics.holdoutMax = Number.isFinite(holdoutMax) ? holdoutMax : null;
  }
  if (
    !(holdoutRmsError <= limits.maxHoldoutRms) ||
    holdoutErrors.some((error) => !(error <= limits.maxHoldoutError))
  ) {
    if (diagnostics) diagnostics.failure = 'fold-error';
    return;
  }
  const position = projectionCentre(projection);
  if (position) return { projection, position, rmsError, holdoutRmsError };
  if (diagnostics) diagnostics.failure = 'lens-centre';
}

function validScreenCorners(corners: readonly CameraProjectionObservation[]) {
  if (corners.length !== 4 || !corners.every(validProjectionObservation))
    return false;
  const world = new Set(corners.map(({ tip }) => `${tip.x},${tip.y},${tip.z}`));
  const image = new Set(corners.map(({ pixel }) => `${pixel.x},${pixel.y}`));
  return world.size === 4 && image.size === 4;
}

function fitScreenHoldout(
  training: readonly CameraProjectionObservation[],
  heldOut: readonly CameraProjectionObservation[],
  maxHoldoutError: number,
  diagnostics?: ScreenHoldoutDiagnostics,
): { centre: Vector3 } | { failure: ScreenHoldoutFailure } {
  // Estimate the projection without the held-out corners. All training and
  // held-out points must still project in front of the lens.
  const projection = fitProjection(training);
  if (!projection) return { failure: 'screen-holdout-projection' };
  const errors = heldOut.map(({ tip, pixel }) =>
    projectionError(projection, tip, pixel),
  );
  const maxError = Math.max(...errors);
  if (diagnostics) {
    diagnostics.cornerErrors = errors.map((error) =>
      Number.isFinite(error) ? error : null,
    );
    diagnostics.maxError = Number.isFinite(maxError) ? maxError : null;
    const worstCornerIndex = errors.indexOf(maxError);
    if (worstCornerIndex >= 0) diagnostics.worstCornerIndex = worstCornerIndex;
  }
  if (!(maxError <= maxHoldoutError))
    return { failure: 'screen-holdout-error' };
  const centre = projectionCentre(projection);
  return centre ? { centre } : { failure: 'screen-holdout-lens-centre' };
}

/** Fit a lens centre with the full geometry and with each screen left out in turn. */
export function fitCameraPositionFromScreenProbes(
  probeSamples: readonly CameraProjectionObservation[],
  screenSamples: readonly (readonly CameraProjectionObservation[])[],
  diagnostics?: ScreenLensFitDiagnostics,
  limits: ScreenLensFitLimits = screenLensFitLimits,
): readonly Vector3[] | undefined {
  if (diagnostics) {
    diagnostics.worstFoldPoint = undefined;
    diagnostics.probeSampleCount = probeSamples.length;
    diagnostics.screenCornerCounts = screenSamples.map(
      (corners) => corners.length,
    );
    const validProbes = probeSamples.filter(validProjectionObservation);
    diagnostics.invalidProbeCount = probeSamples.length - validProbes.length;
    if (validProbes.length)
      diagnostics.stylusDistribution = sampleDistribution(
        validProbes.map(({ tip }) => tip),
      );
    diagnostics.invalidScreenIndexes = screenSamples.flatMap(
      (corners, index) => (validScreenCorners(corners) ? [] : [index]),
    );
  }
  if (
    !probeSamples.length ||
    !probeSamples.every(validProjectionObservation) ||
    screenSamples.length < 2 ||
    !screenSamples.every(validScreenCorners)
  ) {
    if (diagnostics) diagnostics.failure = 'invalid-observations';
    return;
  }
  const observations: FoldCameraObservation[] = diagnostics
    ? [
        ...probeSamples.map((sample, probeIndex) => ({
          ...sample,
          foldSource: { source: 'probe' as const, probeIndex },
        })),
        ...screenSamples.flatMap((samples, screenIndex) =>
          samples.map((sample, cornerIndex) => ({
            ...sample,
            foldSource: { source: 'screen' as const, screenIndex, cornerIndex },
          })),
        ),
      ]
    : [...probeSamples, ...screenSamples.flat()];
  observations.sort(compareSamplePosition);
  if (!coverage(observations, diagnostics, limits)) return;
  const fit = fitCamera(observations, diagnostics, limits);
  if (!fit) return;
  const centres = [fit.position];
  if (diagnostics) {
    diagnostics.failedScreenIndex = undefined;
    diagnostics.screenHoldouts = [];
  }
  for (const [index, heldOut] of screenSamples.entries()) {
    const training = [
      ...probeSamples,
      ...screenSamples.filter((_, i) => i !== index).flat(),
    ].sort(compareSamplePosition);
    const readout: ScreenHoldoutDiagnostics | undefined = diagnostics && {
      screenIndex: index,
      trainingCoverage: sampleDistribution(training.map(({ tip }) => tip)),
      maxError: null,
    };
    const result = fitScreenHoldout(
      training,
      heldOut,
      limits.maxScreenHoldoutError,
      readout,
    );
    if (diagnostics && readout) {
      if ('failure' in result) {
        readout.failure = result.failure;
        if (diagnostics.failedScreenIndex === undefined) {
          diagnostics.failure = result.failure;
          diagnostics.failedScreenIndex = index;
        }
      }
      diagnostics.screenHoldouts?.push(readout);
    }
    if ('centre' in result) centres.push(result.centre);
    else if (!diagnostics) return;
  }
  if (centres.length === screenSamples.length + 1) return centres;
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
    minorXYVariance(positions) >= MIN_XY_VARIANCE_MM2 &&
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
