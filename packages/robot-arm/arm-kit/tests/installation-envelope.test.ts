import { expect, it } from '@rstest/core';
import {
  assertBoundaries,
  boundaryExcessMm,
} from '../src/application/teaching-constraints.js';
import { insideTravelSpace } from '../src/calibration/taught-position.js';
import type { CameraKeepOut, InstallationEnvelope } from '../src/contracts.js';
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
