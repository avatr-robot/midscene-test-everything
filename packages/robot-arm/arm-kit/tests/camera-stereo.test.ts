import { expect, it } from '@rstest/core';
import {
  fitStereoCameraModel,
  stereoCameraMatchesLive,
  triangulateStereoPoint,
} from '../src/calibration/camera-stereo.js';
import type { Vector3 } from '../src/contracts.js';

function observe({ x, y, z }: Vector3) {
  return {
    overhead: {
      x: 500 + (600 * x) / (300 - z),
      y: 500 + (600 * y) / (300 - z),
    },
    side: {
      x: 500 + (750 * x) / (320 + y),
      y: 500 + (750 * (20 - z)) / (320 + y),
    },
  };
}

const samples = [0, 15, 30].flatMap((z) =>
  [-35, 0, 35].flatMap((x) =>
    [-25, 0, 25].map((y) => {
      const tip = { x, y, z };
      return { tip, ...observe(tip) };
    }),
  ),
);

it('fits a fixed camera pair and reconstructs a point omitted from the fit', () => {
  const outliers = samples.map((sample, index) =>
    index === 14
      ? {
          ...sample,
          overhead: { ...sample.overhead, x: sample.overhead.x + 38 },
        }
      : sample,
  );
  const model = fitStereoCameraModel(outliers);
  expect(model?.inlierCount).toBe(samples.length - 1);
  const tip = { x: 13, y: -17, z: 10 };
  const observed = observe(tip);
  const result = triangulateStereoPoint(model!, observed);
  expect(result?.point.x).toBeCloseTo(tip.x, 5);
  expect(result?.point.y).toBeCloseTo(tip.y, 5);
  expect(result?.point.z).toBeCloseTo(tip.z, 5);
  expect(
    triangulateStereoPoint(model!, {
      ...observed,
      side: { ...observed.side, x: observed.side.x + 55 },
    }),
  ).toBeUndefined();
});

it('rejects a planar sweep even when it contains many observations', () => {
  const planar = samples.map(({ tip }) => {
    const point = { ...tip, z: 15 };
    return { tip: point, ...observe(point) };
  });
  expect(fitStereoCameraModel(planar)).toBeUndefined();
});

it('verifies the cached cameras against four separate live poses at one height', () => {
  const model = fitStereoCameraModel(samples)!;
  const liveSample = (x: number, y: number) => {
    const tip = { x, y, z: 12 };
    return { tip, ...observe(tip) };
  };
  const live = [-25, 25].flatMap((x) => [-18, 18].map((y) => liveSample(x, y)));
  expect(stereoCameraMatchesLive(model, live)).toBe(true);
  expect(stereoCameraMatchesLive(model, [...live.slice(0, 3), live[0]])).toBe(
    false,
  );
  expect(
    stereoCameraMatchesLive(
      model,
      [-30, -10, 10, 30].map((x) => liveSample(x, 0)),
    ),
  ).toBe(false);
  const first = live[0];
  expect(
    stereoCameraMatchesLive(model, [
      { ...first, side: { ...first.side, x: first.side.x + 9 } },
      ...live.slice(1),
    ]),
  ).toBe(false);
});
