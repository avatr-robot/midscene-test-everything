import type { DualCameraScreenAssociations } from '@midscene/robotics-shared/assisted-contracts';
import type { ScreenOutlineEntry } from './calibration';
import type { CameraScreen, CameraViewpoint } from './cameras';

export interface CameraPerspectiveClearTarget {
  cameraId: string;
  screenId: string;
  screenName: string;
  /** Present when only the currently associated screen should be cleared. */
  screenIds?: string[];
}

/**
 * Project saved eye-level associations into the same center labels used by the
 * calibration workspace.
 * @param screens - screen profiles owned by the overhead camera.
 * @param associations - saved overhead-to-eye-level screen regions.
 * @param activeScreenId - currently selected screen, when known.
 * @returns label-only outline entries for the eye-level stream.
 */
export function workspaceEyeLevelOutlines(
  screens: readonly CameraScreen[],
  associations: DualCameraScreenAssociations | undefined,
  activeScreenId: string | undefined,
): ScreenOutlineEntry[] {
  return (associations?.screens ?? []).flatMap((match) => {
    const screen = screens.find(({ id }) => id === match.screenId);
    if (match.status !== 'associated' || !screen) return [];
    const { sourceWidth, sourceHeight, left, top, right, bottom } =
      match.region;
    return [
      {
        id: screen.id,
        name: screen.name,
        active: screen.id === activeScreenId,
        correction: {
          sourceWidth,
          sourceHeight,
          rotation: 0,
          points: {
            topLeft: { x: left, y: top },
            topRight: { x: right, y: top },
            bottomRight: { x: right, y: bottom },
            bottomLeft: { x: left, y: bottom },
          },
        },
      },
    ];
  });
}

/** Editing and raw/corrected switching belong to the overhead calibration camera. */
export function cameraPerspectiveControlsAvailable(
  viewpoint: CameraViewpoint | undefined,
): boolean {
  return viewpoint !== 'front';
}

/** Clearing remains available on eye-level even though it has no edit/mode switch. */
export function cameraClearPerspectiveAvailable(
  viewpoint: CameraViewpoint | undefined,
  hasCorrection: boolean,
): boolean {
  return viewpoint === 'front' || viewpoint === 'top' || hasCorrection;
}

/**
 * Resolve the camera and screen that own the correction behind this preview.
 * The eye-level stream labels overhead screens, so clearing from that view
 * still targets the overhead camera. Both viewpoints clear the whole camera,
 * releasing every screen's perspective and the camera-level correction.
 */
export function workspacePerspectiveClearTarget({
  viewpoint,
  selectedCamera,
  activeScreen,
  calibrationCamera,
  calibrationScreen,
}: {
  viewpoint: CameraViewpoint | undefined;
  selectedCamera: Pick<CameraScreen, 'id' | 'name'>;
  activeScreen: Pick<CameraScreen, 'id' | 'name'>;
  calibrationCamera?: Pick<CameraScreen, 'id' | 'name'>;
  calibrationScreen?: Pick<CameraScreen, 'id' | 'name'>;
}): CameraPerspectiveClearTarget | undefined {
  if (viewpoint === 'front') {
    if (!calibrationCamera || !calibrationScreen) return undefined;
    return {
      cameraId: calibrationCamera.id,
      screenId: calibrationScreen.id,
      screenName: calibrationScreen.name,
    };
  }
  return {
    cameraId: selectedCamera.id,
    screenId: activeScreen.id,
    screenName: activeScreen.name,
  };
}
