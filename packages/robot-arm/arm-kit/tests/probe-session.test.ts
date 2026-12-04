import { expect, it } from '@rstest/core';
import { insideEnvelope } from '../src/calibration/camera-envelope.js';
import {
  type ProbeHost,
  type ProbeReading,
  runCameraProbe,
} from '../src/calibration/probe-session.js';
import { applyHomography } from '../src/camera/vision-geometry.js';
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

it('stops once actual positions fit both sides at the confirmed starting height', async () => {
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
    observe: async (pose) => {
      expect(pose).toEqual(robot.pose());
      return robot.observe();
    },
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
  // Completing the pentagon would take five targets plus the first waypoint.
  expect(robot.moves.length).toBeLessThan(6);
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

it('starts towards the mapped screen when the tip is near a frame edge', async () => {
  const initialPose = { ...start, positionMm: { ...start.positionMm, x: 375 } };
  const robot = fakeRobot(() => 'clear', initialPose);
  await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    preferredCenter: { x: 0, y: 0 },
    observe: robot.observe,
    signal: new AbortController().signal,
    options: { settleMs: 0 },
  });
  expect(robot.moves[0].positionMm.x).toBeLessThan(initialPose.positionMm.x);
  expect(robot.moves[0].positionMm.z).toBe(initialPose.positionMm.z);
});

it('can verify a saved model using live samples before fitting a new model', async () => {
  const settings = {
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    options: { settleMs: 0 },
  } as const;
  const original = fakeRobot(() => 'clear');
  const { derivation } = await runCameraProbe({
    ...settings,
    host: original.host,
    observe: original.observe,
    signal: new AbortController().signal,
  });
  const current = fakeRobot(() => 'clear');
  const result = await runCameraProbe({
    ...settings,
    host: current.host,
    observe: current.observe,
    signal: new AbortController().signal,
    reuse: (observations) =>
      observations.length === 2 ? derivation : undefined,
  });
  expect(result.reused).toBe(true);
  expect(result.observations.map(({ tip }) => tip)).toEqual([
    start.positionMm,
    current.pose().positionMm,
  ]);
  expect(current.moves).toHaveLength(1);
});

/** Refuses targets outside the controller's reach. */
function boundedRobot(
  clearance: (tipZ: number) => ProbeReading['clearance'],
  refuse: (pose: CartesianPose) => boolean,
) {
  const robot = fakeRobot(clearance);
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
  const robot = boundedRobot(
    () => 'clear',
    ({ positionMm: { x, y } }) => Math.hypot(x, y) > 17.5,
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
  // The 40 mm pentagon is entirely out of reach; the 30 mm one fits.
  expect(result.attempts).toBe(2);
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(
    Math.max(
      ...result.poses.map((p) => Math.hypot(p.positionMm.x, p.positionMm.y)),
    ),
  ).toBeLessThanOrEqual(17.5);
});

it('measures both camera sides when the starting position is near two reach limits', async () => {
  const robot = boundedRobot(
    () => 'clear',
    ({ positionMm: { x, y } }) => x > 14 || y > 6,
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
    options: { settleMs: 0, attempts: 1 },
  });
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(
    result.poses.every(
      ({ positionMm: { x, y, z } }) =>
        Math.abs(x) <= 24 && Math.abs(y) <= 24 && z === 30,
    ),
  ).toBe(true);
});

it('samples toward a distant screen when the clipped pattern cannot place its corners', async () => {
  const robot = boundedRobot(
    () => 'clear',
    ({ positionMm }) => positionMm.x > 14,
  );
  const distant = page.map((corner) =>
    overhead({ ...corner, x: corner.x + 255 }),
  );
  const result = await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    additionalCorrections: [
      {
        ...correction,
        points: {
          topLeft: distant[0],
          topRight: distant[1],
          bottomRight: distant[2],
          bottomLeft: distant[3],
        },
      },
    ],
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    observe: async ({ positionMm }) => {
      const view = await robot.observe();
      if (positionMm.x !== 0 || positionMm.y !== 0) return view;
      // A subpixel error at the start preserves the local fits but makes the
      // distant screen's corner estimates disagree without a wider baseline.
      const { x, y } = normalise(overhead(positionMm));
      return { ...view, overheadTip: { x: x + 0.42, y } };
    },
    signal: new AbortController().signal,
    options: { settleMs: 0, attempts: 1 },
  });

  expect(result.derivation.boundaries).toHaveLength(2);
  expect(result.derivation.quads).toHaveLength(2);
  expect(result.observations.some(({ tip }) => tip.x > 9)).toBe(true);
  expect(
    robot.poses.every(
      ({ positionMm: { x, y, z } }) =>
        x >= -24 && x <= 14 && Math.abs(y) <= 24 && z === 30,
    ),
  ).toBe(true);
});

