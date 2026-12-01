import { expect, it } from '@rstest/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ScreenOutlines,
  screenOutlineCenterLabelPlacement,
  screenOutlineLabelPlacement,
} from '../../src/ui/calibration/components/robot-arm/ScreenOutlines';

const correction = {
  points: {
    topLeft: { x: 40, y: 30 },
    topRight: { x: 440, y: 30 },
    bottomRight: { x: 440, y: 330 },
    bottomLeft: { x: 40, y: 330 },
  },
  sourceWidth: 640,
  sourceHeight: 480,
  rotation: 0 as const,
};

it('draws one outline and one label per saved screen', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      outlines: [
        { id: 'left', name: 'Left screen', correction, active: true },
        {
          id: 'right',
          name: 'Right screen',
          correction: { ...correction, rotation: 90 },
        },
      ],
    }),
  );
  expect((html.match(/<polygon/g) ?? []).length).toBe(2);
  expect(html).toContain('Left screen');
  expect(html).toContain('Right screen');
  expect(html).toContain('data-active="true"');
  expect(html).toContain('data-active="false"');
  // The overlay shares the preview's letterboxing instead of stretching.
  expect(html).toContain('preserveAspectRatio="xMidYMid meet"');
  expect(html).toContain('viewBox="0 0 640 480"');
});

it('centers eye-level labels without drawing the screen mask', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      labelMode: 'center',
      outlines: [
        { id: 'left', name: 'Left screen', correction, active: true },
        {
          id: 'right',
          name: 'Right screen',
          correction: { ...correction, rotation: 90 },
        },
      ],
    }),
  );
  expect(html).toContain('data-label-mode="center"');
  expect(html).not.toContain('<polygon');
  expect(html).toContain('data-active="true"');
  expect(html).toContain('data-active="false"');
  expect(html).toContain('Left screen');
  expect(html).toContain('Right screen');
});

it('renders nothing for a camera without a saved perspective', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, { outlines: [] }),
  );
  expect(html).toBe('');
});

it('labels the reference and parking positions and reports off-frame parking', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      outlines: [
        {
          id: 'phone',
          name: '',
          correction,
          previewPositions: {
            reference: { x: 240, y: 180 },
            safe: { x: 700, y: 300 },
            // A legacy A/B point no longer draws anything.
            cameraBoundary: { x: 0, y: 120 },
          },
        },
      ],
    }),
  );
  expect(html).toContain('标定参考位');
  expect(html).not.toContain('估算');
  expect(html).toContain('安全避让位 · 画面外');
  expect(html).toContain('translate(240 180)');
  expect(html).not.toContain('translate(700');
  expect(html).not.toContain('相机侧边界');
  expect(html).not.toContain('translate(0 120)');
});

it.each([
  { x: -1, y: 100 },
  { x: 640, y: 100 },
  { x: 100, y: 480 },
  { x: 100, y: -1 },
])('does not mark a legacy taught boundary point', (cameraBoundary) => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      outlines: [
        {
          id: 'phone',
          name: '',
          correction,
          previewPositions: { cameraBoundary },
        },
      ],
    }),
  );
  // The A/B teaching is gone; only the derived lines are drawn.
  expect(html).not.toContain('calibration-position-markers');
  expect(html).not.toContain('画面外');
});

it('keeps the overhead label on the calibrated top edge', () => {
  expect(
    screenOutlineLabelPlacement(correction, { width: 640, height: 480 }),
  ).toEqual({ left: 240, top: 30, angle: 0 });
  // The phone lies sideways in the camera. The calibrated top edge is
  // topLeft→topRight, which appears on the right of the raw preview; the
  // visually highest line (bottomLeft→topLeft) is the screen's left edge.
  const turned = {
    ...correction,
    sourceWidth: 1920,
    sourceHeight: 1080,
    points: {
      topLeft: { x: 1470.2567, y: 344.1293 },
      topRight: { x: 1577.7457, y: 682.5847 },
      bottomRight: { x: 479.8209, y: 705.8523 },
      bottomLeft: { x: 575.3721, y: 376.8125 },
    },
  };
  const placement = screenOutlineLabelPlacement(turned, {
    width: 1920,
    height: 1080,
  });
  expect(placement?.left).toBeCloseTo(1524, 0);
  expect(placement?.top).toBeCloseTo(513.36, 1);
  expect(placement?.angle).toBeCloseTo(72.38, 1);
});

