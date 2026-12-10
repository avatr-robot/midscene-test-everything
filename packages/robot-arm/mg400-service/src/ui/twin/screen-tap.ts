import type { ScreenPoint } from '@midscene/robotics-shared/contracts';
import type { TwinScreenSnapshot } from '../../server/twin-types.js';

type ScreenTapGeometry = Pick<
  TwinScreenSnapshot,
  'physicalWidthMm' | 'physicalHeightMm' | 'pixelWidth' | 'pixelHeight'
>;

export interface ScreenTapLocalPoint {
  /** Millimetres along the page's right axis from the screen origin. */
  xMm: number;
  /** Millimetres along the page's down axis from the screen origin. */
  yMm: number;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Convert a point on the 3D screen slab into the page pixel coordinates the
 * screen action contract uses.
 *
 * The slab is centred on the calibrated screen: local +X is page-right and
 * local +Y is page-up, while screen actions measure from the page's top-left.
 * The page height therefore runs opposite to the slab's local Y.
 */
export function screenTapPoint(
  screen: ScreenTapGeometry,
  { xMm, yMm }: ScreenTapLocalPoint,
): ScreenPoint | undefined {
  const width = screen.physicalWidthMm;
  const height = screen.physicalHeightMm;
  const pixelWidth = screen.pixelWidth;
  const pixelHeight = screen.pixelHeight;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(pixelWidth) ||
    !Number.isFinite(pixelHeight) ||
    width <= 0 ||
    height <= 0 ||
    pixelWidth < 2 ||
    pixelHeight < 2 ||
    !Number.isFinite(xMm) ||
    !Number.isFinite(yMm)
  )
    return undefined;
  const right = xMm + width / 2;
  const down = height / 2 - yMm;
  if (right < 0 || right > width || down < 0 || down > height) return undefined;
  return {
    x: clamp(Math.round((right / width) * (pixelWidth - 1)), 0, pixelWidth - 1),
    y: clamp(
      Math.round((down / height) * (pixelHeight - 1)),
      0,
      pixelHeight - 1,
    ),
  };
}
