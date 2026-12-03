import { expect, it } from '@rstest/core';
import sharp from 'sharp';
import { calibrationPageMarkers } from '../src/assisted-contracts.js';
import { observeStereoScreen } from '../src/calibration-server/camera-stereo-observation.js';
import type { StereoCameraModel } from '../src/calibration/camera-stereo.js';
import { markerSvg } from '../src/camera/calibration-markers.js';
import type { CameraCorrection } from '../src/contracts.js';

it('reconstructs each mapped screen from one pair and rejects mismatched outlines', async () => {
  const frameSize = { width: 1000, height: 1000 };
  const screens = [270, 630].map((left, index) => {
    const layout = {
      revision: 1,
      width: 400,
      height: 780,
      screen: { width: 400, height: 800, devicePixelRatio: 2 },
      topInset: 20,
      markers: calibrationPageMarkers(400, 780).map((marker) => ({
        ...marker,
        code: marker.code + 10 * index,
      })),
    };
    const correction: CameraCorrection = {
      sourceWidth: frameSize.width,
      sourceHeight: frameSize.height,
      rotation: 0,
      points: {
        topLeft: { x: left, y: 185 },
        topRight: { x: left + 300, y: 185 },
        bottomRight: { x: left + 300, y: 785 },
        bottomLeft: { x: left, y: 785 },
      },
    };
    return { layout, correction, left };
  });
  const camera = (x: number) => ({
    projection: [
      [900, 0, -500, 150_000 - 900 * x],
      [0, 900, -500, 150_000],
      [0, 0, -1, 300],
    ] as const,
    position: { x, y: 0, z: 300 },
    rmsError: 0,
    holdoutRmsError: 0,
  });
  const model: StereoCameraModel = {
    overhead: camera(0),
    side: camera(80),
    sampleCount: 15,
    inlierCount: 15,
  };
  const render = (shifts: readonly number[]) => {
    const scene = screens.map(({ layout, left }, index) => {
      const markers = layout.markers.map((marker) =>
        markerSvg(marker.code).replace(
          '<svg ',
          `<svg x="${marker.x - marker.size / 2}" y="${marker.y - marker.size / 2}" width="${marker.size}" height="${marker.size}" `,
        ),
      );
      return `<g transform="translate(${left - shifts[index]},200) scale(.75)"><rect y="-20" width="400" height="800" fill="white"/>${markers.join('')}</g>`;
    });
    return sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><rect width="1000" height="1000" fill="#888"/>${scene.join('')}</svg>`,
      ),
    )
      .jpeg()
      .toBuffer();
  };
  const [overhead, side] = await Promise.all([
    render([0, 0]),
    render([240, 270]),
  ]);
  const pair = {
    model,
    overhead: { id: 1, capturedAt: 1, jpeg: overhead },
    side: { id: 2, capturedAt: 1, jpeg: side },
    overheadSize: frameSize,
    sideSize: frameSize,
  };
  const [left, right] = await Promise.all(
    screens.map(({ layout, correction }) =>
      observeStereoScreen({ ...pair, layout, correction }),
    ),
  );

  expect(left?.center.x).toBeCloseTo(-80 / 3, 0);
  expect(right?.center.x).toBeCloseTo((280 * 80) / 270, 0);
  expect(left?.center.z).toBeCloseTo(0, 0);
  expect(right?.center.z).toBeCloseTo(100 / 3, 0);
  expect(left?.corners[0].y).toBeCloseTo(-105, 0);
  expect(
    await observeStereoScreen({
      ...pair,
      layout: screens[0].layout,
      correction: screens[1].correction,
    }),
  ).toBeUndefined();
});
