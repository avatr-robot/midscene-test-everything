import { expect, it } from '@rstest/core';
import {
  type ReferenceLandingSample,
  estimateLandingMotion,
  sameLandingPlane,
} from '../src/calibration/reference-landing-motion.js';
import type { CartesianPose } from '../src/contracts.js';

const pose = (x: number, y: number): CartesianPose => ({
  frame: 'base',
  positionMm: { x, y, z: 50 },
  orientation: { x: 0, y: 0, z: 0, w: 1 },
});

/**
 * A perfect walk: 2 page units per mm in X, 1.5 in Y, landing at (500, 400).
 * `sigma` defaults to a tight isotropic covariance so the fit is well weighted.
 */
function sample(
  x: number,
  y: number,
  id = 1,
  sigma = { xx: 100, yy: 100, xy: 0 },
): ReferenceLandingSample {
  return {
    pose: pose(x, y),
    point: { x: 500 + 2 * x, y: 400 + 1.5 * y },
    sigma,
    capturedAt: id,
    mappingEpoch: 1,
  };
}

it('recovers the affine motion map and its covariance', () => {
  const history = [
    sample(0, 0, 1),
    sample(20, 0, 2),
    sample(0, 20, 3),
    sample(20, 20, 4),
    sample(10, 0, 5),
    sample(0, 10, 6),
  ];
  const motion = estimateLandingMotion(history, pose(20, 20));
  expect(motion).toBeDefined();
  // Evaluated at the current pose, where the pen lands on the fitted page point.
  expect(motion?.prediction.point.x).toBeCloseTo(540, 3);
  expect(motion?.prediction.point.y).toBeCloseTo(430, 3);
  expect(motion?.prediction.mappingEpoch).toBe(1);
  // Two page units of page travel correspond to one millimetre of robot X.
  const step = motion?.toRobot({ x: 2, y: 0 });
  expect(step?.x).toBeCloseTo(1, 3);
  expect(step?.y).toBeCloseTo(0, 3);
  expect(motion?.toward({ x: 0, y: 0 })).toBeDefined();
});

it('tightens the prediction as samples accumulate', () => {
  const wide = { xx: 40_000, yy: 40_000, xy: 0 };
  const small = estimateLandingMotion(
    [
      sample(0, 0, 1, wide),
      sample(20, 0, 2, wide),
      sample(0, 20, 3, wide),
      sample(20, 20, 4, wide),
    ],
    pose(20, 20),
  );
  const large = estimateLandingMotion(
    [0, 10, 20, 30, 40, 50, 60, 70, 80].map((value, index) =>
      sample(value, (value * 3) % 20, index + 1, wide),
    ),
    pose(80, 0),
  );
  expect(small?.prediction.radius ?? 0).toBeGreaterThan(25);
  expect(large?.prediction.radius ?? 0).toBeLessThan(
    small?.prediction.radius ?? Number.POSITIVE_INFINITY,
  );
});

it('refuses a walk the affine model does not describe', () => {
  const bent = [
    sample(0, 0, 1),
    sample(20, 0, 2),
    sample(0, 20, 3),
    sample(20, 20, 4),
    sample(10, 10, 5),
    { ...sample(30, 0, 6), point: { x: 800, y: 400 } },
  ];
  expect(estimateLandingMotion(bent, pose(20, 20))).toBeUndefined();
});

it('reports the weak direction as the axis with the widest covariance', () => {
  // The X readings are 40 times noisier than the Y readings, so the prediction
  // covariance is flat along the page X axis and the weak direction must follow.
  const noisyX = { xx: 1600, yy: 1, xy: 0 };
  const history = [
    sample(0, 0, 1, noisyX),
    sample(20, 0, 2, noisyX),
    sample(0, 20, 3, noisyX),
    sample(20, 20, 4, noisyX),
    sample(10, 0, 5, noisyX),
    sample(10, 20, 6, noisyX),
  ];
  const weak = estimateLandingMotion(history, pose(10, 10))?.weakDirection;
  expect(weak).toBeDefined();
  expect(Math.abs(weak?.x ?? 0)).toBeGreaterThan(Math.abs(weak?.y ?? 1) * 5);
});

it('keeps a sample plane check for the motion model', () => {
  expect(sameLandingPlane(pose(0, 0), pose(5, 5))).toBe(true);
  const lifted = { ...pose(0, 0), positionMm: { x: 0, y: 0, z: 51 } };
  expect(sameLandingPlane(pose(0, 0), lifted)).toBe(false);
});
