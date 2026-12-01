import type { DualCameraScreenAssociations } from '@midscene/robotics-shared/assisted-contracts';
import { expect, it } from '@rstest/core';
import {
  cameraClearPerspectiveAvailable,
  cameraPerspectiveControlsAvailable,
  workspaceEyeLevelOutlines,
  workspacePerspectiveClearTarget,
} from '../../src/ui/workspace-eye-level-outlines';

it('projects associated screens into center labels and keeps the active choice', () => {
  const screens = [
    { id: 'left', name: 'PJA110 · 087D4D' },
    { id: 'right', name: 'PJA110 · 087D4E' },
  ];
  const associations: DualCameraScreenAssociations = {
    sideCamera: { id: 'eye', name: 'Eye-level camera' },
    screens: [
      {
        screenId: 'left',
        status: 'associated',
        region: {
          sourceWidth: 1920,
          sourceHeight: 1080,
          left: 100,
          top: 200,
          right: 500,
          bottom: 700,
        },
      },
      {
        screenId: 'right',
        status: 'ambiguous',
      },
    ],
  };

  expect(workspaceEyeLevelOutlines(screens, associations, 'left')).toEqual([
    {
      id: 'left',
      name: 'PJA110 · 087D4D',
      active: true,
      correction: {
        sourceWidth: 1920,
        sourceHeight: 1080,
        rotation: 0,
        points: {
          topLeft: { x: 100, y: 200 },
          topRight: { x: 500, y: 200 },
          bottomRight: { x: 500, y: 700 },
          bottomLeft: { x: 100, y: 700 },
        },
      },
    },
  ]);
});

it('returns no label until the eye-level screen is associated', () => {
  expect(
    workspaceEyeLevelOutlines(
      [{ id: 'left', name: 'Left screen' }],
      {
        screens: [{ screenId: 'left', status: 'pending' }],
      },
      'left',
    ),
  ).toEqual([]);
});

it('hides perspective editing for the eye-level camera only', () => {
  expect(cameraPerspectiveControlsAvailable('front')).toBe(false);
  expect(cameraPerspectiveControlsAvailable('top')).toBe(true);
  expect(cameraPerspectiveControlsAvailable(undefined)).toBe(true);
});

it('shows clear perspective for assigned eye-level and overhead roles', () => {
  expect(cameraClearPerspectiveAvailable('front', false)).toBe(true);
  expect(cameraClearPerspectiveAvailable('top', true)).toBe(true);
  expect(cameraClearPerspectiveAvailable('top', false)).toBe(true);
  expect(cameraClearPerspectiveAvailable(undefined, false)).toBe(false);
  expect(cameraClearPerspectiveAvailable(undefined, true)).toBe(true);
});

it('clears the overhead camera screen when viewed from eye level', () => {
  expect(
    workspacePerspectiveClearTarget({
      viewpoint: 'front',
      selectedCamera: { id: 'eye', name: 'Eye-level camera' },
      activeScreen: { id: 'eye', name: 'Eye-level camera' },
      calibrationCamera: { id: 'overhead', name: 'Overhead camera' },
      calibrationScreen: {
        id: 'screen',
        name: 'PJA110 · 087D4D',
      },
    }),
  ).toEqual({
    cameraId: 'overhead',
    screenId: 'screen',
    screenName: 'PJA110 · 087D4D',
    screenIds: ['screen'],
  });
});

it('keeps overhead camera-wide clearing unchanged', () => {
  expect(
    workspacePerspectiveClearTarget({
      viewpoint: 'top',
      selectedCamera: { id: 'overhead', name: 'Overhead camera' },
      activeScreen: { id: 'screen', name: 'PJA110 · 087D4D' },
      calibrationCamera: { id: 'overhead', name: 'Overhead camera' },
      calibrationScreen: {
        id: 'screen',
        name: 'PJA110 · 087D4D',
      },
    }),
  ).toEqual({
    cameraId: 'overhead',
    screenId: 'screen',
    screenName: 'PJA110 · 087D4D',
  });
});

it('does not offer an eye-level clear without a resolved overhead screen', () => {
  expect(
    workspacePerspectiveClearTarget({
      viewpoint: 'front',
      selectedCamera: { id: 'eye', name: 'Eye-level camera' },
      activeScreen: { id: 'eye', name: 'Eye-level camera' },
      calibrationCamera: { id: 'overhead', name: 'Overhead camera' },
    }),
  ).toBeUndefined();
});
