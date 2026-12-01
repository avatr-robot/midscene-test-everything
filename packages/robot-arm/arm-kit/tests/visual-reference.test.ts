import { expect, it } from '@rstest/core';
import {
  type ReferenceQuality,
  type VisualReferenceStep,
  findVisualReference,
} from '../src/calibration/visual-reference.js';
import type { CartesianPose } from '../src/contracts.js';

const pose = (x: number, y: number): CartesianPose => ({
  frame: 'base',
  positionMm: { x, y, z: 50 },
  orientation: { x: 0, y: 0, z: 0, w: 1 },
});
const outline = [
  { x: 0, y: 0 },
  { x: 1000, y: 0 },
  { x: 1000, y: 1000 },
  { x: 0, y: 1000 },
];
/** 2 normalized units per mm, with the image axes aligned to robot X/Y. */
const tipFor = (value: CartesianPose) => ({
  x: 500 + value.positionMm.x * 2,
  y: 500 + value.positionMm.y * 2,
});

it.each([true, false])(
  'reaches the screen from an ambiguous landing and requires a fresh hover (%s)',
  async (hoverVisible) => {
    let current = pose(80, -10);
    let capture = 0;
    const legs: number[] = [];
    const search = findVisualReference({
      start: current,
      coarseApproach: { target: { x: 0, y: 0 }, canSee: () => true },
      observeLanding: async ({ confirmHover }) => {
        const image = { tip: tipFor(current) };
        const near =
          Math.hypot(current.positionMm.x, current.positionMm.y) <= 4;
        return {
          capturedAt: ++capture,
          mappingEpoch: 1,
          recoveryClear: true,
          images: { overhead: image, side: image },
          tip: near ? tipFor(current) : undefined,
          hovering: near && confirmHover && hoverVisible,
        };
      },
      canMove: () => true,
      move: async (target) => {
        legs.push(
          Math.hypot(
            target.positionMm.x - current.positionMm.x,
            target.positionMm.y - current.positionMm.y,
          ),
        );
        current = target;
        return target;
      },
    });
    if (hoverVisible) await expect(search).resolves.toEqual(pose(0, 0));
    else
      await expect(search).rejects.toThrow(
        'confirm a stable landing and hover',
      );
    expect(legs.length).toBeGreaterThan(2);
    expect(Math.max(...legs)).toBeLessThanOrEqual(25.001);
  },
);

it('servos the stylus from an off-centre visible start into the middle of the screen', async () => {
  let current = pose(80, -40);
  const moves: CartesianPose[] = [];
  const result = await findVisualReference({
    start: current,
    outline,
    observe: async () => {
      const tip = tipFor(current);
      return {
        tip,
        hovering: Math.hypot(tip.x - 500, tip.y - 500) <= 10,
      };
    },
    canMove: () => true,
    move: async (target) => {
      current = target;
      moves.push(target);
      return target;
    },
  });
  expect(moves.length).toBeGreaterThan(0);
  // The servo stops once the tip is in the central zone and the eye-level view
  // confirms the hover; the hover itself still decides the stop.
  expect(
    Math.hypot(result.positionMm.x, result.positionMm.y),
  ).toBeLessThanOrEqual(5);
  const tip = tipFor(result);
  expect(Math.hypot(tip.x - 500, tip.y - 500)).toBeLessThanOrEqual(10);
  expect(result.positionMm.z).toBe(50);
});

it('returns the start unchanged when the tip is already near the middle', async () => {
  const start = pose(5, -5);
  let moves = 0;
  const result = await findVisualReference({
    start,
    outline,
    observe: async () => {
      const tip = tipFor(start);
      return { tip, hovering: true };
    },
    canMove: () => true,
    move: async (target) => {
      moves += 1;
      return target;
    },
  });
  expect(result).toEqual(start);
  expect(moves).toBe(0);
});

it('keeps moving when the hover is reported off the middle of the screen', async () => {
  /*
   * The old 65% inset accepted this pose: 160 units off the middle, which is
   * where the eye-level reading sees the tip against the neighbouring screen.
   * The search has to servo onto the middle before it may stop.
   */
  let current = pose(80, 0);
  let moves = 0;
  const result = await findVisualReference({
    start: current,
    outline,
    observe: async () => ({ tip: tipFor(current), hovering: true }),
    canMove: () => true,
    move: async (target) => {
      current = target;
      moves += 1;
      return target;
    },
  });
  expect(moves).toBeGreaterThan(0);
  const tip = tipFor(result);
  // The shorter half extent is 500, so the central zone ends 125 units out.
  expect(Math.hypot(tip.x - 500, tip.y - 500)).toBeLessThanOrEqual(125);
});

