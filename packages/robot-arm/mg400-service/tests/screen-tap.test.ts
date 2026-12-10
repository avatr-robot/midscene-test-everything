import { expect, it } from '@rstest/core';
import { screenTapPoint } from '../src/ui/twin/screen-tap';

const screen = {
  physicalWidthMm: 69.5,
  physicalHeightMm: 155.4,
  pixelWidth: 384,
  pixelHeight: 832,
};

it('maps the corners of the 3D screen slab to page pixels', () => {
  const halfWidth = screen.physicalWidthMm / 2;
  const halfHeight = screen.physicalHeightMm / 2;

  expect(screenTapPoint(screen, { xMm: -halfWidth, yMm: halfHeight })).toEqual({
    x: 0,
    y: 0,
  });
  expect(screenTapPoint(screen, { xMm: halfWidth, yMm: -halfHeight })).toEqual({
    x: screen.pixelWidth - 1,
    y: screen.pixelHeight - 1,
  });
});

it('maps the centre of the slab to the centre of the page', () => {
  expect(screenTapPoint(screen, { xMm: 0, yMm: 0 })).toEqual({
    x: Math.round((screen.pixelWidth - 1) / 2),
    y: Math.round((screen.pixelHeight - 1) / 2),
  });
});

it('rejects points outside the glass and unusable dimensions', () => {
  expect(screenTapPoint(screen, { xMm: 40, yMm: 0 })).toBeUndefined();
  expect(screenTapPoint(screen, { xMm: 0, yMm: 80 })).toBeUndefined();
  expect(
    screenTapPoint({ ...screen, physicalWidthMm: 0 }, { xMm: 0, yMm: 0 }),
  ).toBeUndefined();
  expect(
    screenTapPoint({ ...screen, pixelHeight: 1 }, { xMm: 0, yMm: 0 }),
  ).toBeUndefined();
});
