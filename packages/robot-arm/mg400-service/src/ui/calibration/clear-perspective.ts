import type { CalibrationCameraMode } from '../cameras';
import type { ScreenCalibClient } from './marker-client';

export function clearCameraPerspective(
  client: Pick<ScreenCalibClient, 'clearCameraPerspectives'>,
  input: {
    cameraId: string;
    cameraMode: CalibrationCameraMode;
    screenIds?: string[];
  },
) {
  return client.clearCameraPerspectives(
    input.cameraId,
    input.screenIds,
    input.cameraMode === 'single',
  );
}
