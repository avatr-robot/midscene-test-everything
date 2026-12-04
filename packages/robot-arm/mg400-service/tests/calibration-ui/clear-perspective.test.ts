import { expect, it } from '@rstest/core';
import { clearCameraPerspective } from '../../src/ui/calibration/clear-perspective';

it.each([
  ['single', true],
  ['dual', false],
] as const)(
  'uses %s-camera teaching reset semantics when clearing perspective',
  async (cameraMode, resetInstallationTeaching) => {
    const calls: unknown[][] = [];
    await clearCameraPerspective(
      {
        clearCameraPerspectives: async (...args) => {
          calls.push(args);
        },
      },
      { cameraId: 'cam', cameraMode },
    );
    expect(calls).toEqual([['cam', undefined, resetInstallationTeaching]]);
  },
);
