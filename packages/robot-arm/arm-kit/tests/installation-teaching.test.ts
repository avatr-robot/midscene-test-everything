import { expect, it, rstest } from '@rstest/core';
import { assertCameraBoundary } from '../src/application/teaching-constraints.js';
import { type InstallationTeaching, RobotArmError } from '../src/contracts.js';
import { RobotDriverBoundary } from '../src/kernel/driver-boundary.js';
import { RobotArmRuntime } from '../src/runtime.js';
import { ProfileStore } from '../src/runtime/profile-store.js';
import { TestRobotAdapter } from '../src/testkit/test-adapter.js';
import { fixture, pose } from './fixtures.js';

it.each(['lift', 'traverse', 'lower'] as const)(
  'rechecks and retries a stationary %s within the same calibration',
  async (leg) => {
    const f = await fixture();
    const startPose = await f.adapter.getPose();
    const target = pose(110, -50, 100);
    const move = rstest
      .spyOn(RobotDriverBoundary.prototype, 'moveLinear')
      .mockRejectedValueOnce(
        new RobotArmError(
          'CALIBRATION_MOTION_NOT_STARTED',
          'The calibration move did not start',
          409,
          { startPose },
        ),
      );
    try {
      await f.runtime.collectAutomaticPoints(f.binding, async (host) => {
        await host.move(target, {
          referenceTravel: {
            attemptId: 'stationary-approach',
            direction: 'approach',
            leg,
          },
        });
      });
      expect(move).toHaveBeenCalledTimes(2);
      expect(move.mock.calls[0]?.[1]).toMatchObject({
        detectStartFailure: true,
      });
      expect(f.adapter.movements).toEqual([target]);
      expect((await f.runtime.state()).requiresOperatorRecovery).toBe(false);
    } finally {
      move.mockRestore();
      await f.cleanup();
    }
  },
);

it('replans and retries a shared parking move confirmed not to have started', async () => {
  const f = await fixture();
  const startPose = await f.adapter.getPose();
  const target = pose(110, -50, 100);
  const move = rstest
    .spyOn(RobotDriverBoundary.prototype, 'moveLinear')
    .mockRejectedValueOnce(
      new RobotArmError(
        'CALIBRATION_MOTION_NOT_STARTED',
        'The calibration move did not start',
        409,
        { startPose },
      ),
    );
  try {
    const starts: (typeof startPose)[] = [];
    await f.runtime.collectAutomaticPoints(f.binding, async (host) => {
      starts.push(await host.read());
      await host.preflight([target]);
      await host.move(target, {
        sharedParkingTravel: { rank: 4, leg: 'Shared parking traverse' },
      });
    });
    expect(starts).toEqual([startPose, startPose]);
    expect(move).toHaveBeenCalledTimes(2);
    expect(move.mock.calls[0]?.[1]).toMatchObject({ detectStartFailure: true });
    expect(f.adapter.movements).toEqual([target]);
  } finally {
    move.mockRestore();
    await f.cleanup();
  }
});

