import sharp from 'sharp';
import { jpegSize } from './jpeg-size.js';
import type { StylusAxis } from './stylus-axis.js';

interface StylusSceneFrame {
  jpeg: Buffer;
  axis: StylusAxis;
}

const SCENE_WIDTH = 320;
const TILE_SIZE = 8;

async function decodeScene(jpeg: Buffer) {
  return sharp(jpeg, { limitInputPixels: 16_777_216 })
    .resize({ width: SCENE_WIDTH, withoutEnlargement: true })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}

function shaftMask(axis: StylusAxis, width: number, height: number) {
  const x = (axis.tip.x * width) / 1000;
  const y = (axis.tip.y * height) / 1000;
  const dx = (axis.shaft.x * width) / 1000 - x;
  const dy = (axis.shaft.y * height) / 1000 - y;
  const length = Math.hypot(dx, dy);
  const radius = Math.min(width, height) * 0.024;
  return (col: number, row: number, rgb: Buffer, pixel: number) => {
    if (length < 5) return false;
    const along = ((col - x) * dx + (row - y) * dy) / length;
    if (along < 0 || along > length) return false;
    const across = Math.abs((col - x) * dy - (row - y) * dx) / length;
    if (across > Math.min(radius, along + 1)) return false;
    const max = Math.max(rgb[pixel], rgb[pixel + 1], rgb[pixel + 2]);
    const min = Math.min(rgb[pixel], rgb[pixel + 1], rgb[pixel + 2]);
    return max <= 82 && max - min <= 29;
  };
}

/** Check the entire frame. Only dark pixels on a measured shaft can explain motion. */
export async function agreesWithStylusScene(
  confirmed: StylusSceneFrame,
  current: StylusSceneFrame,
) {
  return agreesWithScene(confirmed, current);
}

export function agreesWithStationaryScene(confirmed: Buffer, current: Buffer) {
  return agreesWithScene({ jpeg: confirmed }, { jpeg: current });
}

async function agreesWithScene(
  confirmed: { jpeg: Buffer; axis?: StylusAxis },
  current: { jpeg: Buffer; axis?: StylusAxis },
) {
  try {
    const a = jpegSize(confirmed.jpeg);
    const b = jpegSize(current.jpeg);
    if (a.width !== b.width || a.height !== b.height) return false;
    const [before, after] = await Promise.all([
      decodeScene(confirmed.jpeg),
      decodeScene(current.jpeg),
    ]);
    const { width, height, channels } = before.info;
    if (
      channels !== 3 ||
      after.info.channels !== 3 ||
      width !== after.info.width ||
      height !== after.info.height
    )
      return false;

    const oldShaft = confirmed.axis && shaftMask(confirmed.axis, width, height);
    const newShaft = current.axis && shaftMask(current.axis, width, height);
    const columns = Math.ceil(width / TILE_SIZE);
    const tiles = new Uint8Array(columns * Math.ceil(height / TILE_SIZE));
    let changed = 0;
    let strong = 0;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const pixel = (row * width + col) * 3;
        const difference = Math.max(
          Math.abs(before.data[pixel] - after.data[pixel]),
          Math.abs(before.data[pixel + 1] - after.data[pixel + 1]),
          Math.abs(before.data[pixel + 2] - after.data[pixel + 2]),
        );
        if (difference < 20) continue;
        if (
          oldShaft?.(col, row, before.data, pixel) ||
          newShaft?.(col, row, after.data, pixel)
        )
          continue;

        const tile =
          Math.floor(row / TILE_SIZE) * columns + Math.floor(col / TILE_SIZE);
        if (++tiles[tile] >= 3 || ++changed > 12) return false;
        if (difference >= 36 && ++strong >= 2) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
