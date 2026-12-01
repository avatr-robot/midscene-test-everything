import { expect, it } from '@rstest/core';
import { applyHomography } from '../src/camera/vision-geometry.js';
import {
  type ProbeHost,
  type ProbeReading,
  runCameraProbe,
} from '../src/calibration/probe-session.js';
import type { CameraCorrection, CartesianPose } from '../src/contracts.js';
import { RobotArmError } from '../src/contracts.js';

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
const normalise = (point: { x: number; y: number }) => ({
  x: (point.x / FRAME.width) * 1000,
  y: (point.y / FRAME.height) * 1000,
});

/** The page corners at the screen surface, as the overhead camera sees them. */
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

const start: CartesianPose = {
  frame: 'base',
  positionMm: { x: 0, y: 0, z: 30 },
  orientation: { x: 0, y: 0, z: 0, w: 1 },
};

function fakeRobot(
  clearance: (tipZ: number) => ProbeReading['clearance'],
  initialPose: CartesianPose = start,
  arrived: (target: CartesianPose) => CartesianPose = (target) => target,
) {
  const moves: CartesianPose[] = [];
  let pose = initialPose;
  const host: ProbeHost = {
    read: async () => pose,
    preflight: async () => undefined,
    move: async (target) => {
      pose = arrived(target);
      moves.push(pose);
    },
    check: () => undefined,
  };
  const observe = async (): Promise<ProbeReading> => {
    const tip = pose.positionMm;
    return {
      overheadTip: normalise(overhead(tip)),
      sideTip: normalise(side(tip)),
      clearance: clearance(tip.z),
    };
  };
  return { host, moves, observe, pose: () => pose };
}

it('fits both sides at the confirmed starting height using actual positions', async () => {
  const robot = fakeRobot(
    () => 'clear',
    start,
    (target) => ({
      ...target,
      positionMm: {
        ...target.positionMm,
        x: target.positionMm.x + 0.4,
      },
    }),
  );
  const result = await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    observe: robot.observe,
    signal: new AbortController().signal,
    options: { settleMs: 0 },
  });
  expect(result.planeZmm).toBeCloseTo(30, 6);
  expect(result.attempts).toBe(1);
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(result.derivation.overhead.towardCamera.y).toBeLessThan(-0.99);
  expect(result.derivation.side?.towardCamera.y).toBeGreaterThan(0.99);
  expect(result.poses).toEqual(robot.moves);
  expect(robot.moves[0].positionMm.x).toBeCloseTo(10.4, 6);
  for (const pose of result.poses) {
    expect(pose.positionMm.z).toBeCloseTo(30, 6);
    const expected = normalise(overhead(pose.positionMm));
    const projected = applyHomography(
      result.derivation.overhead.homography,
      pose.positionMm,
    );
    expect(projected.x).toBeCloseTo(expected.x, 4);
    expect(projected.y).toBeCloseTo(expected.y, 4);
  }
});

/** Refuses every target outside this XY radius, like a controller at its limit. */
function boundedRobot(
  clearance: (tipZ: number) => ProbeReading['clearance'],
  radiusMm: number,
) {
  const robot = fakeRobot(clearance);
  const refuse = (pose: CartesianPose) =>
    Math.hypot(pose.positionMm.x, pose.positionMm.y) > radiusMm;
  const host: ProbeHost = {
    read: robot.host.read,
    check: () => undefined,
    preflight: async (poses) => {
      if (poses.some(refuse))
        throw new RobotArmError(
          'UNREACHABLE_TARGET',
          'Controller rejected target; no motion sent',
          422,
        );
    },
    move: async (pose) => {
      if (refuse(pose))
        throw new RobotArmError(
          'UNREACHABLE_TARGET',
          'Controller rejected target; no motion sent',
          422,
        );
      await robot.host.move(pose, {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      });
    },
  };
  return { host, observe: robot.observe, poses: robot.moves };
}

it('shrinks the pattern when the controller refuses targets at the reach edge', async () => {
  const robot = boundedRobot(() => 'clear', 17.5);
  const result = await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    observe: robot.observe,
    signal: new AbortController().signal,
    options: { settleMs: 0 },
  });
  // The 40 mm pentagon is entirely out of reach; the 30 mm one fits.
  expect(result.attempts).toBe(2);
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(
    Math.max(
      ...result.poses.map((p) => Math.hypot(p.positionMm.x, p.positionMm.y)),
    ),
  ).toBeLessThanOrEqual(17.5);
});