it('retains verified poses from both patterns when a single pattern is insufficient', async () => {
  const robot = boundedRobot(
    () => 'clear',
    ({ positionMm: { x, y } }) => x > 6 || x < -22 || y > 15 || y < -12,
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

  expect(result.attempts).toBe(2);
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(result.observations.map(({ tip }) => tip)).toContainEqual(
    robot.poses[0].positionMm,
  );
});

it('reports the reach limit when no pattern point is reachable', async () => {
  const robot = boundedRobot(
    () => 'clear',
    ({ positionMm: { x, y } }) => Math.hypot(x, y) > 1,
  );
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
  ).rejects.toMatchObject({
    code: 'PROBE_INCOMPLETE',
    details: { probeReason: 'unreachable-target' },
  });
  expect(robot.poses).toHaveLength(0);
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

it('returns inside both camera boundaries when the final sample is outside', async () => {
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
  expect(
    insideEnvelope(robot.pose().positionMm, result.derivation.boundaries),
  ).toBe(true);
});

it('fits both camera sides when the tip starts near an edge and stays visible', async () => {
  const robot = fakeRobot(() => 'clear');
  const result = await runCameraProbe({
    host: robot.host,
    tool: { offsetMm: { x: 0, y: 0, z: 0 } },
    motion: {
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
    },
    correction,
    cameraIds: { overhead: 'top-cam', side: 'front-cam' },
    observe: async () => {
      const reading = await robot.observe();
      const { x, y } = normalise(side(robot.pose().positionMm));
      return { ...reading, sideTip: { x: x - 390, y } };
    },
    signal: new AbortController().signal,
    options: { settleMs: 0 },
  });
  expect(result.derivation.boundaries).toHaveLength(2);
  expect(robot.moves[0].positionMm.x).toBeLessThan(10);
});

it('stops after one short move when an initially visible eye-level tip is lost', async () => {
  const robot = fakeRobot(() => 'clear');
  const observe = async (): Promise<ProbeReading> => {
    const reading = await robot.observe();
    return {
      ...reading,
      sideTip: robot.moves.length ? undefined : { x: 60, y: 500 },
    };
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
    details: { probeReason: 'tip-not-visible', view: 'side' },
  });
  expect(robot.moves).toHaveLength(1);
  expect(robot.moves[0].positionMm.x).toBeLessThan(10);
});

it.each([2, 4])(
  'reverses the short move if the eye-level margin shrinks (%s units/mm)',
  async (imageUnitsPerMm) => {
    const robot = fakeRobot(() => 'clear');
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
        observe: async (pose) => ({
          ...(await robot.observe()),
          sideTip: { x: 60 - imageUnitsPerMm * pose.positionMm.x, y: 500 },
        }),
        signal: new AbortController().signal,
        options: { settleMs: 0, attempts: 1 },
      }),
    ).rejects.toMatchObject({ code: 'PROBE_INCOMPLETE' });
    expect(robot.moves[0].positionMm.x).toBeGreaterThan(0);
    expect(robot.moves[0].positionMm.x).toBeLessThan(5);
    expect(robot.moves[1].positionMm.x).toBeLessThan(
      robot.moves[0].positionMm.x,
    );
  },
);

it.each(['overheadTip', 'sideTip'] as const)(
  'turns inward before spending a second stop along the edge in %s',
  async (view) => {
    const robot = fakeRobot(() => 'clear');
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
        observe: async (pose) => ({
          ...(await robot.observe()),
          [view]: { x: 500, y: 890 + pose.positionMm.x },
          clearance: robot.moves.length >= 2 ? 'too-low' : 'clear',
        }),
        signal: new AbortController().signal,
        options: { settleMs: 0 },
      }),
    ).rejects.toMatchObject({
      details: { probeReason: 'clearance-unconfirmed' },
    });
    expect(robot.moves).toHaveLength(2);
    const [first, second] = robot.moves.map((pose) => pose.positionMm);
    expect(second.x).toBeLessThan(first.x);
    expect(second.y).toBeCloseTo(first.y);
  },
);

it.each(['overhead', 'side'] as const)(
  'stops before the first move when the tip is visible inside the %s edge reserve',
  async (view) => {
    const robot = fakeRobot(() => 'clear');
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
        observe: async () => ({
          ...(await robot.observe()),
          [view === 'overhead' ? 'overheadTip' : 'sideTip']: { x: 989, y: 500 },
        }),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      code: 'PROBE_INCOMPLETE',
      details: { probeReason: 'frame-margin-limited', view },
    });
    expect(robot.moves).toHaveLength(0);
  },
);