it('does not repeat a shared parking move when command completion is unknown', async () => {
  const f = await fixture();
  const move = rstest
    .spyOn(RobotDriverBoundary.prototype, 'moveLinear')
    .mockRejectedValueOnce(
      new RobotArmError(
        'COMMAND_TIMEOUT',
        'Command completion is unknown',
        504,
      ),
    );
  try {
    await expect(
      f.runtime.collectAutomaticPoints(f.binding, (host) =>
        host.move(pose(110, -50, 100), {
          sharedParkingTravel: { rank: 4, leg: 'Shared parking traverse' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'COMMAND_TIMEOUT' });
    expect(move).toHaveBeenCalledTimes(1);
  } finally {
    move.mockRestore();
    await f.cleanup();
  }
});

it('rebuilds the calibration approach after a disconnect known to precede dispatch', async () => {
  const f = await fixture();
  const move = rstest
    .spyOn(RobotDriverBoundary.prototype, 'moveLinear')
    .mockRejectedValueOnce(
      new RobotArmError(
        'DISCONNECTED',
        'Motion channel dropped before dispatch',
        503,
        {
          beforeMotionSubmission: true,
        },
      ),
    );
  const rechecking: boolean[] = [];
  const collect = rstest.fn(
    async (
      host: Parameters<
        Parameters<typeof f.runtime.collectAutomaticPoints>[1]
      >[0],
    ) => {
      await host.read();
      await host.move(pose(110, -50, 100));
    },
  );
  try {
    await f.runtime.collectAutomaticPoints(
      {
        ...f.binding,
        onPayloadRecheck: (waiting) => rechecking.push(waiting),
      },
      collect,
    );
    expect(collect).toHaveBeenCalledTimes(2);
    expect(rechecking).toEqual([true, false]);
    expect(f.adapter.movements).toEqual([pose(110, -50, 100)]);
    expect((await f.runtime.state()).recoveryRequired).toBe(false);
    expect(f.store.list().pendingOperation).toBeUndefined();
  } finally {
    move.mockRestore();
    await f.cleanup();
  }
});

it('returns from boundary readback noise without commanding a point across the plane, and uses configured motion for both taught positions', async () => {
  const f = await fixture();
  try {
    const tool = await f.store.putTool({
      ...f.tool,
      offsetMm: { x: 4, y: -2, z: -10 },
    });
    const binding = {
      ...f.binding,
      cameraId: 'cam',
    };
    const motion = {
      actionSpeed: { kind: 'ratio' as const, value: 0.35 },
      actionAcceleration: { kind: 'ratio' as const, value: 0.22 },
    };
    const reference = pose(100, -50, 90);
    const boundary = pose(160, 30, 75);
    await f.store.saveInstallationTeaching({
      ...binding,
      id: 'mount',
      recordedAt: new Date().toISOString(),
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: tool.geometryRevision,
      referencePose: reference,
      poses: { reference, cameraBoundary: boundary },
      cameraBoundary: { point: { x: 164, y: 28 }, normal: { x: 0.6, y: 0.8 } },
      corridorConfirmed: true,
    });
    // A 0.5 mm readback error along the taught plane's unit normal.
    const justOutside = pose(160.3, 30.4, 75);
    const move = rstest.spyOn(f.adapter, 'moveLinear');
    f.adapter.setPoseForTesting(justOutside);
    await f.runtime.positionInstallationPoint(
      { ...binding, motion },
      'cameraBoundary',
    );
    for (const [, options] of move.mock.calls) {
      expect(options).toMatchObject({
        speed: motion.actionSpeed,
        acceleration: motion.actionAcceleration,
      });
    }
    expect(f.adapter.movements.at(-1)).toEqual(boundary);
    for (const { positionMm: p } of f.adapter.movements) {
      expect((p.x - 160) * 0.6 + (p.y - 30) * 0.8).toBeLessThanOrEqual(1e-10);
    }
    move.mockClear();
    f.adapter.setPoseForTesting(justOutside);
    await f.runtime.positionInstallationPoint(
      { ...binding, motion },
      'reference',
    );
    expect(move.mock.calls.map(([p]) => p.positionMm.z)).toEqual([90, 90]);
    expect(move.mock.calls[0][0].positionMm.x).toBeCloseTo(160, 9);
    expect(move.mock.calls[0][0].positionMm.y).toBeCloseTo(30, 9);
    for (const [, options] of move.mock.calls) {
      expect(options).toMatchObject({
        speed: motion.actionSpeed,
        acceleration: motion.actionAcceleration,
      });
    }
    expect(f.adapter.movements.at(-1)).toEqual(reference);
    move.mockClear();
    await f.runtime.positionInstallationPoint(
      { ...binding, motion },
      'reference',
    );
    expect(move).not.toHaveBeenCalled();

    // Even a much smaller excess is rejected for a requested target.
    await expect(
      f.runtime.collectAutomaticPoints(binding, (host) =>
        host.move(pose(160.000006, 30.000008, 75)),
      ),
    ).rejects.toMatchObject({
      code: 'CAMERA_BOUNDARY_EXCEEDED',
      details: { boundaryExcessMm: expect.closeTo(0.00001, 9) },
    });
    f.adapter.setPoseForTesting(pose(160.3006, 30.4008, 75));
    for (const point of ['reference', 'cameraBoundary'] as const) {
      await expect(
        f.runtime.positionInstallationPoint({ ...binding, motion }, point),
      ).rejects.toMatchObject({ code: 'CAMERA_BOUNDARY_EXCEEDED' });
    }
    expect(move).not.toHaveBeenCalled();
  } finally {
    await f.cleanup();
  }
});

it('persists mounting per camera, reuses it across screens and invalidates changed tool geometry', async () => {
  const f = await fixture();
  try {
    const teaching: InstallationTeaching = {
      id: 'mount',
      recordedAt: new Date().toISOString(),
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: f.tool.geometryRevision,
      referencePose: pose(100, 50, 80),
      poses: {
        reference: pose(100, 50, 80),
        cameraBoundary: pose(100, 100, 80),
      },
      cameraBoundary: { point: { x: 100, y: 100 }, normal: { x: 0, y: 1 } },
      corridorConfirmed: true,
    };
    await f.store.saveInstallationTeaching(teaching);
    const reloaded = new ProfileStore(f.store.filePath);
    await reloaded.load();
    const selection = {
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    };
    expect(reloaded.installationTeaching(selection)?.id).toBe('mount');
    expect(
      reloaded.installationTeaching({ ...selection, cameraId: 'other' }),
    ).toBeUndefined();
    expect(() =>
      assertCameraBoundary(pose(10000, 100, 80), teaching, { tool: f.tool }),
    ).not.toThrow();
    expect(() =>
      assertCameraBoundary(pose(100, 100.01, 80), teaching, { tool: f.tool }),
    ).toThrow('boundary');
    await reloaded.putTool({ ...f.tool, offsetMm: { x: 0, y: 0, z: -100 } });
    expect(reloaded.installationTeaching(selection)).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('rejects probe routes crossing a taught camera boundary before submitting movement', async () => {
  const f = await fixture();
  try {
    // This test covers the legacy taught boundary, which a derived envelope
    // supersedes; the fixture's wide test envelope has to go.
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    await f.store.saveInstallationTeaching({
      id: 'mount',
      recordedAt: new Date().toISOString(),
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: f.tool.geometryRevision,
      referencePose: pose(100, 50, 80),
      poses: {
        reference: pose(100, 50, 80),
        cameraBoundary: pose(100, 100, 80),
      },
      cameraBoundary: { point: { x: 100, y: 100 }, normal: { x: 0, y: 1 } },
      corridorConfirmed: true,
    });
    await expect(
      f.runtime.collectAutomaticPoints(
        { ...f.binding, cameraId: 'cam' },
        async (host) => {
          await host.preflight!([pose(100, 50, 80), pose(100, 101, 80)]);
          await host.move(pose(100, 50, 80));
        },
      ),
    ).rejects.toMatchObject({ code: 'CAMERA_BOUNDARY_EXCEEDED' });
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

it('keeps drag mode while recording the installation start and saves only the current confirmed draft', async () => {
  const f = await fixture();
  try {
    const binding = { ...f.binding, cameraId: 'cam' };
    await f.runtime.enterDragMode(binding);
    const draft = await f.runtime.captureInstallationPoint(
      binding,
      'reference',
    );
    expect((await f.runtime.state()).state.dragMode).toBe(true);
    expect(draft.poses.reference?.positionMm).toEqual({
      x: 100,
      y: -50,
      z: 100,
    });
    const reloaded = new ProfileStore(f.store.filePath);
    await reloaded.load();
    expect(reloaded.list().installationTeachingDrafts?.[0].id).toBe(draft.id);
    await f.runtime.exitDragMode();
    await expect(
      f.runtime.teachInstallation({
        binding,
        draftId: 'stale',
        corridorConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'STALE_CONTEXT' });
    await expect(
      f.runtime.teachInstallation({
        binding,
        draftId: draft.id,
        corridorConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const saved = await f.runtime.teachInstallation({
      binding,
      draftId: draft.id,
      corridorConfirmed: true,
    });
    // The camera side is measured by the probe; the teaching is the start.
    expect(saved.poses.cameraBoundary).toBeUndefined();
    expect(saved.cameraBoundary).toBeUndefined();
    expect(saved.referenceDeviceId).toBe(f.screen.id);
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

it('records an installation start on a mock adapter without inventing a boundary', async () => {
  const adapter = new TestRobotAdapter({
    jointCount: 4,
    motionDurationMs: 10,
    initialPose: pose(100, -50, 100),
    connectionIdentity: 'mock://mg400',
  });
  const f = await fixture(4, 10, adapter);
  try {
    const binding = { ...f.binding, cameraId: 'cam' };
    await f.runtime.enterDragMode(binding);
    const draft = await f.runtime.captureInstallationPoint(
      binding,
      'reference',
    );
    expect(draft.poses.reference?.positionMm).toEqual({
      x: 100,
      y: -50,
      z: 100,
    });
    await f.runtime.exitDragMode();
    const saved = await f.runtime.teachInstallation({
      binding,
      draftId: draft.id,
      corridorConfirmed: true,
    });
    expect(saved.poses.cameraBoundary).toBeUndefined();
    expect(saved.cameraBoundary).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('refuses to record the camera-side boundary by hand', async () => {
  const f = await fixture();
  try {
    const binding = { ...f.binding, cameraId: 'cam' };
    await f.runtime.enterDragMode(binding);
    await f.runtime.captureInstallationPoint(binding, 'reference');
    await expect(
      f.runtime.captureInstallationPoint(binding, 'cameraBoundary' as never),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message:
        'The camera-side boundary is measured by the probe, not recorded by hand.',
    });
  } finally {
    await f.cleanup();
  }
});

it('records both camera-side boundary points when single-camera teaching is enabled', async () => {
  const f = await fixture();
  try {
    const binding = { ...f.binding, cameraId: 'cam' };
    await f.runtime.enterDragMode(binding);
    await f.runtime.captureInstallationPoint(binding, 'reference', true);

    f.adapter.setPoseForTesting(pose(100, 0, 100));
    await f.runtime.captureInstallationPoint(binding, 'cameraBoundary', true);
    f.adapter.setPoseForTesting(pose(140, 0, 100));
    const draft = await f.runtime.captureInstallationPoint(
      binding,
      'cameraBoundaryEnd',
      true,
    );
    expect(draft.poses.cameraBoundary).toBeDefined();
    expect(draft.poses.cameraBoundaryEnd).toBeDefined();

    await f.runtime.exitDragMode();
    const saved = await f.runtime.teachInstallation(
      {
        binding,
        draftId: draft.id,
        corridorConfirmed: true,
      },
      true,
    );
    expect(saved.poses.cameraBoundary).toBeDefined();
    expect(saved.poses.cameraBoundaryEnd).toBeDefined();
    expect(saved.cameraBoundary?.normal).toEqual({ x: 0, y: 1 });
  } finally {
    await f.cleanup();
  }
});

it('can exit a surviving physical Drag mode after the local lease is lost', async () => {
  const f = await fixture();
  try {
    await f.runtime.enterDragMode(f.binding);
    const replacement = new RobotArmRuntime({
      adapter: f.adapter,
      profileStore: f.store,
      auditStore: f.auditStore,
    });
    await replacement.initialize();
    expect((await replacement.state()).state.dragMode).toBe(true);
    await replacement.exitDragMode(true);
    expect((await replacement.state()).state.dragMode).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('can confirm Drag exit after Stop while retaining the explicit recovery gate', async () => {
  const f = await fixture();
  try {
    await f.runtime.enterDragMode(f.binding);
    await f.runtime.stop();
    await f.runtime.exitDragMode();
    const state = await f.runtime.state(undefined, { fresh: true });
    expect(state.state.dragMode).toBe(false);
    expect(state.recoveryRequired).toBe(true);
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});
