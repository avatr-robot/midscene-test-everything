import sharp from 'sharp';
import type { SideScreenRegion, WebPoint } from '../assisted-contracts.js';
import { RobotArmError } from '../contracts.js';
import { visibilityPixelResponse } from './screen-visibility.js';

const CELL_SIZE = 5;

type Point = { x: number; y: number };

function convexHull(points: readonly Point[]): Point[] {
  if (points.length < 3) return [...points];
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point, a: Point, b: Point) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const build = (list: Point[]) => {
    const stack: Point[] = [];
    for (const point of list) {
      while (
        stack.length >= 2 &&
        cross(stack[stack.length - 2], stack[stack.length - 1], point) <= 0
      )
        stack.pop();
      stack.push(point);
    }
    stack.pop();
    return stack;
  };
  return [...build(sorted), ...build([...sorted].reverse())];
}

/**
 * Smallest enclosing rectangle of a filled region. A screen seen at an angle
 * projects to a slanted quadrilateral, so an axis-aligned bounding box would
 * rotate any overlay derived from it; the rectangle keeps the screen's own
 * edges. Corners come back clockwise from the top-left-most one.
 */
function minimumAreaRectangle(
  points: readonly Point[],
  padding: number,
): [Point, Point, Point, Point] | undefined {
  const hull = convexHull(points);
  if (hull.length < 3) return undefined;
  let best:
    | {
        area: number;
        u: Point;
        v: Point;
        minU: number;
        maxU: number;
        minV: number;
        maxV: number;
      }
    | undefined;
  for (let index = 0; index < hull.length; index += 1) {
    const a = hull[index];
    const b = hull[(index + 1) % hull.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length < 1e-9) continue;
    const u = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
    const v = { x: -u.y, y: u.x };
    let minU = Number.POSITIVE_INFINITY;
    let maxU = Number.NEGATIVE_INFINITY;
    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    for (const point of hull) {
      const alongU = point.x * u.x + point.y * u.y;
      const alongV = point.x * v.x + point.y * v.y;
      minU = Math.min(minU, alongU);
      maxU = Math.max(maxU, alongU);
      minV = Math.min(minV, alongV);
      maxV = Math.max(maxV, alongV);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      best = { area, u, v, minU, maxU, minV, maxV };
    }
  }
  if (!best || !Number.isFinite(best.area) || best.area <= 0) return undefined;
  const { u, v, minU, maxU, minV, maxV } = best;
  const lowU = minU - padding;
  const highU = maxU + padding;
  const lowV = minV - padding;
  const highV = maxV + padding;
  const at = (alongU: number, alongV: number): Point => ({
    x: alongU * u.x + alongV * v.x,
    y: alongU * u.y + alongV * v.y,
  });
  const corners: Point[] = [
    at(lowU, lowV),
    at(highU, lowV),
    at(highU, highV),
    at(lowU, highV),
  ];
  // Clockwise on screen, starting at the top-left-most corner.
  const top = corners.reduce((a, b) =>
    b.y < a.y || (b.y === a.y && b.x < a.x) ? b : a,
  );
  const start = corners.indexOf(top);
  return [
    corners[start],
    corners[(start + 1) % 4],
    corners[(start + 2) % 4],
    corners[(start + 3) % 4],
  ];
}

export async function markVisibilityRegion(
  jpeg: Buffer,
  region: SideScreenRegion,
) {
  const image = sharp(jpeg);
  const { width, height } = await image.metadata();
  if (
    !width ||
    !height ||
    Math.abs(
      (width * region.sourceHeight) / (height * region.sourceWidth) - 1,
    ) > 0.02
  )
    throw new RobotArmError(
      'VISION_UNAVAILABLE',
      'The eye-level frame no longer matches the screen association.',
      409,
    );
  const sx = width / region.sourceWidth;
  const sy = height / region.sourceHeight;
  const outline = Buffer.from(
    `<svg width="${width}" height="${height}"><rect x="${region.left * sx}" y="${region.top * sy}" width="${(region.right - region.left) * sx}" height="${(region.bottom - region.top) * sy}" fill="none" stroke="#ffbf00" stroke-width="${Math.max(2, Math.round(width / 400))}"/></svg>`,
  );
  return image
    .composite([{ input: outline }])
    .jpeg()
    .toBuffer();
}