it('centers the eye-level label inside the calibrated screen', () => {
  expect(
    screenOutlineCenterLabelPlacement(correction, {
      width: 640,
      height: 480,
    }),
  ).toEqual({ left: 240, top: 180 });
  expect(
    screenOutlineCenterLabelPlacement(correction, {
      width: 1000,
      height: 480,
    }),
  ).toEqual({ left: 420, top: 180 });
});

/** Both cameras fence off one side of the screen group. */
const twoBoundaries = [
  {
    role: 'overhead' as const,
    cameraId: 'cam',
    start: { x: 100, y: 300 },
    end: { x: 540, y: 300 },
    allowed: { x: 100, y: 320 },
  },
  {
    role: 'side' as const,
    cameraId: 'side',
    start: { x: 100, y: 60 },
    end: { x: 540, y: 60 },
    allowed: { x: 100, y: 40 },
  },
];
const phone = {
  id: 'phone',
  name: '',
  correction,
  previewPositions: {
    cameraBoundary: { x: 240, y: 300 },
    cameraBoundaryEnd: { x: 340, y: 300 },
    boundaries: twoBoundaries,
  },
};

it('draws both camera-side boundaries in the eye-level frame', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      outlines: [phone],
      labelMode: 'center',
      view: 'eye-level',
    }),
  );
  expect(html).toContain('data-view="eye-level"');
  expect((html.match(/<line/g) ?? []).length).toBe(2);
  expect(html).toContain('相机侧边界 · 俯视相机');
  expect(html).toContain('相机侧边界 · 平视相机');
  // The eye-level frame stays a label frame: no screen mask and no markers at
  // heights this camera sees sideways.
  expect(html).not.toContain('class="camera-mapping-outlines"');
  expect(html).not.toContain('data-position');
  expect(html).not.toContain('标定参考位');
});

it('draws the second boundary in the overhead frame', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, { outlines: [phone] }),
  );
  expect(html).toContain('data-view="overhead"');
  expect((html.match(/<line/g) ?? []).length).toBe(2);
  // A/B teaching markers are gone; each line is named by its camera.
  expect(html).not.toContain('相机侧边界 A 点');
  expect(html).not.toContain('相机侧边界 B 点');
  expect(html).toContain('相机侧边界 · 平视相机');
  expect(html).not.toContain('相机侧边界 · 俯视相机');
});

it('marks an estimated eye-level line and reports lines outside the frame', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      labelMode: 'center',
      view: 'eye-level',
      outlines: [
        {
          ...phone,
          previewPositions: {
            boundaries: [
              {
                ...twoBoundaries[1],
                start: { x: 100, y: -60 },
                end: { x: 540, y: -60 },
                allowed: { x: 100, y: -80 },
                estimated: true,
              },
            ],
          },
        },
      ],
    }),
  );
  expect((html.match(/<line/g) ?? []).length).toBe(0);
  expect(html).toContain('相机侧边界 · 平视相机 · 画面外');
  expect(html).not.toContain('· 估算');
});

it('draws an estimated boundary only on the visible side of the probe plane', () => {
  const html = renderToStaticMarkup(
    createElement(ScreenOutlines, {
      labelMode: 'center',
      view: 'eye-level',
      outlines: [
        {
          ...phone,
          previewPositions: {
            boundaries: [{ ...twoBoundaries[1], estimated: true }],
            visiblePlane: {
              start: { x: 320, y: 0 },
              end: { x: 320, y: 480 },
              allowed: { x: 400, y: 240 },
            },
          },
        },
      ],
    }),
  );
  expect(html).toContain('x1="640" y1="60" x2="320" y2="60"');
  expect(html).toContain('相机侧边界 · 平视相机 · 估算');
});
