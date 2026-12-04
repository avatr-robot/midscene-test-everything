import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import type {
  ReferenceLandingAxisConstraint,
  WebPoint,
} from '../assisted-contracts.js';
import type { CartesianPose } from '../contracts.js';
import { quaternionDistance } from '../domain.js';

const SCALE_MM = 50;
const MAX_SAMPLE_AGE_MS = 90_000;
const MAX_SAMPLE_DISTANCE_MM = 175;
const MIN_RADIUS = 25;
/** Never let one read dominate the fit: 8 page units of sigma is already noise. */
const MIN_SIGMA_UNITS = 8;
/** Used when a sample carries neither a covariance nor a measurement radius. */
const DEFAULT_SIGMA_UNITS = 60;
/** Whitened residual above which the affine motion model does not describe the walk. */
const MAX_WHITENED_RMS = 3;

export interface ReferenceLandingSample {
  pose: CartesianPose;
  /** Fused page point for this stop. It is what the motion model is fitted on. */
  point?: WebPoint;
  /** Page-space covariance of `point`, in page units squared. */
  sigma?: { xx: number; yy: number; xy: number };
  /** Measurement radius reported for `point`, when no covariance came with it. */
  radius?: number;
  /** Kept for the axis consistency check and for older callers. */
  axes?: readonly ReferenceLandingAxisConstraint[];
  capturedAt: number;
  mappingEpoch: number;
}

export function sameLandingPlane(a: CartesianPose, b: CartesianPose) {
  return (
    Math.abs(a.positionMm.z - b.positionMm.z) <= 0.2 &&
    quaternionDistance(a.orientation, b.orientation) <= 0.01
  );
}

interface Covariance {
  xx: number;
  yy: number;
  xy: number;
}

/** The per-sample weight: a fused read brings its own covariance. */
function sampleCovariance(sample: ReferenceLandingSample): Covariance {
  const sigma = sample.sigma;
  if (
    sigma &&
    Number.isFinite(sigma.xx) &&
    Number.isFinite(sigma.yy) &&
    sigma.xx > 0 &&
    sigma.yy > 0
  )
    return {
      xx: Math.max(sigma.xx, MIN_SIGMA_UNITS ** 2),
      yy: Math.max(sigma.yy, MIN_SIGMA_UNITS ** 2),
      xy: Number.isFinite(sigma.xy) ? sigma.xy : 0,
    };
  // A radius is a 2 sigma interval on the direct intersection path.
  const radius =
    sample.radius ??
    (sample.axes?.length
      ? Math.max(...sample.axes.map(({ noise }) => noise)) * 4
      : DEFAULT_SIGMA_UNITS * 2);
  const variance = Math.max((radius / 2) ** 2, MIN_SIGMA_UNITS ** 2);
  return { xx: variance, yy: variance, xy: 0 };
}

function invertCovariance({ xx, yy, xy }: Covariance) {
  const det = xx * yy - xy * xy;
  if (!Number.isFinite(det) || det <= 0) return;
  return { xx: yy / det, yy: xx / det, xy: -xy / det };
}

/** Robot-space mapping from a page-space delta, for one fitted slope. */
type ToRobot = (delta: WebPoint) => WebPoint;

interface MotionModel {
  point: WebPoint;
  covariance: Covariance;
  /** Page units per SCALE_MM of robot travel. */
  slope: { xx: number; xy: number; yx: number; yy: number };
  /** Standardised residual of the fit; 1 means the samples agree with the model. */
  rms: number;
  toRobot?: ToRobot;
}

function toRobotFor(slope: MotionModel['slope']): ToRobot | undefined {
  const determinant = slope.xx * slope.yy - slope.xy * slope.yx;
  const area = Math.hypot(slope.xx, slope.yx) * Math.hypot(slope.xy, slope.yy);
  if (!(area > 0) || Math.abs(determinant) < area * 0.25) return;
  return (delta) => ({
    x: (SCALE_MM * (slope.yy * delta.x - slope.xy * delta.y)) / determinant,
    y: (SCALE_MM * (slope.xx * delta.y - slope.yx * delta.x)) / determinant,
  });
}

/**
 * Weighted least squares of `page = [1, x, y] · Θ`, where each stop contributes
 * the page point it measured and that point's own covariance. The normal
 * equations give both the map and its covariance, so the prediction no longer
 * needs a leave-one-out spread as a stand-in for uncertainty.
 */
