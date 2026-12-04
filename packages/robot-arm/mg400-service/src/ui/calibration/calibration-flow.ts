import type { CalibrationCameraMode } from '../cameras';

export interface CalibrationFlowStep {
  title: string;
  step: 0 | 1 | 2 | 3;
}

export function calibrationNavigationSteps(
  mode: CalibrationCameraMode,
): CalibrationFlowStep[] {
  return [
    { title: 'Touch Tool', step: 0 },
    { title: 'Camera Mapping', step: 1 },
    ...(mode === 'single'
      ? [{ title: 'Teach Installation', step: 2 as const }]
      : []),
    { title: 'Screen Calibration', step: 3 },
  ];
}

export function stepAfterCameraMapping(
  mode: CalibrationCameraMode,
  teachingReady: boolean,
) {
  return mode === 'single' && !teachingReady ? 2 : 3;
}

export function showsTeachingPositions(step: number) {
  return step >= 2;
}

export function hasCompleteSingleCameraTeaching(
  installationTaught: boolean | undefined,
  cameraBoundaryLine: boolean | undefined,
) {
  return Boolean(installationTaught && cameraBoundaryLine);
}
