import { expect, it } from '@rstest/core';
import {
  type ProbeObservation,
  probePattern,
} from '../src/calibration/camera-envelope.js';
import {
  deriveProbeEnvelopeFromFits,
  deriveProbeEnvelopeFromProbe,
  deriveProbeEnvelopeFromSavedProbe,
  installationCameraSides,
  projectProbeScreens,
  savedProbeMatchesLive,
} from '../src/calibration/probe-derivation.js';
import type {
  CameraCorrection,
  InstallationCameraProbe,
} from '../src/contracts.js';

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

const FRAME = { width: 1280, height: 720 };

function pinhole(position: Vec, target: Vec, focal = 900) {
  const forward = unit(sub(target, position));
  const right = unit(cross({ x: 0, y: 1, z: 0 }, forward));
  const down = unit(cross(forward, right));
  return (point: Vec) => {
    const offset = sub(point, position);
    const z = dot(offset, forward);
    return {
      x: (focal * dot(offset, right)) / z + FRAME.width / 2,
      y: (focal * dot(offset, down)) / z + FRAME.height / 2,
    };
  };
}

const overhead = pinhole({ x: 0, y: -400, z: 500 }, { x: 0, y: 0, z: 0 });
const side = pinhole({ x: 0, y: 600, z: 120 }, { x: 0, y: 0, z: 0 });

/** The page corners on the bench, in page order. */
const page = [
  { x: -50, y: -25, z: 0 },
  { x: 50, y: -25, z: 0 },
  { x: 50, y: 25, z: 0 },
  { x: -50, y: 25, z: 0 },
];
const projected = page.map((corner) => overhead(corner));
const correction: CameraCorrection = {
  sourceWidth: FRAME.width,
  sourceHeight: FRAME.height,
  rotation: 0,
  points: {
    topLeft: projected[0],
    topRight: projected[1],
    bottomRight: projected[2],
    bottomLeft: projected[3],
  },
};

const normalise = (point: { x: number; y: number }) => ({
  x: (point.x / FRAME.width) * 1000,
  y: (point.y / FRAME.height) * 1000,
});
const observations: ProbeObservation[] = probePattern(100).map(({ dx, dy }) => {
  const tip = { x: dx, y: dy, z: 10 };
  return {
    tip,
    overhead: normalise(overhead(tip)),
    side: normalise(side(tip)),
  };
});

it('turns a probe into both camera boundaries and the screen quad', () => {
  const derivation = deriveProbeEnvelopeFromProbe({
    correction,
    observations,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    probeZmm: 10,
  });
  expect(derivation).toBeDefined();
  const { boundaries, quads, overhead: top, side: front } = derivation!;
  expect(top.towardCamera.y).toBeLessThan(-0.99);
  expect(front?.towardCamera.y).toBeGreaterThan(0.99);
  expect(boundaries).toHaveLength(2);
  expect(boundaries[0].cameraId).toBe('top-cam');
  expect(boundaries[1].cameraId).toBe('front-cam');
  // The boundaries follow the outline projected at the sampled height.
  const quad = quads[0];
  const minY = Math.min(...quad.map((point) => point.y));
  const maxY = Math.max(...quad.map((point) => point.y));
  expect(minY).toBeLessThan(-25);
  expect(maxY).toBeLessThan(25 + 1e-6);
  expect(boundaries[0].point.y).toBeCloseTo(minY - 15, 6);
  expect(boundaries[1].point.y).toBeCloseTo(maxY + 15, 6);
  expect(boundaries[0].offsetMm).toBe(15);
});

it('records the screen displacement from each omitted observation', () => {
  const projected = projectProbeScreens([correction], {
    homography: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    validationHomographies: [
      [1, 0, 9, 0, 1, 0, 0, 0, 1],
      [1, 0, 0, 0, 1, 23, 0, 0, 1],
    ],
  });
  expect(projected?.holdoutSpreadsMm[0]).toBeCloseTo(9);
  expect(projected?.holdoutSpreadsMm[1]).toBeCloseTo(23);
  expect(projected?.worstCorner?.spreadMm).toBeCloseTo(23);
});

