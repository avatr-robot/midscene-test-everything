import { expect, it, rstest } from '@rstest/core';
import type {
  AssistedCalibrationState,
  SideScreenRegion,
} from '../src/assisted-contracts.js';
import {
  type PreviewBoundary,
  calibrationPreviewPositions,
  projectPreviewPositions,
  sidePreviewPositions,
  teachingHasCameraBoundary,
} from '../src/calibration-server/preview-positions.js';
import type { CameraSession } from '../src/camera/session.js';
import type { CameraCorrection } from '../src/contracts.js';
import { fixture, pose } from './fixtures.js';

const correction: CameraCorrection = {
  sourceWidth: 640,
  sourceHeight: 480,
  rotation: 0,
  points: {
    topLeft: { x: 100, y: 100 },
    topRight: { x: 300, y: 100 },
    bottomRight: { x: 300, y: 200 },
    bottomLeft: { x: 100, y: 200 },
  },
};

/*
 * The fixture screen is 200 x 100 mm on the bench, spanning x 0..200 and
 * y -100..0. The overhead camera sees it square. The eye-level camera stands at
 * the +x end of the screen, so the test rotates the screen description to
 * portrait: 100 mm deep and 200 mm across, the way a real phone sits. One
 * taught boundary lives beyond the far end, the derived one beyond the near end.
 */
const overheadImage = (x: number, y: number) => ({ x: 100 + x, y: 100 - y });
const sideImage = (x: number, y: number) => ({
  x: 270 + 0.1 * x - 0.9 * y,
  y: 80 + 0.4 * x + 0.1 * y,
});
const sideRegion: SideScreenRegion = {
  sourceWidth: 640,
  sourceHeight: 480,
  left: 270,
  top: 60,
  right: 460,
  bottom: 120,
  // Clockwise from the top-left-most corner, as the region detector reports it.
  quad: [
    { x: 450, y: 60 },
    { x: 460, y: 100 },
    { x: 280, y: 120 },
    { x: 270, y: 80 },
  ],
};
const stripBoundaries: PreviewBoundary[] = [
  {
    role: 'overhead',
    cameraId: 'cam',
    point: { x: -15, y: -100 },
    normal: { x: -1, y: 0 },
  },
  {
    role: 'side',
    cameraId: 'side',
    point: { x: 115, y: -100 },
    normal: { x: 1, y: 0 },
  },
];

it('keeps the taught boundary as the durable completion signal', () => {
  expect(teachingHasCameraBoundary(undefined)).toBe(false);
  expect(
    teachingHasCameraBoundary({ poses: { reference: pose(10, 20, 30) } }),
  ).toBe(false);
  expect(
    teachingHasCameraBoundary({
      poses: {
        reference: pose(10, 20, 30),
        cameraBoundary: pose(10, 40, 30),
        cameraBoundaryEnd: pose(60, 40, 30),
      },
    }),
  ).toBe(true);
});

it('uses the perspective centre only for a recorded reference before fitting', () => {
  const trapezoid = {
    ...correction,
    points: {
      ...correction.points,
      bottomLeft: { x: 50, y: 200 },
      bottomRight: { x: 350, y: 200 },
    },
  };
  const markers = projectPreviewPositions(trapezoid, {
    reference: pose(),
    safe: pose(),
    cameraBoundary: pose(40, 0),
  });
  expect(markers?.reference?.x).toBeCloseTo(200);
  expect(markers?.reference?.y).toBeCloseTo(140);
  expect(markers?.safe).toBeUndefined();
  expect(markers?.cameraBoundary).toBeUndefined();
  expect(projectPreviewPositions(correction, {})).toBeUndefined();
});

it('uses the stylus footprint, output rotation and extrapolation outside the phone', async () => {
  const f = await fixture();
  try {
    for (const geometryFrame of [undefined, 'screen'] as const) {
      const fit = {
        calibration: { ...f.calibration, geometryFrame },
        screen: f.screen,
        offsetMm: { x: 10, y: 0, z: -40 },
      };
      const positions = projectPreviewPositions(
        { ...correction, rotation: 90 },
        { reference: pose(90, -50, 70), safe: pose(190, -125, 95) },
        fit,
      );
      expect(positions?.reference?.x).toBeCloseTo(200);
      expect(positions?.reference?.y).toBeCloseTo(150);
      expect(positions?.safe?.x).toBeCloseTo(350);
      expect(positions?.safe?.y).toBeCloseTo(100);
    }
  } finally {
    await f.cleanup();
  }
});