it('holds position when the only reachable target would keep moving the tip outward', async () => {
  const robot = fakeRobot(() => 'clear');
  await expect(
    runCameraProbe({
      host: {
        ...robot.host,
        preflight: async ([pose]) => {
          if (Math.abs(pose.positionMm.y) > 0.01 || pose.positionMm.x < 0)
            throw new RobotArmError(
              'UNREACHABLE_TARGET',
              'Outside the test workspace',
              409,
            );
        },
      },
      tool: { offsetMm: { x: 0, y: 0, z: 0 } },
      motion: {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      },
      correction,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      observe: async (pose) => ({
        ...(await robot.observe()),
        overheadTip: { x: 920 + pose.positionMm.x * 3, y: 500 },
      }),
      signal: new AbortController().signal,
      options: { settleMs: 0, attempts: 1 },
    }),
  ).rejects.toMatchObject({
    details: { probeReason: 'frame-margin-limited', view: 'overhead' },
  });
  expect(robot.moves).toHaveLength(1);
  expect(920 + 3 * robot.pose().positionMm.x).toBeLessThan(960);
});

it('looks for an inward point before committing to a template', async () => {
  const robot = fakeRobot(() => 'clear');
  await expect(
    runCameraProbe({
      host: {
        ...robot.host,
        preflight: async ([pose]) => {
          if (Math.abs(pose.positionMm.y) > 0.01)
            throw new RobotArmError(
              'UNREACHABLE_TARGET',
              'Outside the test workspace',
              409,
            );
        },
      },
      tool: { offsetMm: { x: 0, y: 0, z: 0 } },
      motion: {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      },
      correction,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      observe: async ({ positionMm: { x } }) => ({
        ...(await robot.observe()),
        overheadTip: { x: 920 + x * 3, y: 500 },
        clearance: x < 0 ? 'too-low' : 'clear',
      }),
      signal: new AbortController().signal,
      options: { settleMs: 0, attempts: 1 },
    }),
  ).rejects.toMatchObject({
    details: { probeReason: 'clearance-unconfirmed', clearance: 'too-low' },
  });
  expect(robot.moves).toHaveLength(2);
  expect(robot.pose().positionMm.x).toBeLessThan(0);
});

it('tries the transverse axis when the first move leaves the margin unchanged', async () => {
  const robot = fakeRobot(() => 'clear');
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
      observe: async ({ positionMm: { y } }) => ({
        ...(await robot.observe()),
        overheadTip: { x: 920 + 3 * y, y: 500 },
        clearance: robot.moves.length >= 2 ? 'too-low' : 'clear',
      }),
      signal: new AbortController().signal,
      options: { settleMs: 0 },
    }),
  ).rejects.toMatchObject({
    details: { probeReason: 'clearance-unconfirmed', clearance: 'too-low' },
  });
  expect(robot.moves).toHaveLength(2);
  const [first, second] = robot.moves.map(({ positionMm }) => positionMm);
  expect(first.x).toBeGreaterThan(0);
  expect(second.x).toBeCloseTo(first.x);
  expect(Math.abs(second.y - first.y)).toBeGreaterThan(0);
});

it('reserves two supplemental samples for screen projection guidance', async () => {
  const robot = fakeRobot(() => 'clear');
  await expect(
    runCameraProbe({
      host: {
        ...robot.host,
        preflight: async ([
          {
            positionMm: { x, y },
          },
        ]) => {
          if (!robot.moves.length && (x < 0 || Math.abs(y) > 0.01))
            throw new RobotArmError(
              'UNREACHABLE_TARGET',
              'Outside the test workspace',
              409,
            );
        },
      },
      tool: { offsetMm: { x: 0, y: 0, z: 0 } },
      motion: {
        actionSpeed: { kind: 'ratio', value: 0.1 },
        actionAcceleration: { kind: 'ratio', value: 0.1 },
      },
      correction,
      cameraIds: { overhead: 'top-cam', side: 'front-cam' },
      observe: async ({ positionMm: { x, y } }) => ({
        // Starting near the overhead right edge blocks the first full leg.
        // The one-dimensional side view keeps the projection fit degenerate.
        overheadTip: { x: 920 + x * 3, y: 500 + y * 3 },
        sideTip: { x: 500 + y, y: 500 },
        clearance: 'clear',
      }),
      signal: new AbortController().signal,
      options: { settleMs: 0, attempts: 1 },
    }),
  ).rejects.toMatchObject({
    details: {
      probeReason: 'view-recovery-exhausted',
      supplementalSamples: 4,
      viewRecoverySamples: 4,
      projectionSupplementalSamples: 0,
    },
  });
});

it('does not start moving when the eye-level tip is missing', async () => {
  const robot = fakeRobot(() => 'clear');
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
      observe: async () => ({ ...(await robot.observe()), sideTip: undefined }),
      signal: new AbortController().signal,
      options: { settleMs: 0 },
    }),
  ).rejects.toMatchObject({
    code: 'PROBE_INCOMPLETE',
    details: { probeReason: 'tip-not-visible', view: 'side' },
  });
  expect(robot.moves).toHaveLength(0);
});