it('identifies the worst page corner across rotated screen outlines', () => {
  const shifted: CameraCorrection = {
    sourceWidth: 1000,
    sourceHeight: 1000,
    rotation: 90,
    points: {
      topLeft: { x: 700, y: 100 },
      topRight: { x: 900, y: 100 },
      bottomRight: { x: 900, y: 300 },
      bottomLeft: { x: 700, y: 300 },
    },
  };
  const result = projectProbeScreens([correction, shifted], {
    homography: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    validationHomographies: [[1, 0, 0, 0, 1, 0, -0.0001, 0, 1]],
  });
  expect(result?.worstCorner).toMatchObject({
    screenIndex: 1,
    cornerIndex: 3,
    target: { x: 900, y: 300 },
  });
  expect(result?.worstCorner?.spreadMm).toBeGreaterThan(15);
});

it('digests the exact probe inputs', () => {
  const first = deriveProbeEnvelopeFromProbe({
    correction,
    observations,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    probeZmm: 10,
  })!;
  const again = deriveProbeEnvelopeFromProbe({
    correction,
    observations,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    probeZmm: 10,
  })!;
  expect(again.fingerprint).toBe(first.fingerprint);
  const moved = observations.map((observation, index) => ({
    ...observation,
    overhead:
      index === 0
        ? { ...observation.overhead!, x: observation.overhead!.x + 20 }
        : observation.overhead,
  }));
  expect(
    deriveProbeEnvelopeFromProbe({
      correction,
      observations: moved,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      probeZmm: 10,
    })?.fingerprint,
  ).not.toBe(first.fingerprint);
});

it('works with only the overhead camera and refuses a broken probe', () => {
  const overheadOnly = observations.map(({ tip, overhead }) => ({
    tip,
    overhead,
  }));
  const derivation = deriveProbeEnvelopeFromProbe({
    correction,
    observations: overheadOnly,
    cameraIds: { overhead: 'top-cam' },
    probeZmm: 10,
  });
  expect(derivation?.boundaries).toHaveLength(1);
  expect(derivation?.side).toBeUndefined();
  expect(
    deriveProbeEnvelopeFromProbe({
      correction,
      observations: overheadOnly,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      probeZmm: 10,
    }),
  ).toBeUndefined();
  expect(
    deriveProbeEnvelopeFromProbe({
      correction,
      observations: observations.slice(0, 4),
      cameraIds: { overhead: 'top-cam' },
      probeZmm: 10,
    }),
  ).toBeUndefined();
  // A correction without a frame size cannot normalise the page corners.
  expect(
    deriveProbeEnvelopeFromProbe({
      correction: { ...correction, sourceWidth: 0 },
      observations,
      cameraIds: { overhead: 'top-cam' },
      probeZmm: 10,
    }),
  ).toBeUndefined();
});

it('includes every mapped outline in the probe envelope', () => {
  const [topLeft, topRight, bottomRight, bottomLeft] = page.map((point) =>
    overhead({ ...point, y: point.y + 100 }),
  );
  const derivation = deriveProbeEnvelopeFromProbe({
    correction,
    additionalCorrections: [
      {
        ...correction,
        points: { topLeft, topRight, bottomRight, bottomLeft },
      },
    ],
    observations,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    probeZmm: 10,
  });
  expect(derivation?.quads).toHaveLength(2);
  expect(derivation?.boundaries[1].point.y).toBeGreaterThan(125);
});

