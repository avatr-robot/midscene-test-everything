import { expect, it } from '@rstest/core';
import sharp from 'sharp';
import { refineStylusAxis } from '../src/camera/stylus-axis.js';

it('uses both shaft edges to correct a model hint from the same image', async () => {
  const width = 480;
  const height = 360;
  const shaftCenter = 240;
  const pixels = Buffer.alloc(width * height, 225);
  for (let y = 30; y < 310; y++) {
    pixels.fill(35, y * width + shaftCenter - 10, y * width + shaftCenter + 10);
  }
  const jpeg = await sharp(pixels, { raw: { width, height, channels: 1 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const axis = await refineStylusAxis(jpeg, {
    tip: { x: 514, y: 856 },
    shaft: { x: 520, y: 150 },
  });

  expect(axis).toBeDefined();
  expect(Math.abs((axis?.tip.x ?? 0) - 500)).toBeLessThan(4);
  expect(Math.abs((axis?.shaft.x ?? 0) - 500)).toBeLessThan(4);
});
