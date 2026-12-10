import { expect, it } from '@rstest/core';
import {
  calibrationNavigationSteps,
  hasCompleteSingleCameraTeaching,
  showsTeachingPositions,
  stepAfterCameraMapping,
} from '../../src/ui/calibration/calibration-flow';

it('adds the installation teaching step only for a single camera', () => {
  expect(
    calibrationNavigationSteps('single').map(({ title, step }) => [
      title,
      step,
    ]),
  ).toEqual([
    ['Touch Tool', 0],
    ['Camera Mapping', 1],
    ['Teach Installation', 2],
    ['Screen Calibration', 3],
  ]);
  expect(
    calibrationNavigationSteps('dual').map(({ title, step }) => [title, step]),
  ).toEqual([
    ['Touch Tool', 0],
    ['Camera Mapping', 1],
    ['Screen Calibration', 3],
  ]);
});

it('enters teaching after single-camera mapping until its boundary is saved', () => {
  expect(stepAfterCameraMapping('single', false)).toBe(2);
  expect(stepAfterCameraMapping('single', true)).toBe(3);
  expect(stepAfterCameraMapping('dual', false)).toBe(3);
});

it('keeps teaching positions out of the camera mapping preview', () => {
  expect(showsTeachingPositions(1)).toBe(false);
  expect(showsTeachingPositions(2)).toBe(true);
  expect(showsTeachingPositions(3)).toBe(true);
});

it('does not treat a reference-only legacy teaching as complete', () => {
  expect(hasCompleteSingleCameraTeaching(true, false, false)).toBe(false);
  expect(hasCompleteSingleCameraTeaching(true, true, false)).toBe(true);
  expect(hasCompleteSingleCameraTeaching(true, false, true)).toBe(true);
  expect(hasCompleteSingleCameraTeaching(false, true, true)).toBe(false);
});