/** Keep both the associated screen and the last seen tip at source resolution. */
export async function cropVisibilityRegionAroundPoint(
  jpeg: Buffer,
  region: SideScreenRegion,
  point: WebPoint,
) {
  const image = sharp(jpeg);
  const { width, height } = await image.metadata();
  if (!width || !height) return;

  const sx = width / region.sourceWidth;
  const sy = height / region.sourceHeight;
  const x = (point.x / 1000) * (width - 1);
  const y = (point.y / 1000) * (height - 1);
  // Include the glass edges and enough of the stylus body to identify its tip.
  const padX = Math.max(width * 0.05, (region.right - region.left) * sx * 0.15);
  const padY = Math.max(height * 0.08, (region.bottom - region.top) * sy * 0.2);
  const left = Math.max(0, Math.floor(Math.min(region.left * sx, x) - padX));
  const top = Math.max(0, Math.floor(Math.min(region.top * sy, y) - padY));
  const right = Math.min(
    width,
    Math.ceil(Math.max(region.right * sx, x) + padX),
  );
  const bottom = Math.min(
    height,
    Math.ceil(Math.max(region.bottom * sy, y) + padY),
  );
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  if (
    !Number.isFinite(cropWidth * cropHeight) ||
    cropWidth <= 0 ||
    cropHeight <= 0 ||
    cropWidth * cropHeight >= width * height * 0.85
  )
    return;
  return image
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** Crop a normalized neighborhood without changing its source pixel scale. */
export async function cropFrameAroundPoint(
  jpeg: Buffer,
  { x, y }: WebPoint,
  radius: number,
) {
  const image = sharp(jpeg, { limitInputPixels: 16_777_216 });
  const { width: sourceWidth, height: sourceHeight } = await image.metadata();
  if (!sourceWidth || !sourceHeight) return;
  const left = Math.max(0, Math.floor(((x - radius) * sourceWidth) / 1000));
  const top = Math.max(0, Math.floor(((y - radius) * sourceHeight) / 1000));
  const right = Math.min(
    sourceWidth,
    Math.ceil(((x + radius) * sourceWidth) / 1000),
  );
  const bottom = Math.min(
    sourceHeight,
    Math.ceil(((y + radius) * sourceHeight) / 1000),
  );
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return;
  return {
    jpeg: await image
      .extract({ left, top, width, height })
      .jpeg({ quality: 95 })
      .toBuffer(),
    left,
    top,
    width,
    height,
    sourceWidth,
    sourceHeight,
  };
}

/** Locate a visible part of one changing display in a camera with no saved quad. */
export async function findVisibilityRegion(
  frames: readonly [Buffer, Buffer, Buffer],
) {
  const decoded = await Promise.all(
    frames.map((frame) =>
      sharp(frame)
        .resize(480, 480, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true }),
    ),
  );
  const { width, height } = decoded[0].info;
  if (
    decoded.some(
      ({ info }) =>
        info.width !== width || info.height !== height || info.channels !== 3,
    )
  )
    throw new RobotArmError(
      'VISION_UNAVAILABLE',
      'Camera dimensions changed during screen association.',
      409,
    );

  const columns = Math.ceil(width / CELL_SIZE);
  const rows = Math.ceil(height / CELL_SIZE);
  const positive = new Uint16Array(columns * rows);
  const negative = new Uint16Array(columns * rows);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const response = visibilityPixelResponse(decoded, (y * width + x) * 3);
      const cell =
        Math.floor(y / CELL_SIZE) * columns + Math.floor(x / CELL_SIZE);
      if (response === 1) positive[cell]++;
      if (response === -1) negative[cell]++;
    }
  }

  // Group adjacent responding cells. Both directions of the colour change
  // must be present in the same region to reject uniform exposure shifts.
  const visited = new Uint8Array(columns * rows);
  const candidates = [];
  const responds = (cell: number) => positive[cell] + negative[cell] >= 5;
  for (let start = 0; start < visited.length; start++) {
    if (visited[start] || !responds(start)) continue;
    const cells = [start];
    visited[start] = 1;
    let minX = columns;
    let minY = rows;
    let maxX = 0;
    let maxY = 0;
    let rising = 0;
    let falling = 0;
    for (const cell of cells) {
      const x = cell % columns;
      const y = Math.floor(cell / columns);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      rising += positive[cell];
      falling += negative[cell];
      for (
        let row = Math.max(0, y - 1);
        row <= Math.min(rows - 1, y + 1);
        row++
      ) {
        for (
          let col = Math.max(0, x - 1);
          col <= Math.min(columns - 1, x + 1);
          col++
        ) {
          const next = row * columns + col;
          if (visited[next] || !responds(next)) continue;
          visited[next] = 1;
          cells.push(next);
        }
      }
    }
    const score = rising + falling;
    const boxCells = (maxX - minX + 1) * (maxY - minY + 1);
    if (
      score < 90 ||
      Math.min(rising, falling) < score * 0.15 ||
      cells.length < boxCells * 0.25 ||
      boxCells > visited.length * 0.55
    )
      continue;
    // Cell centres feed the slanted outline; the box alone cannot say how the
    // screen is turned in this frame.
    const centres = cells.map((cell) => ({
      x: ((cell % columns) + 0.5) * CELL_SIZE,
      y: (Math.floor(cell / columns) + 0.5) * CELL_SIZE,
    }));
    const rect = minimumAreaRectangle(centres, CELL_SIZE / 2);
    const inside = (point: Point): Point => ({
      x: Math.min(width - 1, Math.max(0, point.x)),
      y: Math.min(height - 1, Math.max(0, point.y)),
    });
    const quad: SideScreenRegion['quad'] = rect && [
      inside(rect[0]),
      inside(rect[1]),
      inside(rect[2]),
      inside(rect[3]),
    ];
    candidates.push({
      score,
      region: {
        sourceWidth: width,
        sourceHeight: height,
        left: minX * CELL_SIZE,
        top: minY * CELL_SIZE,
        right: Math.min(width - 1, (maxX + 1) * CELL_SIZE),
        bottom: Math.min(height - 1, (maxY + 1) * CELL_SIZE),
        ...(quad && { quad }),
      },
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const [best, alternate] = candidates;
  if (!best) return { status: 'side-not-visible' } as const;
  if (alternate && alternate.score >= best.score * 0.35)
    return { status: 'ambiguous' } as const;
  return { status: 'associated', region: best.region } as const;
}