function fitMotion(
  samples: readonly ReferenceLandingSample[],
  origin: CartesianPose,
): MotionModel | undefined {
  const rows: {
    design: number[];
    point: WebPoint;
    inverse: Covariance;
  }[] = [];
  for (const sample of samples) {
    if (!sample.point) continue;
    const inverse = invertCovariance(sampleCovariance(sample));
    if (!inverse) continue;
    rows.push({
      design: [
        1,
        (sample.pose.positionMm.x - origin.positionMm.x) / SCALE_MM,
        (sample.pose.positionMm.y - origin.positionMm.y) / SCALE_MM,
      ],
      point: sample.point,
      inverse,
    });
  }
  if (rows.length < 3) return;
  const normal = Array.from({ length: 6 }, () => new Array(6).fill(0));
  const rhs = new Array(6).fill(0);
  for (const { design: d, point, inverse } of rows) {
    // Jacobian of (page x, page y) with respect to [tx, ax, ay, ty, bx, by].
    const jacobian = [
      [d[0], d[1], d[2], 0, 0, 0],
      [0, 0, 0, d[0], d[1], d[2]],
    ];
    const values = [point.x, point.y];
    const weights = [
      [inverse.xx, inverse.xy],
      [inverse.xy, inverse.yy],
    ];
    for (let a = 0; a < 2; a++) {
      for (let b = 0; b < 2; b++) {
        const weight = weights[a][b];
        if (weight === 0) continue;
        for (let i = 0; i < 6; i++) {
          if (jacobian[a][i] === 0) continue;
          for (let j = 0; j < 6; j++) {
            if (jacobian[b][j] === 0) continue;
            normal[i][j] += jacobian[a][i] * weight * jacobian[b][j];
          }
          rhs[i] += jacobian[a][i] * weight * values[b];
        }
      }
    }
  }
  let coefficients: number[];
  try {
    coefficients = solveLinearSystem(normal, rhs);
  } catch {
    return;
  }
  if (!coefficients || !coefficients.every(Number.isFinite)) return;

  // The prediction is evaluated at the origin, i.e. at the current pose.
  let covariance: Covariance;
  try {
    const columns = [
      [1, 0, 0, 0, 0, 0],
      [0, 0, 0, 1, 0, 0],
    ];
    const solved = columns.map((column) => solveLinearSystem(normal, column));
    covariance = { xx: solved[0][0], yy: solved[1][3], xy: solved[0][3] };
  } catch {
    return;
  }
  // PSD guard: a degenerate walk can produce a negative eigenvalue.
  const trace = covariance.xx + covariance.yy;
  const spread = Math.hypot((covariance.xx - covariance.yy) / 2, covariance.xy);
  if (!Number.isFinite(trace) || trace / 2 - spread <= 0) return;

  let whitened = 0;
  for (const { design: d, point, inverse } of rows) {
    const residual = {
      x:
        point.x -
        (coefficients[0] + coefficients[1] * d[1] + coefficients[2] * d[2]),
      y:
        point.y -
        (coefficients[3] + coefficients[4] * d[1] + coefficients[5] * d[2]),
    };
    whitened +=
      residual.x * (inverse.xx * residual.x + inverse.xy * residual.y) +
      residual.y * (inverse.xy * residual.x + inverse.yy * residual.y);
  }
  const rms = Math.sqrt(Math.max(0, whitened) / (2 * rows.length));
  if (!Number.isFinite(rms) || rms > MAX_WHITENED_RMS) return;

  const slope = {
    xx: coefficients[1],
    xy: coefficients[2],
    yx: coefficients[4],
    yy: coefficients[5],
  };
  return {
    point: { x: coefficients[0], y: coefficients[3] },
    covariance,
    slope,
    rms,
    toRobot: toRobotFor(slope),
  };
}

/** Eigenvector and value of the larger eigenvalue of a 2x2 covariance. */
function majorAxis(covariance: Covariance) {
  const mean = (covariance.xx + covariance.yy) / 2;
  const spread = Math.hypot((covariance.xx - covariance.yy) / 2, covariance.xy);
  const value = mean + spread;
  if (!(value > 0)) return;
  const direction =
    covariance.xy === 0
      ? covariance.xx >= covariance.yy
        ? { x: 1, y: 0 }
        : { x: 0, y: 1 }
      : { x: covariance.xy, y: value - covariance.xx };
  const length = Math.hypot(direction.x, direction.y);
  if (!(length > 0)) return;
  return {
    value,
    direction: { x: direction.x / length, y: direction.y / length },
  };
}

/** Fit the landing plane directly from the fused points and their poses. */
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
  const fit = fitMotion(samples, current);
  if (!fit?.toRobot) return;

  const axis = majorAxis(fit.covariance);
  const weak = axis && fit.toRobot(axis.direction);
  const weakDirection =
    weak && Math.hypot(weak.x, weak.y) > 0 ? weak : undefined;

  // Leave-one-out stays as a stability check on the direction to the target:
  // the covariance already carries the spread, this catches a bent walk.
  const independentFits: { point: WebPoint; toRobot: ToRobot }[] = [];
  for (const [index] of samples.entries()) {
    const independent = fitMotion(
      samples.filter((_, other) => other !== index),
      current,
    );
    if (!independent?.toRobot) continue;
    independentFits.push({
      point: independent.point,
      toRobot: independent.toRobot,
    });
  }
  const solid = samples.filter(
    (sample) => (sample.axes?.length ?? 0) === 2 || sample.sigma !== undefined,
  );
  if (solid.length < 2) return;

  const radius = Math.max(
    MIN_RADIUS,
    2 * Math.sqrt(axis?.value ?? MIN_RADIUS ** 2 / 4) * Math.max(1, fit.rms),
  );
  const prediction = {
    point: fit.point,
    radius,
    mappingEpoch: latest.mappingEpoch,
  };
  const { toRobot } = fit;
  const toward = (target: WebPoint) => {
    const step = toRobot({
      x: target.x - fit.point.x,
      y: target.y - fit.point.y,
    });
    const length = Math.hypot(step.x, step.y);
    if (!(length > 0)) return;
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
  return {
    ...fit,
    prediction,
    toward,
    weakDirection,
    independentFitCount: independentFits.length,
  };
}

export function axesSupportLanding(
  axes: readonly ReferenceLandingAxisConstraint[],
  prediction: { point: WebPoint },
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