it('reports one timing record per measured search step', async () => {
  let current = pose(80, -40);
  const steps: VisualReferenceStep[] = [];
  await findVisualReference({
    start: current,
    outline,
    observe: async () => {
      const tip = tipFor(current);
      return {
        tip,
        hovering: Math.hypot(tip.x - 500, tip.y - 500) <= 10,
      };
    },
    canMove: () => true,
    move: async (target) => {
      current = target;
      return target;
    },
    onStep: (step) => steps.push(step),
  });
  // Two axis probes establish the scale, then the servo converges.
  expect(steps.slice(0, 2).map((step) => step.kind)).toEqual([
    'probe-x',
    'probe-y',
  ]);
  expect(
    steps
      .map((step) => step.kind)
      .slice(2)
      .every((kind) => kind === 'servo'),
  ).toBe(true);
  expect(steps.map((step) => step.index)).toEqual(
    steps.map((_step, index) => index + 1),
  );
  for (const step of steps) {
    expect(step.moveMs).toBeGreaterThanOrEqual(0);
    expect(step.observeMs).toBeGreaterThanOrEqual(0);
  }
  // The last observation is the closest to the centre of the reported ones.
  const errors = steps.map((step) => step.error);
  expect(errors.at(-1)).toBe(Math.min(...errors));
});

it('takes a coarse step while the tip is still far from the screen', async () => {
  let current = pose(100, 0);
  const moves: CartesianPose[] = [];
  await findVisualReference({
    start: current,
    outline,
    observe: async () => {
      const tip = tipFor(current);
      return {
        tip,
        hovering: Math.hypot(tip.x - 500, tip.y - 500) <= 10,
      };
    },
    canMove: () => true,
    move: async (target) => {
      current = target;
      moves.push(target);
      return target;
    },
  });
  // Two 12 mm axis probes, then a long leg at travel height; the old 12 mm cap
  // needed the same approach split into many more model round trips.
  const leg = Math.hypot(
    moves[2]!.positionMm.x - moves[1]!.positionMm.x,
    moves[2]!.positionMm.y - moves[1]!.positionMm.y,
  );
  expect(leg).toBeGreaterThan(35);
  expect(leg).toBeLessThanOrEqual(60.01);
});

it('travels on tip-only readings until a step would barely move', async () => {
  let current = pose(170, 0);
  let fullReads = 0;
  let tipReads = 0;
  await findVisualReference({
    start: current,
    outline,
    observe: async () => {
      fullReads += 1;
      const tip = tipFor(current);
      return {
        tip,
        hovering: Math.hypot(tip.x - 500, tip.y - 500) <= 10,
      };
    },
    observeTip: async () => {
      tipReads += 1;
      return { tip: tipFor(current), hovering: false };
    },
    canMove: () => true,
    move: async (target) => {
      current = target;
      return target;
    },
  });
  // The eye-level reading is paid once, when the search has nearly arrived.
  expect(fullReads).toBeLessThanOrEqual(2);
  expect(tipReads).toBeGreaterThanOrEqual(4);
});

it('starts from a tip the caller already read', async () => {
  const events: string[] = [];
  let current = pose(200, 0);
  await findVisualReference({
    start: current,
    outline,
    initialTip: tipFor(current),
    observe: async () => {
      events.push('read');
      const tip = tipFor(current);
      return {
        tip,
        hovering: Math.hypot(tip.x - 500, tip.y - 500) <= 10,
      };
    },
    canMove: () => true,
    move: async (target) => {
      events.push('move');
      current = target;
      return target;
    },
  });
  // The start pose was observed while lifting, so the first action is a move.
  expect(events[0]).toBe('move');
});

it('fails instead of guessing when the camera cannot measure tip motion', async () => {
  await expect(
    findVisualReference({
      start: pose(80, -40),
      outline,
      observe: async () => ({ tip: { x: 660, y: 420 }, hovering: false }),
      canMove: () => true,
      move: async (target) => target,
    }),
  ).rejects.toMatchObject({ code: 'VISION_UNAVAILABLE' });
});

