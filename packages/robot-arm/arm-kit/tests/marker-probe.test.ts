import { expect, it } from '@rstest/core';
import { MarkerProbeAudit } from '../src/calibration/marker-probe-audit.js';
import {
  MarkerProbeShadow,
  type ProbeMarkerView,
  type ProbeScreenMarkers,
} from '../src/calibration/marker-probe.js';
import {
  applyHomography,
  quadFromArray,
} from '../src/camera/vision-geometry.js';
import type { ScreenPoint } from '../src/contracts.js';

// Project the marker plane and a parallel tip plane onto two raw 1200×800 frames.
const matrices = {
  overhead: [5, 0, 250, 0, 5, 150, 0.002, 0.001, 1],
  side: [4, 1, 150, 0.5, 3.5, 200, -0.0015, 0.001, 1],
};
const pageCorners = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];
const points = quadFromArray(
  pageCorners.map((p) => applyHomography(matrices.overhead, p)),
);
const config = {
  correction: {
    points,
    sourceWidth: 1200,
    sourceHeight: 800,
    rotation: 0 as const,
  },
  cameraIds: { overhead: 'top', side: 'eye' },
};
const poses = [
  [40, 40],
  [63, 22],
  [20, 20],
  [25, 55],
  [58, 57],
];

function frame(time: number): ProbeScreenMarkers {
  const view = (role: keyof typeof matrices): ProbeMarkerView => ({
    width: 1200,
    height: 800,
    capturedAt: time,
    markers: [...pageCorners, { x: 50, y: 50 }].map((centre, id) => {
      const page = [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ].map(([x, y]) => ({ x: centre.x + x, y: centre.y + y }));
      return {
        id,
        purpose: id === 4 ? 'check' : 'fit',
        page,
        image: page.map((p) => applyHomography(matrices[role], p)),
      };
    }),
  });
  return {
    contextKey: 'scene',
    overhead: view('overhead'),
    side: view('side'),
  };
}

function partialFrame(
  time: number,
  role: 'overhead' | 'side' = 'side',
): ProbeScreenMarkers {
  const partial = frame(time);
  partial[role] = {
    ...partial[role],
    markers: partial[role].markers.filter((m) => m.id !== 1),
  };
  return partial;
}

function observed([x, y]: number[]) {
  const tip = { x, y, z: 10 };
  const image = (role: keyof typeof matrices): ScreenPoint => {
    // Rectification of the tip plane is an affine function of table XY.
    const raw = applyHomography(matrices[role], { x: x + 4, y: y + 2 });
    return { x: (raw.x * 1000) / 1200, y: (raw.y * 1000) / 800 };
  };
  return { tip, overhead: image('overhead'), side: image('side') };
}