it('displays the accepted parking pose only for its current camera mapping', async () => {
  const f = await fixture();
  try {
    // This test covers the taught fallback, which a derived envelope supersedes.
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    const workstation = f.store.list().workstation!;
    await f.store.acceptDeviceBinding({
      ...workstation,
      deviceId: 'phone',
      revision: 0,
      vision: workstation.vision!,
    });
    let current = true;
    const camera = {
      camera: { id: 'cam' },
      getCorrection: () => correction,
      getPerspectiveValidity: () => undefined,
      isBindingCurrent: () => current,
    } as unknown as CameraSession;
    const read = () => calibrationPreviewPositions(f.runtime, camera, 'phone');
    expect(read()?.safe?.x).toBeCloseTo(200);
    expect(read()?.reference).toBeUndefined();
    const session = {
      stage: 'safety',
      mapping: { vision: workstation.vision },
      referencePosition: pose(50, -25, 70),
      cameraBoundaryPosition: pose(50, -75, 70),
      calibration: {
        candidate: {
          ...f.calibration,
          acceptanceStatus: 'pending',
          observationPose: pose(50, -25, 70),
        },
      },
    } as AssistedCalibrationState;
    const live = () =>
      calibrationPreviewPositions(f.runtime, camera, 'phone', { session });
    expect(live()?.reference?.x).toBeCloseTo(150);
    expect(live()?.safe).toBeUndefined();
    expect(live()?.cameraBoundary?.x).toBeCloseTo(150);
    expect(live()?.cameraBoundary?.y).toBeCloseTo(175);
    session.safePosition = pose(220, -50, 90);
    expect(live()?.safe?.x).toBeCloseTo(320);
    await f.store.saveInstallationTeaching({
      ...f.binding,
      id: 'teaching',
      cameraId: 'cam',
      referenceDeviceId: 'phone',
      recordedAt: new Date().toISOString(),
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: f.tool.geometryRevision,
      referencePose: pose(50, -25, 70),
      poses: {
        reference: pose(50, -25, 70),
        cameraBoundary: pose(50, -75, 70),
        cameraBoundaryEnd: pose(100, -75, 70),
      },
      cameraBoundary: { point: { x: 50, y: -75 }, normal: { x: 0, y: -1 } },
      corridorConfirmed: true,
    });
    expect(read()?.cameraBoundary?.y).toBeCloseTo(175);
    expect(read()?.cameraBoundaryLine?.end.x).toBeCloseTo(200);
    expect(read()?.cameraBoundaryLine?.allowed.y).toBeLessThan(175);
    current = false;
    expect(read()?.cameraBoundary).toBeUndefined();
    expect(read()?.safe).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

/** The overhead camera maps the 200 x 100 mm bench square to the test quad. */
it('draws the derived envelope instead of a hand-taught boundary', async () => {
  const f = await fixture();
  try {
    const workstation = f.store.list().workstation!;
    await f.store.acceptDeviceBinding({
      ...workstation,
      deviceId: 'phone',
      revision: 0,
      vision: workstation.vision!,
    });
    const camera = {
      camera: { id: 'cam' },
      getCorrection: () => correction,
      getPerspectiveValidity: () => undefined,
      isBindingCurrent: () => true,
    } as unknown as CameraSession;
    const read = () => calibrationPreviewPositions(f.runtime, camera, 'phone');
    // The fixture starts with a wide test envelope; this test owns its own.
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    expect(read()?.boundaries).toBeUndefined();
    await f.store.saveInstallationEnvelope({
      id: 'envelope',
      derivedAt: new Date().toISOString(),
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: f.tool.geometryRevision,
      boundaries: [
        {
          cameraId: 'cam',
          point: { x: 100, y: -40 },
          normal: { x: 0, y: -1 },
          source: 'derived-probe',
        },
        {
          cameraId: 'side',
          point: { x: 100, y: 40 },
          normal: { x: 0, y: 1 },
          source: 'derived-probe',
        },
      ],
      cameras: [
        {
          cameraId: 'cam',
          role: 'overhead',
          towardCamera: { x: 0, y: -1 },
          foreshortening: 0.9,
        },
      ],
      fidelity: 'calibrated',
      fingerprint: 'probe-1',
      probe: { planeZmm: 10, spanMm: 95, samples: 5 },
    });
    const positions = read();
    expect(positions?.boundaries).toHaveLength(2);
    expect(positions?.boundaries?.[0].role).toBe('overhead');
    expect(positions?.boundaries?.[1].role).toBe('side');
    // No hand-taught A/B poses exist in a generated envelope.
    expect(positions?.cameraBoundary).toBeUndefined();
    // Allowed sample: 20 mm inside the line, mapped by the overhead correction.
    expect(positions?.cameraBoundaryLine?.allowed.y).toBeCloseTo(120);
    await f.store.clearInstallationEnvelope({
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
    });
    expect(read()?.boundaries).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('shows estimated overhead boundaries before fitting the screen plane', async () => {
  const f = await fixture();
  try {
    const selection = {
      robotProfileId: f.robot.id,
      toolProfileId: f.tool.id,
      cameraId: 'cam',
      width: 640,
      height: 480,
    };
    await f.store.saveInstallationEnvelope({
      ...selection,
      id: 'probe-preview',
      derivedAt: new Date().toISOString(),
      robotGeometryRevision: f.robot.geometryRevision,
      toolGeometryRevision: f.tool.geometryRevision,
      boundaries: stripBoundaries.map(({ cameraId, point, normal }) => ({
        cameraId,
        point,
        normal,
        source: 'derived-probe',
      })),
      cameras: [
        {
          cameraId: 'cam',
          role: 'overhead',
          towardCamera: { x: -1, y: 0 },
          foreshortening: 0.9,
          probeHomography: [2, 0, 300, 0, -2, 300, 0, 0, 1],
          probeReference: { x: 50, y: -50 },
        },
        {
          cameraId: 'side',
          role: 'side',
          towardCamera: { x: 1, y: 0 },
          foreshortening: 0.2,
          probeHomography: [0, -3, 200, 2, 0, 200, 0, 0, 1],
          probeReference: { x: 50, y: -50 },
        },
      ],
      fidelity: 'probe',
      fingerprint: 'probe-preview',
    });
    const camera = {
      camera: { id: 'cam' },
      getCorrection: () => correction,
      getPerspectiveValidity: () => undefined,
      isBindingCurrent: () => true,
    } as unknown as CameraSession;
    const side = { ...sideRegion, cameraId: 'side' };
    const estimated = calibrationPreviewPositions(f.runtime, camera, 'new', {
      selection,
    });
    expect(estimated?.boundaries).toHaveLength(2);
    expect(estimated?.boundaries?.[0]).toMatchObject({
      role: 'overhead',
      estimated: true,
    });
    expect(estimated?.boundaries?.[0].start.x).toBeCloseTo(172.8);
    expect(estimated?.boundaries?.[0].start.y).toBeCloseTo(288);
    expect(estimated?.boundaries?.[1]).toMatchObject({
      role: 'side',
      estimated: true,
    });
    expect(estimated?.boundaries?.[1].start.x).toBeCloseTo(339.2);
    expect(
      calibrationPreviewPositions(f.runtime, camera, 'new', {
        selection,
        side,
      }),
    ).toBeUndefined();

    const workstation = f.store.list().workstation!;
    await f.store.acceptDeviceBinding({
      ...workstation,
      deviceId: 'phone',
      revision: 0,
      vision: workstation.vision!,
    });
    expect(
      calibrationPreviewPositions(f.runtime, camera, 'phone', { selection })
        ?.boundaries,
    ).toEqual(estimated?.boundaries);
    const envelope = f.store.installationEnvelope(selection)!;
    await f.store.saveInstallationEnvelope({
      ...envelope,
      fidelity: 'calibrated',
    });
    rstest.spyOn(f.store, 'getCalibration').mockReturnValue({
      ...f.calibration,
      pendingParkingBatchId: 'batch',
    });
    const overhead = calibrationPreviewPositions(f.runtime, camera, 'phone', {
      selection,
    });
    expect(overhead?.safe).toBeUndefined();
    expect(overhead?.boundaries).toHaveLength(2);
    for (const [index, x] of [-15, 115].entries()) {
      const boundary = overhead!.boundaries![index];
      expect(boundary.start.x).toBeCloseTo(overheadImage(x, -100).x);
      expect(boundary.estimated).toBeUndefined();
    }
    expect(
      calibrationPreviewPositions(f.runtime, camera, 'phone', {
        selection,
        side,
      }),
    ).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

/** The overhead camera maps the 200 x 100 mm bench square to the test quad. */
it('projects both camera-side boundaries into the overhead frame', async () => {
  const f = await fixture();
  try {
    const fit = {
      calibration: f.calibration,
      screen: f.screen,
      offsetMm: f.tool.offsetMm,
    };
    const positions = projectPreviewPositions(
      correction,
      {},
      fit,
      stripBoundaries,
    );
    expect(positions?.boundaries).toHaveLength(2);
    const [overhead, side] = positions!.boundaries!;
    expect(overhead.role).toBe('overhead');
    expect(overhead.cameraId).toBe('cam');
    expect(overhead.start.x).toBeCloseTo(overheadImage(-15, -150).x, 6);
    expect(overhead.start.y).toBeCloseTo(overheadImage(-15, -150).y, 6);
    expect(overhead.allowed.x).toBeCloseTo(overheadImage(5, -100).x, 6);
    expect(side.role).toBe('side');
    expect(side.cameraId).toBe('side');
    expect(side.start.x).toBeCloseTo(overheadImage(115, -50).x, 6);
    expect(side.start.y).toBeCloseTo(overheadImage(115, -50).y, 6);
    expect(side.allowed.y).toBeCloseTo(overheadImage(95, -100).y, 6);
    // The legacy line stays the primary boundary, so old readers keep working.
    expect(positions?.cameraBoundaryLine).toEqual({
      start: overhead.start,
      end: overhead.end,
      allowed: overhead.allowed,
    });
    expect(overhead.estimated).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('projects both camera-side boundaries into the eye-level frame', async () => {
  const f = await fixture();
  try {
    // The real phone is portrait: 100 mm deep along the camera axis.
    const fit = {
      calibration: f.calibration,
      screen: {
        ...f.screen,
        physicalWidthMm: 100,
        physicalHeightMm: 200,
      },
      offsetMm: f.tool.offsetMm,
    };
    const positions = sidePreviewPositions(sideRegion, stripBoundaries, fit);
    expect(positions?.boundaries).toHaveLength(2);
    const [overhead, side] = positions!.boundaries!;
    expect(overhead.start.x).toBeCloseTo(sideImage(-15, -150).x, 6);
    expect(overhead.start.y).toBeCloseTo(sideImage(-15, -150).y, 6);
    expect(overhead.end.x).toBeCloseTo(sideImage(-15, -50).x, 6);
    expect(overhead.allowed.x).toBeCloseTo(sideImage(5, -100).x, 6);
    expect(side.start.x).toBeCloseTo(sideImage(115, -50).x, 6);
    expect(side.start.y).toBeCloseTo(sideImage(115, -50).y, 6);
    expect(side.allowed.x).toBeCloseTo(sideImage(95, -100).x, 6);
    expect(side.allowed.y).toBeCloseTo(sideImage(95, -100).y, 6);
    // The far boundary stays beyond the screen, the near one this side of it:
    // a half turn of the corner assignment would swap these two.
    const centre = sideImage(50, -100);
    expect(overhead.start.y).toBeLessThan(centre.y);
    expect(side.start.y).toBeGreaterThan(centre.y);
    expect(overhead.estimated).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

it('falls back to the bounding quad and marks the result estimated', async () => {
  const f = await fixture();
  try {
    const fit = {
      calibration: f.calibration,
      screen: {
        ...f.screen,
        physicalWidthMm: 100,
        physicalHeightMm: 200,
      },
      offsetMm: f.tool.offsetMm,
    };
    const { quad: _quad, ...bbox } = sideRegion;
    const positions = sidePreviewPositions(bbox, stripBoundaries, fit);
    expect(positions?.boundaries).toHaveLength(2);
    const [overhead, side] = positions!.boundaries!;
    expect(overhead.estimated).toBe(true);
    expect(side.estimated).toBe(true);
    expect(overhead.start.y).toBeLessThan(side.start.y);
  } finally {
    await f.cleanup();
  }
});

it('refuses to guess a side boundary it cannot orient', async () => {
  const f = await fixture();
  try {
    const fit = {
      calibration: f.calibration,
      screen: {
        ...f.screen,
        physicalWidthMm: 100,
        physicalHeightMm: 200,
      },
      offsetMm: f.tool.offsetMm,
    };
    // An empty region has no quad to fit.
    expect(
      sidePreviewPositions(
        { ...sideRegion, right: sideRegion.left, quad: undefined },
        stripBoundaries,
        fit,
      ),
    ).toBeUndefined();
    // A square projection compresses both axes equally, so no corner wins.
    expect(
      sidePreviewPositions(
        {
          sourceWidth: 640,
          sourceHeight: 480,
          left: 100,
          top: 120,
          right: 250,
          bottom: 270,
          quad: [
            { x: 200, y: 120 },
            { x: 250, y: 170 },
            { x: 150, y: 270 },
            { x: 100, y: 220 },
          ],
        },
        stripBoundaries,
        fit,
      ),
    ).toBeUndefined();
    expect(sidePreviewPositions(sideRegion, stripBoundaries, undefined)).toBe(
      undefined,
    );
  } finally {
    await f.cleanup();
  }
});
