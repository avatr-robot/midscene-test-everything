import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import type {
  ReferenceLandingAxisConstraint,
  ReferenceLandingPrediction,
  WebPoint,
} from '../assisted-contracts.js';
import type { CartesianPose } from '../contracts.js';
import { quaternionDistance } from '../domain.js';

const SCALE_MM = 50;
const MAX_SAMPLE_AGE_MS = 90_000;
const MAX_SAMPLE_DISTANCE_MM = 175;
const MIN_RADIUS = 25;

export interface ReferenceLandingSample {
  pose: CartesianPose;
  axes: readonly ReferenceLandingAxisConstraint[];
  capturedAt: number;
  mappingEpoch: number;
}

export function sameLandingPlane(a: CartesianPose, b: CartesianPose) {
  return (
    Math.abs(a.positionMm.z - b.positionMm.z) <= 0.2 &&
    quaternionDistance(a.orientation, b.orientation) <= 0.01
  );
}

function fitScreenLines(
  samples: readonly ReferenceLandingSample[],
  origin: CartesianPose,
) {
  const rows = samples.flatMap(({ pose, axes }) => {
    const x = (pose.positionMm.x - origin.positionMm.x) / SCALE_MM;
    const y = (pose.positionMm.y - origin.positionMm.y) / SCALE_MM;
    return axes.map(({ normal: { x: a, y: b }, offset, noise }) =>
      [a * x, a * y, b * x, b * y, a, b, offset].map((v) => v / noise),
    );
  });
  const columns = [0, 1, 2, 3, 4, 5];
  const norms = columns.map((i) =>
    Math.sqrt(rows.reduce((sum, row) => sum + row[i] ** 2, 0)),
  );
  if (rows.length < 6 || norms.some((v) => !Number.isFinite(v) || v < 1e-6))
    return;
  const design = rows.map((row) => columns.map((i) => row[i] / norms[i]));
  const gram = columns.map((i) =>
    columns.map((j) => design.reduce((sum, row) => sum + row[i] * row[j], 0)),
  );
  const solve = (rhs: number[]) =>
    solveLinearSystem(gram, rhs).map((v, i) => v / norms[i]);
  try {
    const coefficients = solve(
      columns.map((i) =>
        design.reduce((sum, row, j) => sum + row[i] * rows[j][6], 0),
      ),
    );
    if (!coefficients.every(Number.isFinite)) return;
    const [a, b, c, d, x, y] = coefficients;
    const determinant = a * d - b * c;
    const area = Math.hypot(a, c) * Math.hypot(b, d);
    if (area < 1 || Math.abs(determinant) < area * 0.25) return;
    const toRobot = (delta: WebPoint) => ({
      x: (SCALE_MM * (d * delta.x - b * delta.y)) / determinant,
      y: (SCALE_MM * (a * delta.y - c * delta.x)) / determinant,
    });
    const residual = Math.sqrt(
      rows.reduce((sum, row) => {
        const fitted = columns.reduce(
          (v, i) => v + row[i] * coefficients[i],
          0,
        );
        return sum + (fitted - row[6]) ** 2;
      }, 0) / rows.length,
    );
    if (!Number.isFinite(residual) || residual > 2.5) return;
    const covX = solve(columns.map((i) => (i === 4 ? 1 / norms[4] : 0)));
    const covY = solve(columns.map((i) => (i === 5 ? 1 / norms[5] : 0)));
    const varianceX = covX[4];
    const varianceY = covY[5];
    const covariance = covX[5];
    const spread = Math.sqrt(
      (varianceX +
        varianceY +
        Math.hypot(varianceX - varianceY, 2 * covariance)) /
        2,
    );
    const weakAngle = 0.5 * Math.atan2(2 * covariance, varianceX - varianceY);
    if (!Number.isFinite(spread)) return;
    return {
      point: { x, y },
      radius: 2 * Math.max(1, residual) * spread,
      toRobot,
      weakDirection: toRobot({
        x: Math.cos(weakAngle),
        y: Math.sin(weakAngle),
      }),
    };
  } catch {
    // A poorly observed motion direction makes the normalized system singular.
  }
}

/** Fit the landing plane directly from camera lines and actual stopped XY poses. */
export function estimateLandingMotion(
  history: readonly ReferenceLandingSample[],
  current: CartesianPose,
  capturedAfter?: number,
) {
  const latest = history.at(-1);
  if (!latest) return;
  const samples = history.filter(
    (sample) =>
      sample.mappingEpoch === latest.mappingEpoch &&
      (capturedAfter ?? latest.capturedAt) - sample.capturedAt <=
        MAX_SAMPLE_AGE_MS &&
      sameLandingPlane(sample.pose, current) &&
      Math.hypot(
        sample.pose.positionMm.x - current.positionMm.x,
        sample.pose.positionMm.y - current.positionMm.y,
      ) <= MAX_SAMPLE_DISTANCE_MM,
  );
  if (samples.length < 4) return;
  const fit = fitScreenLines(samples, current);
  if (!fit) return;
  let radius = Math.max(MIN_RADIUS, fit.radius);
  let checked = 0;
  const independentFits: NonNullable<ReturnType<typeof fitScreenLines>>[] = [];
  for (const [index, sample] of samples.entries()) {
    const independent = fitScreenLines(
      samples.filter((_, other) => other !== index),
      current,
    );
    if (!independent) continue;
    const difference = Math.hypot(
      fit.point.x - independent.point.x,
      fit.point.y - independent.point.y,
    );
    radius = Math.max(radius, 2 * difference);
    independentFits.push(independent);
    if (sample.axes.length === 2) checked++;
  }
  if (checked < 2) return;
  const prediction: ReferenceLandingPrediction = {
    point: fit.point,
    radius,
    mappingEpoch: latest.mappingEpoch,
  };
  const toward = (target: WebPoint) => {
    const step = fit.toRobot({
      x: target.x - fit.point.x,
      y: target.y - fit.point.y,
    });
    const length = Math.hypot(step.x, step.y);
    return independentFits.every((model) => {
      const other = model.toRobot({
        x: target.x - model.point.x,
        y: target.y - model.point.y,
      });
      return (
        step.x * other.x + step.y * other.y >=
        0.85 * length * Math.hypot(other.x, other.y)
      );
    })
      ? step
      : undefined;
  };
  return { ...fit, prediction, toward };
}

export function axesSupportLanding(
  axes: readonly ReferenceLandingAxisConstraint[],
  prediction: ReferenceLandingPrediction,
) {
  return (
    axes.length > 0 &&
    axes.every(
      ({ normal, offset, noise }) =>
        Math.abs(
          normal.x * prediction.point.x +
            normal.y * prediction.point.y -
            offset,
        ) <=
        2 * noise,
    )
  );
}