it('uses the page landing point to correct XY at a fixed Z and confirms from a fresh pair', async () => {
  let current = pose(80, -50);
  let capturedAt = 0;
  const readings: { detail: boolean; confirmHover: boolean }[] = [];
  const moves: CartesianPose[] = [current];
  const result = await findVisualReference({
    start: current,
    observeLanding: async (check) => {
      readings.push(check);
      if (++capturedAt === 1) return undefined;
      return {
        tip: tipFor(current),
        capturedAt,
        hovering: check.confirmHover,
      };
    },
    canMove: () => true,
    move: async (target) => {
      moves.push(target);
      current = target;
      return current;
    },
  });
  expect(readings[1]).toEqual({ detail: true, confirmHover: false });
  expect(readings.filter(({ confirmHover }) => confirmHover)).toEqual([
    { detail: false, confirmHover: true },
  ]);
  expect(moves.length).toBeGreaterThan(3);
  expect(moves.every((value) => value.positionMm.z === 50)).toBe(true);
  expect(Math.hypot(result.positionMm.x, result.positionMm.y)).toBeLessThan(40);
});

it('records a centred landing with an open parallax bound as approximate', async () => {
  let current = pose(40, 0);
  let capturedAt = 0;
  const qualities: ReferenceQuality[] = [];
  const diagnostics = {
    angleDeg: 8.14,
    rejectedBy: 'intersection-angle',
    sigma: { xx: 40, yy: 5, xy: 0 },
    biasBound: 195,
  };
  const result = await findVisualReference({
    start: current,
    observeLanding: async (check) => ({
      tip: tipFor(current),
      capturedAt: ++capturedAt,
      hovering: check.confirmHover,
      sigma: diagnostics.sigma,
      biasBound: diagnostics.biasBound,
      diagnostics,
    }),
    canMove: () => true,
    move: async (target) => {
      current = target;
      return current;
    },
    onReferenceQuality: (quality) => qualities.push(quality),
  });
  // 2 sigma (80) plus the parallax bound (195) can never fit the 75 zone, so the
  // pose is kept as a sampling seed and labelled instead of being thrown away.
  expect(qualities).toEqual(['approximate']);
  expect(Math.hypot(result.positionMm.x, result.positionMm.y)).toBeLessThan(12);
});

it('keeps servoing while a coarse landing range is still shrinking', async () => {
  /*
   * The old stop rule threw as soon as the error fell inside the reported
   * radius (142 of 221 on the last field run), which abandoned a search that
   * was still converging. A shrinking range is evidence, not the absence of it.
   */
  let current = pose(120, 0);
  let capturedAt = 0;
  const qualities: ReferenceQuality[] = [];
  const sigma = { xx: 2500, yy: 55, xy: 0 };
  const result = await findVisualReference({
    start: current,
    observeLanding: async (check) => ({
      tip: tipFor(current),
      capturedAt: ++capturedAt,
      hovering: check.confirmHover,
      sigma,
      biasBound: 120,
      measurementRadius: 220,
      diagnostics: { rejectedBy: 'axis-perturbation', sigma, biasBound: 120 },
    }),
    canMove: () => true,
    move: async (target) => {
      current = target;
      return current;
    },
    onReferenceQuality: (quality) => qualities.push(quality),
  });
  expect(qualities).toEqual(['approximate']);
  expect(Math.hypot(result.positionMm.x, result.positionMm.y)).toBeLessThan(40);
});

it('reports a precise reference when the landing point is verified', async () => {
  const current = pose(0, 0);
  let capturedAt = 0;
  const qualities: ReferenceQuality[] = [];
  const result = await findVisualReference({
    start: current,
    observeLanding: async (check) => ({
      tip: tipFor(current),
      capturedAt: ++capturedAt,
      hovering: check.confirmHover,
    }),
    canMove: () => true,
    move: async (target) => target,
    onReferenceQuality: (quality) => qualities.push(quality),
  });
  expect(qualities).toEqual(['precise']);
  expect(result).toEqual(current);
});

it('stays at the same pose if the hover evidence only reuses the same frames', async () => {
  const reads: { detail: boolean; confirmHover: boolean }[] = [];
  let moves = 0;
  await expect(
    findVisualReference({
      start: pose(0, 0),
      observeLanding: async (check) => {
        reads.push(check);
        return {
          tip: { x: 500, y: 500 },
          capturedAt: 10,
          hovering: check.confirmHover,
        };
      },
      canMove: () => true,
      move: async (target) => {
        moves += 1;
        return target;
      },
    }),
  ).rejects.toMatchObject({
    code: 'VISION_UNAVAILABLE',
    details: { referenceLanding: 'unconfirmed' },
  });
  expect(reads).toEqual([
    { detail: false, confirmHover: false },
    { detail: false, confirmHover: true },
    { detail: true, confirmHover: true },
  ]);
  expect(moves).toBe(0);
});