it('updates the screen boundary using the same measured camera fits', () => {
  const cameraIds = { overhead: 'top-cam', side: 'front-cam' };
  const first = deriveProbeEnvelopeFromProbe({
    correction,
    observations,
    cameraIds,
    probeZmm: 10,
  })!;
  const input = {
    correction,
    cameraIds,
    probeZmm: 10,
    overhead: first.overhead,
    side: first.side,
  };
  const unchanged = deriveProbeEnvelopeFromFits(input)!;
  expect(unchanged.boundaries).toEqual(first.boundaries);
  const [topLeft, topRight, bottomRight, bottomLeft] = page.map((point) =>
    overhead({ ...point, y: point.y + 100 }),
  );
  const moved = deriveProbeEnvelopeFromFits({
    ...input,
    correction: {
      ...correction,
      points: { topLeft, topRight, bottomRight, bottomLeft },
    },
  })!;
  expect(moved.boundaries[1].point.y).toBeGreaterThan(125);
  expect(moved.fingerprint).not.toBe(unchanged.fingerprint);
  expect(
    deriveProbeEnvelopeFromFits({
      ...input,
      overhead: { ...first.overhead, validationHomographies: [] },
    }),
  ).toBeUndefined();
});

it('rebuilds a changed screen group from the saved camera observations', () => {
  const probe: InstallationCameraProbe = {
    robotProfileId: 'robot',
    toolProfileId: 'tool',
    cameraId: 'top-cam',
    sideCameraId: 'front-cam',
    robotGeometryRevision: 1,
    toolGeometryRevision: 1,
    overheadSize: FRAME,
    sideSize: FRAME,
    sampledAt: '2026-01-01T00:00:00.000Z',
    planeZmm: 10,
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    samples: observations.map(({ tip, overhead, side }) => ({
      tip,
      overhead: overhead!,
      side: side!,
    })),
  };
  const previous = deriveProbeEnvelopeFromSavedProbe({ probe, correction })!;
  const [topLeft, topRight, bottomRight, bottomLeft] = page.map((point) =>
    overhead({ ...point, y: point.y + 100 }),
  );
  const input = {
    probe,
    correction,
    additionalCorrections: [
      {
        ...correction,
        points: { topLeft, topRight, bottomRight, bottomLeft },
      },
    ],
  };
  const current = deriveProbeEnvelopeFromSavedProbe(input)!;
  expect(current.quads).toHaveLength(2);
  expect(current.boundaries[1].point.y).toBeGreaterThan(125);
  expect(current.fingerprint).not.toBe(previous.fingerprint);
  expect(
    installationCameraSides(current, {
      overhead: probe.cameraId,
      side: probe.sideCameraId,
    }),
  ).toMatchObject([
    { cameraId: 'top-cam', role: 'overhead', samples: probe.samples.length },
    { cameraId: 'front-cam', role: 'side', samples: probe.samples.length },
  ]);
  expect(
    deriveProbeEnvelopeFromSavedProbe({
      ...input,
      probe: { ...probe, samples: probe.samples.slice(0, 4) },
    }),
  ).toBeUndefined();
  expect(
    deriveProbeEnvelopeFromSavedProbe({
      ...input,
      probe: { ...probe, overheadSize: { ...FRAME, width: 1920 } },
    }),
  ).toBeUndefined();
});

it('requires current spatial evidence from both cameras before reusing a fit', () => {
  const saved = deriveProbeEnvelopeFromProbe({
    correction,
    observations,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    probeZmm: 10,
  })!;
  const live = probePattern(85, Math.PI / 9)
    .slice(0, 4)
    .map(({ dx, dy }) => {
      const tip = { x: dx, y: dy, z: 10 };
      return {
        tip,
        overhead: normalise(overhead(tip)),
        side: normalise(side(tip)),
      };
    });
  expect(savedProbeMatchesLive(saved, live)).toBe(true);
  expect(savedProbeMatchesLive(saved, live.slice(0, 3))).toBe(false);

  const moved = pinhole({ x: 58, y: 600, z: 120 }, { x: 58, y: 0, z: 0 });
  expect(
    savedProbeMatchesLive(
      saved,
      live.map(({ tip, ...point }) => ({
        ...point,
        tip,
        side: normalise(moved(tip)),
      })),
    ),
  ).toBe(false);
});
