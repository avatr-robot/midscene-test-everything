/** The installed webcam whose body mesh the twin carries. */
export const C922_NAME = /c922/i;

export interface TwinCameraSourceIdentity {
  name: string;
  label?: string | null;
}

/**
 * Pick the camera whose calibrated screens the twin should draw.
 *
 * Screen calibration belongs to the overhead camera, so a camera that owns
 * calibrated screens is the overhead one. An explicit Overhead label keeps a
 * two-camera rig deterministic, but a single-camera installation can still
 * carry an Eye level label from an earlier two-camera setup; its screens are
 * still calibrated from that camera, so it must keep the overhead prop.
 */
export function selectOverheadCameraSource<T>(
  sources: readonly T[],
  identity: (source: T) => TwinCameraSourceIdentity,
): T | undefined {
  return (
    sources.find((source) => {
      const { name, label } = identity(source);
      return label === 'top' && C922_NAME.test(name);
    }) ?? sources.find((source) => C922_NAME.test(identity(source).name))
  );
}
