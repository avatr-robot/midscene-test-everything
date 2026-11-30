import { expect, it } from '@rstest/core';
import {
  type CameraEntry,
  cameraForScreenCalibration,
  cameraViewpointAssignments,
  cameraViewpointCandidates,
  cameraViewpointOf,
  cameraViewpointOrDefault,
} from '../src/ui/cameras';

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

it('defaults a lone visible color camera to the overhead position', () => {
  const single: CameraEntry = {
    id: 'only',
    name: 'Only camera',
    kind: 'color' as const,
    stream: { state: 'stopped', width: 0, height: 0, hasFrame: false },
  };
  expect(cameraViewpointOrDefault(single, [single])).toBe('top');
  expect(
    cameraViewpointOrDefault({ ...single, label: 'front' as const }, [single]),
  ).toBe('front');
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