it('reports the reach limit when no pattern point is reachable', async () => {
  const robot = boundedRobot(() => 'clear', 1);
  await expect(
    runCameraProbe({
      host: robot.host,
      tool: { offsetMm: { x: 0, y: 0, z: 0 } },
      motion: {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      },
      correction,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      observe: robot.observe,
      signal: new AbortController().signal,
      options: { settleMs: 0 },
    }),
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof RobotArmError &&
      error.code === 'PROBE_INCOMPLETE' &&
      String(error.message).includes('reach limit') &&
      error.details?.probeReason === 'unreachable-target',
  );
});

it.each([
  [
    'unknown',
    'The cameras could not confirm travel clearance for the probe. Check that the stylus is above the screens, then retry.',
  ],
  [
    'too-low',
    'The stylus is too low for the camera probe. Raise it above the screens, then retry.',
  ],
] as const)(
  'reports starting clearance %s before a missing tip and does not move',
  async (clearance, message) => {
    const robot = fakeRobot(() => clearance);
    await expect(
      runCameraProbe({
        host: robot.host,
        tool: { offsetMm: { x: 0, y: 0, z: 0 } },
        motion: {
          actionSpeed: { kind: 'ratio', value: 0.1 },
          actionAcceleration: { kind: 'ratio', value: 0.1 },
        },
        correction,
        cameraIds: { overhead: 'top-cam', side: 'front-cam' },
        observe: async () => ({ clearance }),
        signal: new AbortController().signal,
        options: { settleMs: 0 },
      }),
    ).rejects.toMatchObject({
      code: 'PROBE_INCOMPLETE',
      message,
      details: { probeReason: 'clearance-unconfirmed', clearance },
    });
    expect(robot.moves).toHaveLength(0);
  },
);

it('returns to a visited position when the final sample is outside the envelope', async () => {
  const initialPose = {
    ...start,
    positionMm: { ...start.positionMm, y: -35, z: 5 },
  };
  const robot = fakeRobot(() => 'clear', initialPose);
  const result = await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    observe: robot.observe,
    signal: new AbortController().signal,
    options: { settleMs: 0 },
  });
  expect(result.poses.at(-2)?.positionMm.y).toBeLessThan(
    initialPose.positionMm.y,
  );
  expect(robot.pose()).toEqual(initialPose);
});

it('stops after the first short move when the eye-level tip nears the frame edge', async () => {
  const robot = fakeRobot(() => 'clear');
  const observe = async (): Promise<ProbeReading> => {
    const reading = await robot.observe();
    return robot.moves.length
      ? { ...reading, sideTip: { x: 60, y: 500 } }
      : reading;
  };
  await expect(
    runCameraProbe({
      host: robot.host,
      tool: { offsetMm: { x: 0, y: 0, z: 0 } },
      motion: {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      },
      correction,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      observe,
      signal: new AbortController().signal,
      options: { settleMs: 0 },
    }),
  ).rejects.toMatchObject({
    code: 'PROBE_INCOMPLETE',
    details: { probeReason: 'tip-near-frame-edge', view: 'side' },
  });
  expect(robot.moves).toHaveLength(1);
  expect(robot.moves[0].positionMm.x).toBeCloseTo(10, 6);
});

it.each([
  {
    reason: 'tip-not-visible',
    sideTip: undefined,
    message:
      'The cameras could not locate the stylus tip for the probe. Make the tip visible in both views, then retry.',
  },
  {
    reason: 'tip-near-frame-edge',
    sideTip: { x: 110, y: 500 },
    message:
      'Place the stylus where its tip is clearly visible away from both camera frame edges, then retry the probe.',
  },
])(
  'does not start moving when the eye-level view reports $reason',
  async ({ reason, sideTip, message }) => {
    const robot = fakeRobot(() => 'clear');
    const observe = async () => ({ ...(await robot.observe()), sideTip });
    await expect(
      runCameraProbe({
        host: robot.host,
        tool: { offsetMm: { x: 0, y: 0, z: 0 } },
        motion: {
          actionSpeed: { kind: 'ratio', value: 0.1 },
          actionAcceleration: { kind: 'ratio', value: 0.1 },
        },
        correction,
        cameraIds: { overhead: 'top-cam', side: 'front-cam' },
        observe,
        signal: new AbortController().signal,
        options: { settleMs: 0 },
      }),
    ).rejects.toMatchObject({
      code: 'PROBE_INCOMPLETE',
      message,
      details: { probeReason: reason, view: 'side' },
    });
    expect(robot.moves).toHaveLength(0);
  },
);
