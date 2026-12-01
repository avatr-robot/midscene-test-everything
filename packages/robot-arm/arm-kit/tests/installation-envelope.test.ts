import { expect, it } from '@rstest/core';
import {
  assertBoundaries,
  boundaryExcessMm,
} from '../src/application/teaching-constraints.js';
import { insideTravelSpace } from '../src/calibration/taught-position.js';
import type {
  CameraKeepOut,
  InstallationCameraProbe,
  InstallationEnvelope,
} from '../src/contracts.js';
import { ProfileStore } from '../src/runtime/profile-store.js';
import { fixture, pose } from './fixtures.js';

/** A strip: the overhead camera sits at -y, the eye-level one at +y. */
const strip: CameraKeepOut[] = [
  {
    cameraId: 'cam',
    point: { x: 0, y: -40 },
    normal: { x: 0, y: -1 },
    source: 'derived-probe',
  },
  {
    cameraId: 'side',
    point: { x: 0, y: 40 },
    normal: { x: 0, y: 1 },
    source: 'derived-probe',
  },
];

it('measures the tip against every half-plane and takes the worst', () => {
  expect(boundaryExcessMm({ x: 0, y: 0, z: 0 }, strip)).toBeCloseTo(-40);
  expect(boundaryExcessMm({ x: 0, y: 45, z: 0 }, strip)).toBeCloseTo(5);
  expect(boundaryExcessMm({ x: 0, y: -45, z: 0 }, strip)).toBeCloseTo(5);
  expect(insideTravelSpace({ x: 0, y: 0, z: 0 }, strip, -100)).toBe(true);
  expect(insideTravelSpace({ x: 0, y: 45, z: 0 }, strip, -100)).toBe(false);
  // The height floor is separate from the half-planes.
  expect(insideTravelSpace({ x: 0, y: 0, z: 0 }, strip, 1)).toBe(false);
});

it('refuses a pose past either camera side', async () => {
  const f = await fixture();
  try {
    expect(() =>
      assertBoundaries(pose(0, 0, 0), strip, { tool: f.tool }),
    ).not.toThrow();
    expect(() =>
      assertBoundaries(pose(0, 45, 0), strip, { tool: f.tool }),
    ).toThrow(/camera-side boundary/);
    expect(() =>
      assertBoundaries(pose(0, -45, 0), strip, { tool: f.tool }),
    ).toThrow(/camera-side boundary/);
  } finally {
    await f.cleanup();
  }
});

function envelope(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<InstallationEnvelope> = {},
): InstallationEnvelope {
  return {
    id: 'envelope',
    derivedAt: new Date().toISOString(),
    robotProfileId: f.robot.id,
    toolProfileId: f.tool.id,
    cameraId: 'cam',
    robotGeometryRevision: f.robot.geometryRevision,
    toolGeometryRevision: f.tool.geometryRevision,
    boundaries: strip,
    cameras: [
      {
        cameraId: 'cam',
        role: 'overhead',
        towardCamera: { x: 0, y: -1 },
        foreshortening: 0.9,
        residualPx: 1.2,
        samples: 5,
      },
      {
        cameraId: 'side',
        role: 'side',
        towardCamera: { x: 0, y: 1 },
        foreshortening: 0.3,
        residualPx: 2.1,
        samples: 5,
      },
    ],
    fidelity: 'probe',
    fingerprint: 'fingerprint-1',
    probe: { planeZmm: 10, spanMm: 100, samples: 5 },
    ...overrides,
  };
}

