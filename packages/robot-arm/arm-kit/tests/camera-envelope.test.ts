import { expect, it } from '@rstest/core';
import {
  type ProbeObservation,
  deriveProbeEnvelope,
  envelopeKeepOuts,
  fitProbeCamera,
  insideEnvelope,
  probeOverheadRefinementCandidates,
  probePattern,
} from '../src/calibration/camera-envelope.js';

interface Vec {
  x: number;
  y: number;
  z: number;
}

const dot = (a: Vec, b: Vec) => a.x * b.x + a.y * b.y + a.z * b.z;
const sub = (a: Vec, b: Vec): Vec => ({
  x: a.x - b.x,
  y: a.y - b.y,
  z: a.z - b.z,
});
const cross = (a: Vec, b: Vec): Vec => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const unit = (a: Vec): Vec => {
  const length = Math.hypot(a.x, a.y, a.z);
  return { x: a.x / length, y: a.y / length, z: a.z / length };
};

/** A pinhole camera looking at the bench from a known position. */
function pinhole(
  position: Vec,
  target: Vec,
  frame: { width: number; height: number },
  focal = 900,
) {
  const forward = unit(sub(target, position));
  const right = unit(cross({ x: 0, y: 1, z: 0 }, forward));
  const down = unit(cross(forward, right));
  return (point: Vec) => {
    const offset = sub(point, position);
    const z = dot(offset, forward);
    return {
      x: (focal * dot(offset, right)) / z + frame.width / 2,
      y: (focal * dot(offset, down)) / z + frame.height / 2,
    };
  };
}

const FRAME = { width: 1280, height: 720 };
const PROBE_Z = 10;
const overheadCamera = pinhole(
  { x: 0, y: -400, z: 500 },
  { x: 0, y: 0, z: 0 },
  FRAME,
);
const sideCamera = pinhole(
  { x: 0, y: 600, z: 120 },
  { x: 0, y: 0, z: 0 },
  FRAME,
);

function observations(
  project: {
    overhead?: (point: Vec) => { x: number; y: number };
    side?: (point: Vec) => { x: number; y: number };
  },
  spanMm = 100,
): ProbeObservation[] {
  return probePattern(spanMm).map(({ dx, dy }) => {
    const tip = { x: dx, y: dy, z: PROBE_Z };
    return {
      tip,
      ...(project.overhead ? { overhead: project.overhead(tip) } : {}),
      ...(project.side ? { side: project.side(tip) } : {}),
    };
  });
}

const screen = [
  { x: -50, y: -25 },
  { x: 50, y: -25 },
  { x: 50, y: 25 },
  { x: -50, y: 25 },
];

it('recovers the bench side a camera stands on from a probe pattern', () => {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: observations({ overhead: overheadCamera }),
  });
  expect(overhead?.samples).toBe(5);
  expect(overhead?.residualPx).toBeLessThan(1e-6);
  // The camera sits behind the screens at -y, so the bench points towards it.
  expect(overhead?.towardCamera.y).toBeLessThan(-0.99);
  expect(Math.abs(overhead?.towardCamera.x ?? 1)).toBeLessThan(0.01);
  // Looking down from 500 mm away compresses both axes only slightly.
  expect(overhead?.foreshortening).toBeGreaterThan(0.7);

  const side = fitProbeCamera({
    role: 'side',
    observations: observations({ side: sideCamera }),
  });
  expect(side?.towardCamera.y).toBeGreaterThan(0.99);
  // A grazing camera compresses the depth axis hard.
  expect(side?.foreshortening).toBeLessThan(0.4);
});

it('derives one half-plane per camera without assuming opposite mounts', () => {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: observations({ overhead: overheadCamera }),
  })!;
  const side = fitProbeCamera({
    role: 'side',
    observations: observations({ side: sideCamera }),
  })!;
  const boundaries = deriveProbeEnvelope({
    quads: [screen],
    fits: [side, overhead],
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
  });
  expect(boundaries).toHaveLength(2);
  const [first, second] = boundaries!;
  expect(first.role).toBe('overhead');
  expect(first.cameraId).toBe('top-cam');
  expect(first.normal.y).toBeLessThan(-0.99);
  // The far boundary clears the group by the standoff.
  expect(first.point.y).toBeCloseTo(-25 - 15, 6);
  expect(second.normal.y).toBeGreaterThan(0.99);
  expect(second.point.y).toBeCloseTo(25 + 15, 6);
  // The group itself is allowed; either side of it is not.
  expect(insideEnvelope({ x: 0, y: 0 }, boundaries!)).toBe(true);
  expect(insideEnvelope({ x: 0, y: -45 }, boundaries!)).toBe(false);
  expect(insideEnvelope({ x: 0, y: 45 }, boundaries!)).toBe(false);
  // The drawing segment overhangs the group by 20 mm.
  expect(first.start.x).toBeCloseTo(-50 - 20, 6);
  expect(first.end.x).toBeCloseTo(50 + 20, 6);
  const keepOuts = envelopeKeepOuts(boundaries!);
  expect(keepOuts.map((keepOut) => keepOut.source)).toEqual([
    'derived-probe',
    'derived-probe',
  ]);
  expect(keepOuts[0].cameraId).toBe('top-cam');
});

it('keeps the far side free when both cameras mount on the same side', () => {
  const low = pinhole({ x: 0, y: -500, z: 300 }, { x: 0, y: 0, z: 0 }, FRAME);
  const shallow = pinhole(
    { x: 0, y: -450, z: 90 },
    { x: 0, y: 0, z: 0 },
    FRAME,
  );
  const first = fitProbeCamera({
    role: 'overhead',
    observations: observations({ overhead: low }),
  })!;
  const second = fitProbeCamera({
    role: 'side',
    observations: observations({ side: shallow }),
  })!;
  const boundaries = deriveProbeEnvelope({
    quads: [screen],
    fits: [first, second],
  })!;
  expect(boundaries.every((boundary) => boundary.normal.y < -0.9)).toBe(true);
  // Nothing fences the +y side, so the arm may work there.
  expect(insideEnvelope({ x: 0, y: 120 }, boundaries)).toBe(true);
  expect(insideEnvelope({ x: 0, y: -60 }, boundaries)).toBe(false);
});

