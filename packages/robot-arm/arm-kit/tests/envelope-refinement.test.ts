import { expect, it } from '@rstest/core';
import { refineEnvelopeWithQuads } from '../src/calibration/envelope-refinement.js';
import type { InstallationEnvelope } from '../src/contracts.js';

const envelope: InstallationEnvelope = {
  id: 'envelope',
  derivedAt: '2026-12-01T00:00:00.000Z',
  robotProfileId: 'robot',
  toolProfileId: 'tool',
  cameraId: 'top-cam',
  robotGeometryRevision: 1,
  toolGeometryRevision: 1,
  boundaries: [
    {
      cameraId: 'top-cam',
      point: { x: 0, y: -80 },
      normal: { x: 0, y: -1 },
      source: 'derived-probe',
    },
    {
      cameraId: 'front-cam',
      point: { x: 0, y: 80 },
      normal: { x: 0, y: 1 },
      source: 'derived-probe',
    },
  ],
  cameras: [
    {
      cameraId: 'top-cam',
      role: 'overhead',
      towardCamera: { x: 0, y: -1 },
      foreshortening: 0.9,
    },
    {
      cameraId: 'front-cam',
      role: 'side',
      towardCamera: { x: 0, y: 1 },
      foreshortening: 0.3,
    },
  ],
  fidelity: 'probe',
  fingerprint: 'probe-fingerprint',
  probe: { planeZmm: 10, spanMm: 95, samples: 5 },
};

const quad = (x: number, y: number) => [
  { x: -x, y: -y },
  { x, y: -y },
  { x, y },
  { x: -x, y },
];

it('places the boundaries on the measured group and keeps the camera sides', () => {
  const refined = refineEnvelopeWithQuads({ envelope, quads: [quad(50, 25)] });
  expect(refined).toBeDefined();
  expect(refined!.fidelity).toBe('calibrated');
  expect(refined!.cameras).toEqual(envelope.cameras);
  expect(refined!.boundaries).toHaveLength(2);
  expect(refined!.boundaries[0].point.y).toBeCloseTo(-25 - 15, 6);
  expect(refined!.boundaries[1].point.y).toBeCloseTo(25 + 15, 6);
  expect(refined!.fingerprint).not.toBe('probe-fingerprint');
  // A wider group moves both boundaries outwards, never inwards.
  const wider = refineEnvelopeWithQuads({
    envelope,
    quads: [quad(60, 35)],
  })!;
  expect(wider.boundaries[0].point.y).toBeCloseTo(-35 - 15, 6);
  expect(wider.boundaries[1].point.y).toBeCloseTo(35 + 15, 6);
});

it('refuses to refine without quads or without a measured camera side', () => {
  expect(refineEnvelopeWithQuads({ envelope, quads: [] })).toBeUndefined();
  expect(
    refineEnvelopeWithQuads({
      envelope: { ...envelope, cameras: [] },
      quads: [quad(50, 25)],
    }),
  ).toBeUndefined();
});
