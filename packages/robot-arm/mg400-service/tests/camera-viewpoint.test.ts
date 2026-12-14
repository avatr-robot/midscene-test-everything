import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { expect, it } from '@rstest/core';
import {
  type CameraEntry,
  type CameraScreen,
  calibrationCameraMode,
  cameraForScreenCalibration,
  cameraViewpointAssignments,
  cameraViewpointCandidates,
  cameraViewpointOf,
  cameraViewpointOrDefault,
  controllableScreenIds,
  isTransientCameraRequestError,
} from '../src/ui/cameras';

it('selects calibration mode from the visible color cameras', () => {
  const color: CameraEntry = {
    id: 'color',
    name: 'Color camera',
    kind: 'color' as const,
    stream: { state: 'running' },
  };
  const second: CameraEntry = {
    id: 'second',
    name: 'Second camera',
    kind: 'color' as const,
    stream: { state: 'running' },
  };
  const depth: CameraEntry = {
    id: 'depth',
    name: 'Depth camera',
    kind: 'depth' as const,
    stream: { state: 'running' },
  };
  const hiddenBuiltIn: CameraEntry = {
    id: 'builtin',
    name: 'Built-in camera',
    kind: 'color' as const,
  };

  expect(calibrationCameraMode([color, depth, hiddenBuiltIn])).toBe('single');
  expect(calibrationCameraMode([color, second, depth])).toBe('dual');
});

it('assigns the opposite viewpoint to the other camera', () => {
  const cameras = [
    { id: 'side', kind: 'color' as const, label: 'top' as const },
    { id: 'overhead', kind: 'color' as const, label: 'front' as const },
  ];

  expect(cameraViewpointAssignments(cameras, 'side', 'front')).toEqual([
    { id: 'side', label: 'front' },
    { id: 'overhead', label: 'top' },
  ]);
  expect(cameraViewpointAssignments(cameras, 'overhead', 'top')).toEqual([
    { id: 'overhead', label: 'top' },
    { id: 'side', label: 'front' },
  ]);
});

it('uses the first color camera when neither position has been assigned', () => {
  expect(
    cameraViewpointAssignments(
      [
        { id: 'first', kind: 'color' as const },
        { id: 'second', kind: 'color' as const },
      ],
      'first',
      'top',
    ),
  ).toEqual([
    { id: 'first', label: 'top' },
    { id: 'second', label: 'front' },
  ]);
});

it('does not assign a viewpoint without a second color camera', () => {
  expect(
    cameraViewpointAssignments(
      [
        { id: 'color', kind: 'color' as const },
        { id: 'depth', kind: 'depth' as const },
      ],
      'color',
      'front',
    ),
  ).toEqual([]);
  expect(cameraViewpointOf('left')).toBeUndefined();
});

it('uses only running color cameras for mutual viewpoint assignment', () => {
  expect(
    cameraViewpointCandidates([
      { id: 'side', kind: 'color' as const, stream: { state: 'running' } },
      {
        id: 'overhead',
        kind: 'color' as const,
        stream: { state: 'starting' },
      },
      { id: 'stopped', kind: 'color' as const, stream: { state: 'stopped' } },
      { id: 'depth', kind: 'depth' as const, stream: { state: 'running' } },
    ]).map((camera) => camera.id),
  ).toEqual(['side', 'overhead']);
});

it('treats a lone visible color camera as overhead regardless of its label', () => {
  const single: CameraEntry = {
    id: 'only',
    name: 'Only camera',
    kind: 'color' as const,
    stream: { state: 'stopped', width: 0, height: 0, hasFrame: false },
  };
  expect(cameraViewpointOrDefault(single, [single])).toBe('top');
  expect(
    cameraViewpointOrDefault({ ...single, label: 'front' as const }, [single]),
  ).toBe('top');
  expect(
    cameraViewpointOrDefault(single, [
      single,
      {
        id: 'second',
        name: 'Second camera',
        kind: 'color' as const,
        stream: { state: 'running' },
      },
    ]),
  ).toBeUndefined();
  expect(
    cameraViewpointOrDefault({ ...single, label: 'front' as const }, [
      single,
      {
        id: 'second',
        name: 'Second camera',
        kind: 'color' as const,
        stream: { state: 'running' },
      },
    ]),
  ).toBe('front');
});

it('opens screen calibration on the overhead camera from any preview', () => {
  const cameras = [
    {
      id: 'eye-level',
      kind: 'color' as const,
      label: 'front' as const,
      stream: { state: 'running' },
    },
    {
      id: 'overhead',
      kind: 'color' as const,
      label: 'top' as const,
      stream: { state: 'stopped' },
    },
  ];

  expect(cameraForScreenCalibration(cameras, 'eye-level')?.id).toBe('overhead');
  expect(cameraForScreenCalibration([cameras[0]], 'eye-level')?.id).toBe(
    'eye-level',
  );
});

it('collects controllable screens from every running camera', () => {
  const screen = (id: string, ready = true) => ({
    id,
    name: id,
    correction: {} as CameraCorrection,
    control: {
      id,
      calibrationAccepted: true,
      pixelWidth: 100,
      pixelHeight: 200,
      ready,
    },
  });
  const camera = (
    id: string,
    kind: 'color' | 'depth',
    state: string,
    screens: CameraScreen[],
  ) => ({ id, name: id, kind, stream: { state }, screens });

  expect([
    ...controllableScreenIds([
      camera('overhead', 'color', 'running', [
        screen('ready'),
        screen('not-ready', false),
        { id: 'unmapped', name: 'unmapped' },
      ]),
      camera('side', 'color', 'running', [screen('side-screen')]),
      camera('depth', 'depth', 'running', [screen('depth-screen')]),
      camera('stopped', 'color', 'stopped', [screen('stopped-screen')]),
    ]),
  ]).toEqual(['ready', 'side-screen']);
});

it('treats aborted focus transport as transient but keeps real camera errors', () => {
  expect(
    isTransientCameraRequestError(
      new DOMException('signal timed out', 'TimeoutError'),
    ),
  ).toBe(true);
  expect(isTransientCameraRequestError(new Error('signal timed out'))).toBe(
    true,
  );
  expect(isTransientCameraRequestError(new Error('camera exploded'))).toBe(
    false,
  );
});