it('supplements only useful comparison stops and fits from the independent pair', async () => {
  const audit = new MarkerProbeAudit(config, () => 0, performance.now());
  const stops = [poses[0], poses[0], poses[1], ...poses.slice(1)];
  let reads = 0;
  for (const [i, pose] of stops.entries()) {
    const reading = observed(pose);
    const independent = i === 0 || i === 2;
    const compared = {
      ...reading,
      overhead: { x: 0, y: 0 },
      side: { x: 0, y: 0 },
    };
    audit.sample(
      independent ? reading : compared,
      independent,
      async () => (i === 2 ? partialFrame(i) : frame(i)),
      async () => {
        reads++;
        return { overhead: reading.overhead, side: reading.side };
      },
    );
    if (i < stops.length - 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const result = await audit.finish();
  expect(reads).toBe(4);
  expect(result).toMatchObject({
    status: 'verified',
    independentStops: 6,
    pageRecheckStops: 1,
    skippedTipStops: 1,
    supplementalTipReads: 4,
    finalTipReads: 1,
    verifiedCheckpoint: { stop: stops.length, readyAfterProbe: true },
  });
  expect(result.markerChecks[2]).toMatchObject({
    stop: 3,
    use: 'page-recheck',
    tipSkipReason: 'incomplete-markers',
  });
});

it('reserves spread reads for points that materially increase triangle coverage', () => {
  const model = new MarkerProbeShadow(config);
  model.observe(observed([25, 25]), frame(1));
  model.observe(observed([45, 25]), frame(2));
  expect(model.independentReadPurpose(observed([65, 26]).tip)).toBeUndefined();
  expect(model.independentReadPurpose(observed([35, 40]).tip)).toBe('spread');
  expect(model.independentReadPurpose(observed([35, 55]).tip)).toBe('triangle');
});

it('freezes at the third distributed pose and checks two subsequent independent tip readings', () => {
  const model = new MarkerProbeShadow(config);
  poses.slice(0, 3).forEach((p, i) => model.observe(observed(p), frame(i)));
  expect(model.report()).toMatchObject({
    status: 'candidate',
    candidateAt: 3,
    holdoutCount: 0,
  });
  model.observe(observed(poses[3]), frame(2)); // repeated pair has no independent evidence
  model.observe(observed(poses[0]), frame(3)); // same position in a new pair
  expect(model.report().holdoutCount).toBe(0);
  model.observe(observed(poses[3]), frame(4));
  model.observe(observed(poses[4]), frame(5));
  expect(model.report()).toMatchObject({ status: 'verified', holdoutCount: 2 });
  const reference = model.evidence().candidate!;
  const shifted = reference.boundaries.map((boundary) => {
    const mm = boundary.role === 'overhead' ? -6 : 4;
    return {
      ...boundary,
      point: {
        x: boundary.point.x + mm * boundary.normal.x,
        y: boundary.point.y + mm * boundary.normal.y,
      },
    };
  });
  const difference = model.report({
    quads: reference.quads,
    boundaries: shifted,
  }).referenceDifference!;
  expect(difference.maxCornerMm).toBe(0);
  expect(
    difference.lines.find((line) => line.role === 'overhead')!.maxOverrunMm,
  ).toBeCloseTo(6);
  expect(
    difference.lines.find((line) => line.role === 'side')!.maxOverrunMm,
  ).toBe(0);
  const moved = frame(6);
  moved.overhead = {
    ...moved.overhead,
    markers: moved.overhead.markers.map((m) => ({
      ...m,
      image: m.image.map((p) => ({ ...p, x: p.x + 12 })),
    })),
  };
  model.recheck(moved);
  expect(model.report()).toMatchObject({
    status: 'rejected',
    reason: 'marker-drift',
  });
});

it('requires a held-out marker in each view and rejects erroneous held-out tip positions', () => {
  const missing = new MarkerProbeShadow(config);
  const f = frame(1);
  f.side = {
    ...f.side,
    markers: f.side.markers.filter((m) => m.purpose === 'fit'),
  };
  missing.observe(observed(poses[0]), f);
  expect(missing.report().reason).toBe('marker-coverage');

  const model = new MarkerProbeShadow(config);
  poses.slice(0, 3).forEach((p, i) => model.observe(observed(p), frame(i)));
  const wrong = observed(poses[3]);
  wrong.side.x += 70;
  model.observe(wrong, frame(3));
  expect(model.report()).toMatchObject({
    status: 'rejected',
    reason: 'holdout-error',
    holdoutCount: 1,
  });
});

it('skips partial frames after the initial fit and still detects drift', () => {
  const partial = partialFrame(1);
  const model = new MarkerProbeShadow(config);
  model.observe(observed(poses[0]), frame(0));
  model.observe(observed(poses[1]), partial);
  expect(model.report()).toMatchObject({
    status: 'collecting',
    observations: 1,
  });
  model.observe(observed(poses[1]), frame(2));
  model.observe(observed(poses[2]), frame(3));
  expect(model.report()).toMatchObject({ status: 'candidate', candidateAt: 3 });
  model.observe(observed(poses[3]), partialFrame(4));
  expect(model.report()).toMatchObject({
    status: 'candidate',
    holdoutCount: 0,
  });
  model.observe(observed(poses[3]), frame(5));
  model.observe(observed(poses[4]), frame(6));
  expect(model.report()).toMatchObject({ status: 'verified', holdoutCount: 2 });

  const moved = partialFrame(7, 'overhead');
  moved.side = {
    ...moved.side,
    markers: moved.side.markers.map((m) => ({
      ...m,
      image: m.image.map((p) => ({ ...p, x: p.x + 8 })),
    })),
  };
  model.observe(observed(poses[4]), moved);
  expect(model.report().reason).toBe('marker-drift');
});

it('can initialize at the fourth stop without using the earlier partial frames', () => {
  const model = new MarkerProbeShadow(config);
  model.observe(observed(poses[0]), partialFrame(1), 1);
  model.recheck(partialFrame(2), 2);
  model.observe(observed(poses[1]), partialFrame(3), 3);
  model.observe(observed(poses[0]), frame(4), 4);
  expect(model.report()).toMatchObject({
    status: 'collecting',
    initialMarkerStop: 4,
    initialMarkerSkips: 3,
    observations: 1,
  });
  model.observe(observed(poses[1]), frame(5), 5);
  model.observe(observed(poses[2]), frame(6), 6);
  expect(model.report()).toMatchObject({ status: 'candidate', candidateAt: 3 });
});

it('rejects an incomplete fourth frame and keeps the first frame context while waiting', () => {
  const exhausted = new MarkerProbeShadow(config);
  for (const stop of [1, 2, 3, 4]) exhausted.recheck(partialFrame(stop), stop);
  exhausted.recheck(frame(5), 5);
  expect(exhausted.report()).toMatchObject({
    status: 'rejected',
    reason: 'marker-coverage',
    observations: 0,
  });

  const changed = new MarkerProbeShadow(config);
  changed.recheck(partialFrame(1), 1);
  changed.recheck({ ...frame(2), contextKey: 'moved-page' }, 2);
  expect(changed.report()).toMatchObject({
    status: 'rejected',
    reason: 'context-changed',
  });
});
