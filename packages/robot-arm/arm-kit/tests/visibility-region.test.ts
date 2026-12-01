import { expect, it } from '@rstest/core';
import sharp from 'sharp';
import { findVisibilityRegion } from '../src/camera/visibility-region.js';

const WIDTH = 480;
const HEIGHT = 270;
const DARK: [number, number, number] = [70, 70, 70];
const BLUE: [number, number, number] = [0, 0, 200];
const RED: [number, number, number] = [200, 0, 0];
const TILT = -0.2;
const CENTRE = { x: 240, y: 135 };
const HALF_WIDTH = 85;
const HALF_HEIGHT = 17;

function rotated(points: readonly [number, number][]) {
  const cos = Math.cos(TILT);
  const sin = Math.sin(TILT);
  return points
    .map(
      ([x, y]) =>
        `${CENTRE.x + x * cos - y * sin},${CENTRE.y + x * sin + y * cos}`,
    )
    .join(' ');
}

const left: [number, number][] = [
  [-HALF_WIDTH, -HALF_HEIGHT],
  [0, -HALF_HEIGHT],
  [0, HALF_HEIGHT],
  [-HALF_WIDTH, HALF_HEIGHT],
];
const right: [number, number][] = [
  [0, -HALF_HEIGHT],
  [HALF_WIDTH, -HALF_HEIGHT],
  [HALF_WIDTH, HALF_HEIGHT],
  [0, HALF_HEIGHT],
];
const corners = [
  [-HALF_WIDTH, -HALF_HEIGHT],
  [HALF_WIDTH, -HALF_HEIGHT],
  [HALF_WIDTH, HALF_HEIGHT],
  [-HALF_WIDTH, HALF_HEIGHT],
].map(([x, y]) => ({
  x: CENTRE.x + x * Math.cos(TILT) - y * Math.sin(TILT),
  y: CENTRE.y + x * Math.sin(TILT) + y * Math.cos(TILT),
}));

/**
 * A slanted display whose two halves swap colour between frames, the way the
 * visibility probe flips tiles. A uniform fade must stay undetected, so the
 * region needs both change directions.
 */
async function frame(phase: 0 | 1) {
  const colour = (side: 0 | 1) => {
    const swapped = side === phase;
    return `rgb(${(swapped ? BLUE : RED).join(',')})`;
  };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <rect width="${WIDTH}" height="${HEIGHT}" fill="rgb(${DARK.join(',')})"/>
    <polygon points="${rotated(left)}" fill="${colour(0)}"/>
    <polygon points="${rotated(right)}" fill="${colour(1)}"/>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 100 }).toBuffer();
}

it('outlines a slanted visible region instead of its bounding box', async () => {
  const detected = await findVisibilityRegion([
    await frame(0),
    await frame(1),
    await frame(0),
  ]);
  expect(detected.status).toBe('associated');
  if (detected.status !== 'associated') return;
  const { region } = detected;
  expect(region.sourceWidth).toBe(WIDTH);
  expect(region.sourceHeight).toBe(HEIGHT);
  expect(region.quad).toHaveLength(4);
  // The outline follows the display within the detector's 5 px cell grid; the
  // box alone would leave every corner of the tilt unaccounted for.
  for (const corner of corners) {
    const nearest = region.quad!.reduce(
      (best, point) =>
        Math.hypot(point.x - corner.x, point.y - corner.y) <
        Math.hypot(best.x - corner.x, best.y - corner.y)
          ? point
          : best,
      region.quad![0],
    );
    expect(Math.hypot(nearest.x - corner.x, nearest.y - corner.y)).toBeLessThan(
      10,
    );
  }
  const [first, second, third, fourth] = region.quad!;
  // The tilt is what the box cannot express: the top edge is not level.
  expect(Math.abs(first.y - second.y)).toBeGreaterThan(10);
  const area =
    first.x * second.y -
    second.x * first.y +
    (second.x * third.y - third.x * second.y) +
    (third.x * fourth.y - fourth.x * third.y) +
    (fourth.x * first.y - first.x * fourth.y);
  // Clockwise from the top-left-most corner, as every overlay assumes.
  expect(area).toBeGreaterThan(0);
  expect(first.y).toBeLessThanOrEqual(fourth.y);
  for (const point of region.quad!) {
    expect(point.x).toBeGreaterThanOrEqual(0);
    expect(point.x).toBeLessThanOrEqual(WIDTH - 1);
    expect(point.y).toBeGreaterThanOrEqual(0);
    expect(point.y).toBeLessThanOrEqual(HEIGHT - 1);
  }
});