it('refuses a probe pattern it cannot trust', () => {
  const good = observations({ overhead: overheadCamera });
  expect(
    fitProbeCamera({ role: 'overhead', observations: good.slice(0, 4) }),
  ).toBeUndefined();
  // Coincident poses have no footprint.
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: good.map((observation) => ({
        ...observation,
        tip: { x: 0, y: 0, z: PROBE_Z },
      })),
    }),
  ).toBeUndefined();
  // A drifting height is not one plane.
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: good.map((observation, index) => ({
        ...observation,
        tip: { ...observation.tip, z: PROBE_Z + index * 2 },
      })),
    }),
  ).toBeUndefined();
  // One misread tip pushes the residual past the limit.
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: good.map((observation, index) => ({
        ...observation,
        overhead:
          index === 2
            ? { ...observation.overhead!, x: observation.overhead!.x + 80 }
            : observation.overhead,
      })),
    }),
  ).toBeUndefined();
  // An affine view has no depth gradient to read a side from.
  const affine = (point: Vec) => ({
    x: 640 + point.x * 4,
    y: 360 + point.y * 4,
  });
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: observations({ overhead: affine }),
    }),
  ).toBeUndefined();
  const almostAffine = (point: Vec) => {
    const projected = affine(point);
    const depth = 1 + point.y / 100_000;
    return { x: projected.x / depth, y: projected.y / depth };
  };
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: observations({ overhead: almostAffine }),
    }),
  ).toBeUndefined();
});

it('ranks misread overhead observations without accepting the fit', () => {
  // Keep the camera direction observable despite the two misreads.
  const project = pinhole(
    { x: 0, y: -200, z: 250 },
    { x: 0, y: 0, z: 0 },
    FRAME,
  );
  const samples = [60, 75, 90, 105].flatMap((diameter) =>
    observations({ overhead: project }, diameter),
  );
  const misread = (offset: number, x: number): ProbeObservation => {
    const tip = { x, y: 0, z: PROBE_Z };
    const pixel = project(tip);
    return { tip, overhead: { ...pixel, x: pixel.x + offset } };
  };
  const smallerError = misread(-24, -5);
  const largerError = misread(35, 5);
  samples.push(smallerError, largerError);

  const candidates = probeOverheadRefinementCandidates(samples);
  expect(candidates).toHaveLength(2);
  expect(candidates[0].observation).toBe(largerError);
  expect(candidates[1].observation).toBe(smallerError);
  expect(
    fitProbeCamera({ role: 'overhead', observations: samples }),
  ).toBeUndefined();
});

it('suggests rereading a small pixel error that destabilizes the camera direction', () => {
  const project = ({ x, y }: Vec) => {
    const depth = 1 + 0.00022 * y;
    return { x: (500 + 2 * x) / depth, y: (500 + 2 * y) / depth };
  };
  const samples = [...probePattern(50), ...probePattern(34, 0.37)].map(
    ({ dx, dy }) => {
      const tip = { x: dx, y: dy, z: PROBE_Z };
      return { tip, overhead: project(tip) };
    },
  );
  const tip = { x: 22, y: 30, z: PROBE_Z };
  const pixel = project(tip);
  const misread = { tip, overhead: { ...pixel, x: pixel.x + 8 } };
  expect(
    fitProbeCamera({ role: 'overhead', observations: [...samples, misread] }),
  ).toBeUndefined();
  const [candidate] = probeOverheadRefinementCandidates([...samples, misread]);
  expect(candidate.observation).toBe(misread);
  expect(candidate.errorPx).toBeLessThan(12);
  expect(candidate.directionChangeDeg).toBeGreaterThan(30);
  expect(
    fitProbeCamera({
      role: 'overhead',
      observations: [...samples, { tip, overhead: pixel }],
    }),
  ).toBeDefined();
});

it('keeps the measured side when the robot origin is behind the camera', () => {
  const fit = fitProbeCamera({
    role: 'overhead',
    observations: observations({ overhead: overheadCamera }).map((sample) => ({
      ...sample,
      tip: { ...sample.tip, y: sample.tip.y + 1500 },
    })),
  });
  expect(fit?.towardCamera.y).toBeLessThan(-0.99);
});

it('refuses to build an envelope from nothing or from a broken fit', () => {
  const overhead = fitProbeCamera({
    role: 'overhead',
    observations: observations({ overhead: overheadCamera }),
  })!;
  expect(deriveProbeEnvelope({ quads: [], fits: [overhead] })).toBeUndefined();
  expect(deriveProbeEnvelope({ quads: [screen], fits: [] })).toBeUndefined();
});

it('turns the probe pattern without moving its footprint', () => {
  const straight = probePattern(100);
  const turned = probePattern(100, Math.PI / 2);
  expect(straight).toHaveLength(5);
  // Five poses on a 100 mm circle: the first sits on +x, or on +y after a turn.
  expect(straight[0].dx).toBeCloseTo(50, 6);
  expect(straight[0].dy).toBeCloseTo(0, 6);
  expect(turned[0].dx).toBeCloseTo(0, 6);
  expect(turned[0].dy).toBeCloseTo(50, 6);
  for (const pose of turned) {
    expect(Math.hypot(pose.dx, pose.dy)).toBeCloseTo(50, 6);
  }
});