it('stores one envelope per camera and drops it on request', async () => {
  const f = await fixture();
  try {
    // The fixture starts with a wide test envelope; this test owns its own.
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    expect(
      f.store.installationEnvelope({
        robotProfileId: f.robot.id,
        toolProfileId: f.tool.id,
        cameraId: 'cam',
      }),
    ).toBeUndefined();
    await f.store.saveInstallationEnvelope(envelope(f));
    const stored = f.store.installationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    expect(stored?.id).toBe('envelope');
    expect(stored?.boundaries).toHaveLength(2);
    expect(stored?.fingerprint).toBe('fingerprint-1');
    // A refreshed envelope replaces the previous one.
    await f.store.saveInstallationEnvelope(
      envelope(f, { id: 'refresh', fingerprint: 'fingerprint-2' }),
    );
    const refreshed = f.store
      .list()
      .installationEnvelopes?.map((entry) => entry.id);
    expect(refreshed).toEqual(['refresh']);
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    expect(f.store.list().installationEnvelopes).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it('rejects an envelope for stale geometry or a malformed boundary', async () => {
  const f = await fixture();
  try {
    await expect(
      f.store.saveInstallationEnvelope(
        envelope(f, { robotGeometryRevision: f.robot.geometryRevision + 1 }),
      ),
    ).rejects.toThrow(/geometry changed/);
    await expect(
      f.store.saveInstallationEnvelope(
        envelope(f, {
          boundaries: [
            {
              point: { x: 0, y: 0 },
              normal: { x: 1, y: 1 },
              source: 'derived-probe',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/unit normals/);
  } finally {
    await f.cleanup();
  }
});

it('requires automatic screen motion to stay inside a camera-side limit', async () => {
  const f = await fixture();
  try {
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    const action = () =>
      f.runtime.execute(f.request({ type: 'tap', point: { x: 500, y: 250 } }));
    await expect(action()).rejects.toMatchObject({
      code: 'CAMERA_ENVELOPE_REQUIRED',
    });
    await f.store.saveInstallationEnvelope(
      envelope(f, {
        boundaries: [
          {
            cameraId: 'cam',
            point: { x: 150, y: 0 },
            normal: { x: 1, y: 0 },
            source: 'derived-probe',
          },
          strip[1],
        ],
      }),
    );
    await expect(
      f.runtime.execute(f.request({ type: 'tap', point: { x: 900, y: 250 } })),
    ).rejects.toMatchObject({ code: 'CAMERA_BOUNDARY_EXCEEDED' });
    expect(f.adapter.movements).toHaveLength(0);
    // A fresh envelope lets the same action run.
    await f.store.saveInstallationEnvelope(
      envelope(f, {
        id: 'fresh',
        boundaries: [
          {
            cameraId: 'cam',
            point: { x: 0, y: -1000 },
            normal: { x: 0, y: -1 },
            source: 'derived-probe',
          },
          {
            cameraId: 'side',
            point: { x: 0, y: 1000 },
            normal: { x: 0, y: 1 },
            source: 'derived-probe',
          },
        ],
      }),
    );
    await expect(action()).resolves.toBeDefined();
  } finally {
    await f.cleanup();
  }
});

it('uses the envelope published by the probe and rejects a later change', async () => {
  const f = await fixture();
  const input = { ...f.binding, cameraId: 'cam' };
  try {
    await f.store.clearInstallationEnvelope(input);
    const collection = f.runtime.collectAutomaticPoints(input, async (host) => {
      const allowed = pose(100, 0, 100);
      const outside = pose(100, 45, 100);
      await f.runtime.withProbeWindow(async () => {
        await host.preflight([outside]);
        await f.store.saveInstallationEnvelope(envelope(f));
      });
      await host.preflight([allowed]);
      await expect(host.preflight([outside])).rejects.toMatchObject({
        code: 'CAMERA_BOUNDARY_EXCEEDED',
      });
      await expect(host.move(outside)).rejects.toMatchObject({
        code: 'CAMERA_BOUNDARY_EXCEEDED',
      });
      await f.store.saveInstallationEnvelope(
        envelope(f, { fingerprint: 'refined' }),
      );
      await host.move(allowed);
    });
    await expect(collection).rejects.toMatchObject({
      code: 'CALIBRATION_INVALID',
    });
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

it('uses the provisional refinement only while the automatic verification envelope is current', async () => {
  const f = await fixture();
  const initialBoundary = { ...strip[0], point: { x: 0, y: -60 } };
  const original = envelope(f, { boundaries: [initialBoundary] });
  const verification = {
    cameraId: original.cameraId,
    id: original.id,
    fingerprint: original.fingerprint,
    boundaries: [{ ...initialBoundary, point: { x: 0, y: -120 } }],
  };
  try {
    await f.store.saveInstallationEnvelope(original);
    const session = await f.runtime.startCalibration(
      f.binding,
      f.calibration.id,
      {
        reuseObservation: true,
        auto: {
          startPose: f.calibration.observationPose,
          fast: false,
          evidence: {
            planeRmseMm: 0,
            gridRmsPx: 0,
            gridRmsMm: 0,
            validationRmsPx: 0,
            validationMaxPx: 0,
            validationMaxMm: 0,
            coverage: 1,
            samples: [],
          },
        },
      },
    );
    const run = (
      replacement?: typeof verification,
      beforeMove?: () => Promise<void>,
    ) =>
      f.runtime.calibrationCommand(
        session.id,
        {
          type: 'verify-automatic-boundary',
          boundaryStep: 'hover',
          accepted: true,
          commandId: crypto.randomUUID(),
          expectedRevision: session.revision,
        },
        beforeMove,
        undefined,
        undefined,
        replacement,
      );
    await expect(run()).rejects.toMatchObject({
      code: 'CAMERA_BOUNDARY_EXCEEDED',
      details: { cameraBoundary: { cameraId: 'cam' } },
    });

    const additional = {
      ...original,
      id: 'additional',
      cameraId: 'other',
      boundaries: [{ ...initialBoundary, cameraId: 'other' }],
    };
    await f.store.saveInstallationEnvelope(additional);
    await expect(run(verification)).rejects.toMatchObject({
      code: 'CAMERA_BOUNDARY_EXCEEDED',
      details: { cameraBoundary: { cameraId: 'other' } },
    });
    await f.store.clearInstallationEnvelope(additional);

    await expect(
      run(verification, () =>
        f.store.saveInstallationEnvelope({
          ...original,
          fingerprint: 'changed',
        }),
      ),
    ).rejects.toMatchObject({ code: 'STALE_CONTEXT' });
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

it('treats an envelope from another camera mapping or screen set as absent', async () => {
  const f = await fixture();
  const lookup = () =>
    f.store.installationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
  try {
    // The fixture's vision binding is 'f'.
    await f.store.saveInstallationEnvelope(
      envelope(f, { id: 'old-lens', visionFingerprint: 'somewhere-else' }),
    );
    expect(lookup()).toBeUndefined();
    await f.store.saveInstallationEnvelope(
      envelope(f, { id: 'old-group', screenIds: ['a-screen-that-is-gone'] }),
    );
    expect(lookup()).toBeUndefined();
    await f.store.saveInstallationEnvelope(
      envelope(f, { id: 'current', visionFingerprint: 'f', screenIds: [] }),
    );
    expect(lookup()?.id).toBe('current');
    expect(
      f.store.installationEnvelopes(f.robot.id, f.tool.id).map((e) => e.id),
    ).toEqual(['current']);
  } finally {
    await f.cleanup();
  }
});

it('keeps a fully mapped envelope when a batch switches its active screen', async () => {
  const f = await fixture();
  const binding = {
    robotProfileId: f.robot.id,
    toolProfileId: f.tool.id,
    cameraId: 'cam',
  };
  const lookup = () => f.store.installationEnvelope(binding);
  const workstation = f.store.list().workstation!;
  const vision = workstation.vision!;
  const saveMapping = (id: string, fingerprint: string) =>
    f.store.saveCalibrationMapping(id, {
      geometryKey: 'geometry',
      mapping: {
        vision: { ...vision, fingerprint },
        webToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        layout: f.calibration.verification!.web!.layout,
        markerErrorPx: 0,
        accuracy: {
          fit: { count: 4, meanErrorCssPx: 0, maxErrorCssPx: 0 },
          validation: { count: 2, meanErrorCssPx: 0, maxErrorCssPx: 0 },
        },
      },
    });
  const scoped = {
    visionFingerprint: vision.fingerprint,
    screenIds: ['first', 'second'],
    screenMappingFingerprints: { first: vision.fingerprint, second: 'f2' },
  };
  try {
    await f.store.saveScreenTarget({
      id: 'first',
      name: 'First',
      cameraId: 'cam',
    });
    await f.store.saveScreenTarget({
      id: 'second',
      name: 'Second',
      cameraId: 'cam',
    });
    await saveMapping('first', vision.fingerprint);
    await saveMapping('second', 'f2');
    await f.store.saveInstallationEnvelope(envelope(f, scoped));

    const other = await f.store.putScreen({ ...f.screen, id: 'other' });
    const switched = await f.store.putWorkstation({
      ...workstation,
      screenProfileId: other.id,
      calibrationProfileId: '',
    });
    expect(lookup()?.id).toBe('envelope');
    await f.store.confirmVision(
      { ...vision, fingerprint: 'f2' },
      switched.revision,
    );
    expect(lookup()?.id).toBe('envelope');
    expect(f.store.installationEnvelopes(f.robot.id, f.tool.id)).toHaveLength(
      1,
    );

    await f.store.saveInstallationEnvelope(
      envelope(f, {
        ...scoped,
        screenMappingFingerprints: { first: vision.fingerprint },
      }),
    );
    expect(lookup()).toBeUndefined();

    await f.store.saveInstallationEnvelope(envelope(f, scoped));
    await saveMapping('first', 'changed');
    expect(lookup()).toBeUndefined();

    await saveMapping('first', vision.fingerprint);
    await f.store.positionChanged('camera');
    expect(lookup()).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('keeps recent camera probe heights independently of the screen mapping', async () => {
  const f = await fixture();
  const binding = {
    robotProfileId: f.robot.id,
    toolProfileId: f.tool.id,
    cameraId: 'cam',
    sideCameraId: 'side',
    overheadSize: { width: 1920, height: 1080 },
    sideSize: { width: 1280, height: 720 },
  };
  const probe = (
    planeZmm: number,
    capturedSecond: number,
  ): InstallationCameraProbe => ({
    ...binding,
    robotGeometryRevision: f.robot.geometryRevision,
    toolGeometryRevision: f.tool.geometryRevision,
    sampledAt: new Date(
      Date.UTC(2026, 0, 1, 0, 0, capturedSecond),
    ).toISOString(),
    planeZmm,
    orientation: pose(0, 0, planeZmm).orientation,
    samples: Array.from({ length: 5 }, (_, index) => ({
      tip: { x: 100 + index, y: index, z: planeZmm },
      overhead: { x: 200 + index, y: 100 + index },
      side: { x: 300 + index, y: 400 + index },
    })),
  });
  const save = (sample: InstallationCameraProbe) =>
    f.store.saveInstallationEnvelope(
      envelope(f, {
        probe: { planeZmm: sample.planeZmm, spanMm: 50, samples: 5 },
      }),
      sample,
    );
  try {
    for (const [index, height] of [10, 20, 30, 40, 50, 40.25].entries())
      await save(probe(height, index));
    // Reordered commits cannot replace more recent evidence at this height.
    await save(probe(40.1, 1));
    await f.store.saveInstallationEnvelope(
      envelope(f, { screenIds: ['obsolete-screen'] }),
    );

    const reopened = new ProfileStore(f.store.filePath);
    await reopened.load();
    expect(reopened.installationEnvelope(binding)).toBeUndefined();
    const records = reopened.installationCameraProbes({
      ...binding,
      overheadSize: { ...binding.overheadSize, verticalFlip: false },
    });
    expect(records.map(({ planeZmm }) => planeZmm)).toEqual([
      40.25, 50, 30, 20,
    ]);
    records[0].samples[0].side.x = 0;
    expect(
      reopened.installationCameraProbes(binding)[0].samples[0].side.x,
    ).toBe(300);
    expect(
      reopened.installationCameraProbes({
        ...binding,
        overheadSize: { ...binding.overheadSize, verticalFlip: true },
      }),
    ).toEqual([]);
  } finally {
    await f.cleanup();
  }
});
