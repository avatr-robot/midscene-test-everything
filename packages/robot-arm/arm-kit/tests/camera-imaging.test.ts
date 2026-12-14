import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  CameraControlMode,
  CameraControlProperty,
  CameraControlValue,
  CameraHardwareControl,
} from '@midscene/robotics-vision/camera/types';
import { describe, expect, it, rstest } from '@rstest/core';
import sharp from 'sharp';
import { calibrationPageMarkers } from '../src/assisted-contracts.js';
import {
  markerSvg,
  screenMarkerLayout,
} from '../src/camera/calibration-markers.js';
import {
  classifyExposureExtreme,
  exposureTargetDirection,
  measureCalibrationExposure,
  measureExposure,
  measureFocus,
  measureTone,
  measureWhiteBalance,
} from '../src/camera/imaging-metrics.js';
import {
  CameraImagingController,
  cameraImagingFile,
} from '../src/camera/imaging.js';
import { MarkerCalibrationDetector } from '../src/camera/screen-marker-detector.js';
import type { CameraCorrection } from '../src/contracts.js';

class FakeCameraControl implements CameraHardwareControl {
  readonly deviceId = 'camera';
  readonly setCalls: Array<{
    property: CameraControlProperty;
    value: number;
    mode: CameraControlMode;
  }> = [];
  values: Record<CameraControlProperty, CameraControlValue> = {
    exposure: {
      property: 'exposure',
      value: -5,
      mode: 'auto',
      min: -11,
      max: -2,
      step: 1,
      default: -5,
      supportsAuto: true,
      supportsManual: true,
    },
    focus: {
      property: 'focus',
      value: 100,
      mode: 'auto',
      min: 0,
      max: 250,
      step: 5,
      default: 100,
      supportsAuto: true,
      supportsManual: true,
    },
    gain: {
      property: 'gain',
      value: 0,
      mode: 'manual',
      min: 0,
      max: 255,
      step: 1,
      default: 0,
      supportsAuto: false,
      supportsManual: true,
    },
    brightness: {
      property: 'brightness',
      value: 128,
      mode: 'manual',
      min: 0,
      max: 255,
      step: 1,
      default: 128,
      supportsAuto: false,
      supportsManual: true,
    },
    contrast: {
      property: 'contrast',
      value: 128,
      mode: 'manual',
      min: 0,
      max: 255,
      step: 1,
      default: 128,
      supportsAuto: false,
      supportsManual: true,
    },
    whiteBalance: {
      property: 'whiteBalance',
      value: 4000,
      mode: 'auto',
      min: 2000,
      max: 6500,
      step: 1,
      default: 4000,
      supportsAuto: true,
      supportsManual: true,
    },
  };

  async read() {
    return structuredClone(this.values);
  }

  async set(
    property: CameraControlProperty,
    value: number,
    mode: CameraControlMode,
  ) {
    this.setCalls.push({ property, value, mode });
    this.values[property] = { ...this.values[property], value, mode };
  }

  async close() {}
}

async function calibrationPattern(warm = false) {
  const levels = [245, 221, 184, 143, 103, 65, 23].map((value) => ({
    r: warm ? Math.min(255, value * 1.12) : value,
    g: value,
    b: warm ? value * 0.82 : value,
  }));
  const strips = levels
    .map(
      ({ r, g, b }, index) =>
        `<rect x="${Math.floor((index * 400) / 7)}" y="584" width="${Math.ceil(
          400 / 7,
        )}" height="192" fill="rgb(${Math.round(r)},${Math.round(g)},${Math.round(
          b,
        )})"/>`,
    )
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#cfcfcf"/><rect y="144" width="400" height="416" fill="url(#checker)"/><defs><pattern id="checker" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="black"/><rect x="8" y="8" width="8" height="8" fill="black"/></pattern></defs>${strips}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 100 }).toBuffer();
}

async function exposureReferencePattern({
  glare,
  scale = 1,
}: {
  glare?:
    | 'white-bar'
    | 'partial-ramp'
    | 'colored-glare'
    | 'entire-ramp'
    | 'entire-screen';
  scale?: number;
} = {}) {
  const levels = [205, 185, 154, 120, 86, 54, 19].map((value) =>
    Math.round(Math.min(255, value * scale)),
  );
  const strips = levels
    .map(
      (value, index) =>
        `<rect x="${Math.floor((index * 400) / 7)}" y="584" width="${Math.ceil(
          400 / 7,
        )}" height="192" fill="rgb(${value},${value},${value})"/>`,
    )
    .join('');
  const glareOverlay =
    glare === 'white-bar'
      ? '<rect x="0" y="584" width="58" height="192" fill="white"/>'
      : glare === 'partial-ramp'
        ? '<rect x="58" y="584" width="112" height="192" fill="white"/>'
        : glare === 'colored-glare'
          ? '<rect x="58" y="584" width="19" height="192" fill="rgb(255,0,0)"/>'
          : glare === 'entire-ramp'
            ? '<rect x="0" y="560" width="400" height="240" fill="white"/>'
            : glare === 'entire-screen'
              ? '<rect width="400" height="800" fill="white"/>'
              : '';
  const checkerWhite = Math.round(Math.min(255, 220 * scale));
  const checkerBlack = Math.round(Math.min(255, 24 * scale));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><defs><pattern id="clean-checker" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="rgb(${checkerWhite},${checkerWhite},${checkerWhite})"/><rect width="8" height="8" fill="rgb(${checkerBlack},${checkerBlack},${checkerBlack})"/><rect x="8" y="8" width="8" height="8" fill="rgb(${checkerBlack},${checkerBlack},${checkerBlack})"/></pattern></defs><rect width="400" height="800" fill="#cfcfcf"/><rect width="400" height="144" fill="rgb(${checkerWhite},${checkerWhite},${checkerWhite})"/><rect y="144" width="400" height="416" fill="url(#clean-checker)"/>${strips}${glareOverlay}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 100 }).toBuffer();
}

describe('camera imaging', () => {
  it('adjusts imaging before marker capture without a perspective and restores it on failure', async () => {
    const controls = new FakeCameraControl();
    controls.values.focus.mode = 'manual';
    const original = await controls.read();
    const frame = (level: number) =>
      sharp({
        create: {
          width: 64,
          height: 48,
          channels: 3,
          background: { r: level, g: level, b: level },
        },
      })
        .jpeg()
        .toBuffer();
    const [clipped, balanced] = await Promise.all([frame(255), frame(205)]);
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({
          jpeg: controls.values.exposure.value === -5 ? clipped : balanced,
        }),
      } as never,
      tmpdir(),
      controls,
    );
    try {
      await expect(
        imaging.withMarkerImaging(async () => {
          const { exposure, focus } = await controls.read();
          expect(exposure).toMatchObject({ value: -6, mode: 'manual' });
          expect(focus.mode).toBe('auto');
          throw new Error('Marker capture failed');
        }),
      ).rejects.toThrow('Marker capture failed');
      expect(await controls.read()).toEqual(original);
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('retains marker focus for final ROI calibration and restores it when abandoned', async () => {
    const controls = new FakeCameraControl();
    const frame = await sharp({
      create: {
        width: 64,
        height: 48,
        channels: 3,
        background: { r: 205, g: 205, b: 205 },
      },
    })
      .jpeg()
      .toBuffer();
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({ jpeg: frame }),
      } as never,
      tmpdir(),
      controls,
    );
    try {
      await imaging.withMarkerImaging(
        async () => {
          expect(await controls.read()).toMatchObject({
            focus: { value: 100, mode: 'manual' },
          });
        },
        { retainFocus: true },
      );
      expect(await controls.read()).toMatchObject({
        focus: { value: 100, mode: 'manual' },
        exposure: { value: -5, mode: 'auto' },
      });
      const current = await controls.read();
      controls.setCalls.length = 0;
      const result = await (
        imaging as unknown as {
          searchFocus(
            focus: CameraControlValue,
            screens: Array<{ screenId: string; correction: CameraCorrection }>,
          ): Promise<{ source: 'auto' | 'manual' | 'seed' }>;
        }
      ).searchFocus(current.focus!, [
        {
          screenId: 'screen',
          correction: {
            points: {
              topLeft: { x: 0, y: 0 },
              topRight: { x: 63, y: 0 },
              bottomRight: { x: 63, y: 47 },
              bottomLeft: { x: 0, y: 47 },
            },
            sourceWidth: 64,
            sourceHeight: 48,
            rotation: 0,
          },
        },
      ]);
      expect(result.source).toBe('seed');
      expect(
        controls.setCalls.some(
          ({ property, mode }) => property === 'focus' && mode === 'auto',
        ),
      ).toBe(false);
      await imaging.releaseMarkerFocusHandoff();
      expect(await controls.read()).toMatchObject({
        focus: { value: 100, mode: 'auto' },
      });
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('does not overwrite retained marker focus when activating a saved screen profile', async () => {
    const controls = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 63, y: 0 },
        bottomRight: { x: 63, y: 47 },
        bottomLeft: { x: 0, y: 47 },
      },
      sourceWidth: 64,
      sourceHeight: 48,
      rotation: 0,
    };
    const screenId = 'screen';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([screenId, correction]))
      .digest('hex');
    const frame = await sharp({
      create: {
        width: 64,
        height: 48,
        channels: 3,
        background: { r: 205, g: 205, b: 205 },
      },
    })
      .jpeg()
      .toBuffer();
    const imaging = new CameraImagingController(
      { id: controls.deviceId, name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', width: 64, height: 48, fps: 30 }),
        getFrame: async () => ({ jpeg: frame }),
      } as never,
      tmpdir(),
      controls,
    );
    try {
      await imaging.withMarkerImaging(async () => undefined, {
        retainFocus: true,
      });
      imaging.registerScreen(screenId, () => correction);
      Object.assign(imaging as unknown as Record<string, unknown>, {
        stored: {
          version: 7,
          cameraId: controls.deviceId,
          screens: [
            {
              screenId,
              fingerprint,
              focus: { value: 40, score: 1 },
              exposure: { value: -8 },
              calibratedAt: new Date().toISOString(),
            },
          ],
          calibratedAt: new Date().toISOString(),
        },
      });
      controls.setCalls.length = 0;

      await imaging.activateScreen(screenId);

      expect(controls.values.focus).toMatchObject({
        value: 100,
        mode: 'manual',
      });
      expect(
        controls.setCalls.some(
          ({ property, value }) => property === 'focus' && value === 40,
        ),
      ).toBe(false);
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('coarsely refocuses an already-auto marker camera when the page starts blurred', async () => {
    const controls = new FakeCameraControl();
    controls.values.focus.value = 20;
    const layout = {
      revision: 1,
      width: 400,
      height: 800,
      screen: { width: 400, height: 800, devicePixelRatio: 2 },
      markers: calibrationPageMarkers(400, 800),
    };
    const markers = layout.markers
      .map((marker) =>
        markerSvg(marker.code).replace(
          '<svg ',
          `<svg x="${marker.x - marker.size / 2}" y="${marker.y - marker.size / 2}" width="${marker.size}" height="${marker.size}" `,
        ),
      )
      .join('');
    const source = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="900"><rect width="100%" height="100%" fill="#888"/><g transform="matrix(1,-.12,-.08,.84,295,70)"><rect width="400" height="800" fill="white"/>${markers}</g></svg>`,
    );
    const focusedFrame = async () => {
      const distance = Math.abs(controls.values.focus.value - 156);
      return sharp(source)
        .blur(Math.max(0.3, Math.min(4, distance / 30)))
        .jpeg({ quality: 95 })
        .toBuffer();
    };
    const initial = await focusedFrame();
    const detector = new MarkerCalibrationDetector();
    let lastFocusSetAt = 0;
    const set = controls.set.bind(controls);
    controls.set = async (property, value, mode) => {
      await set(property, value, mode);
      if (property === 'focus' && mode === 'manual')
        lastFocusSetAt = Date.now();
    };
    await expect(
      detector.detectFrame(initial, screenMarkerLayout(layout)),
    ).rejects.toThrow('Only 0 calibration markers');
    const stream = {
      getInfo: () => ({ state: 'running', fps: 30 }),
      getFrame: async () => ({ jpeg: await focusedFrame() }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      tmpdir(),
      controls,
    );
    try {
      const detection = await imaging.withMarkerImaging(
        async () => {
          expect(Date.now() - lastFocusSetAt).toBeGreaterThanOrEqual(550);
          const frame = (await stream.getFrame()).jpeg;
          return detector.detectFrame(frame, screenMarkerLayout(layout));
        },
        { focusStrategy: 'coarse' },
      );
      expect(detection.markerIds).toEqual(
        layout.markers.map((marker) => marker.code),
      );
      expect(controls.setCalls).toContainEqual({
        property: 'focus',
        value: 20,
        mode: 'auto',
      });
      const diagnostics = imaging.markerImagingDiagnostics();
      expect(diagnostics).toMatchObject({
        focusStrategy: 'coarse',
        autofocusTriggered: true,
        focusBefore: { mode: 'auto', value: 20 },
      });
      expect(diagnostics?.focusAfter?.score).toBeGreaterThan(
        diagnostics?.focusBefore?.score ?? Number.POSITIVE_INFINITY,
      );
      expect(diagnostics?.coarseFocus?.selected).toBeDefined();
      expect(diagnostics?.coarseFocus?.candidates[0]?.value).toBe(20);
      expect(await controls.read()).toMatchObject({
        focus: { mode: 'auto', value: 20 },
      });
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('searches only a small bracket around the autofocus value for marker capture', async () => {
    const controls = new FakeCameraControl();
    const layout = {
      revision: 1,
      width: 400,
      height: 800,
      screen: { width: 400, height: 800, devicePixelRatio: 2 },
      markers: calibrationPageMarkers(400, 800),
    };
    const markers = layout.markers
      .map((marker) =>
        markerSvg(marker.code).replace(
          '<svg ',
          `<svg x="${marker.x - marker.size / 2}" y="${marker.y - marker.size / 2}" width="${marker.size}" height="${marker.size}" `,
        ),
      )
      .join('');
    const source = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="900"><rect width="100%" height="100%" fill="#888"/><g transform="matrix(1,-.12,-.08,.84,295,70)"><rect width="400" height="800" fill="white"/>${markers}</g></svg>`,
    );
    // The camera is already in autofocus, at 150, while the page is sharp at 140.
    const autofocus = 150;
    controls.values.focus = {
      ...controls.values.focus,
      value: autofocus,
      mode: 'auto',
    };
    const focusedFrame = async () => {
      const distance = Math.abs(controls.values.focus.value - 140);
      return sharp(source)
        .blur(Math.max(0.3, Math.min(4, distance / 30)))
        .jpeg({ quality: 95 })
        .toBuffer();
    };
    const stream = {
      getInfo: () => ({ state: 'running', fps: 30 }),
      getFrame: async () => ({ jpeg: await focusedFrame() }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      tmpdir(),
      controls,
    );
    try {
      const detection = await imaging.withMarkerImaging(async () => {
        const frame = (await stream.getFrame()).jpeg;
        return new MarkerCalibrationDetector().detectFrame(
          frame,
          screenMarkerLayout(layout),
        );
      });
      expect(detection.markerIds).toEqual(
        layout.markers.map((marker) => marker.code),
      );
      const diagnostics = imaging.markerImagingDiagnostics();
      expect(diagnostics).toMatchObject({
        focusStrategy: 'auto',
        autofocusTriggered: true,
      });
      const candidates =
        diagnostics?.coarseFocus?.candidates.map(({ value }) => value) ?? [];
      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates.length).toBeLessThanOrEqual(6);
      expect(
        candidates.every((value) => Math.abs(value - autofocus) <= 20),
      ).toBe(true);
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('hands the capture a focus sweep from the autofocus value', async () => {
    const controls = new FakeCameraControl();
    controls.values.focus = {
      ...controls.values.focus,
      value: 100,
      mode: 'auto',
    };
    const stream = {
      getInfo: () => ({ state: 'running', fps: 30 }),
      getFrame: async () => ({ jpeg: await calibrationPattern() }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      tmpdir(),
      controls,
    );
    try {
      const focus = await imaging.withMarkerImaging(
        async (control) => control,
        { focusStrategy: 'af', retainFocus: true },
      );
      expect(focus?.autofocus).toBe(100);
      expect(focus?.candidates.slice(0, 5)).toEqual([100, 90, 110, 80, 120]);
      await focus!.set(90);
      expect(controls.values.focus).toMatchObject({
        value: 90,
        mode: 'manual',
      });
      const diagnostics = imaging.markerImagingDiagnostics();
      expect(diagnostics).toMatchObject({
        focusStrategy: 'af',
        autofocusTriggered: true,
      });
      expect(diagnostics?.coarseFocus).toBeUndefined();
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('focuses the eye-level screen ROI without changing exposure or tone', async () => {
    const controls = new FakeCameraControl();
    const directory = await mkdtemp(
      path.join(tmpdir(), 'midscene-eye-level-focus-'),
    );
    const camera = {
      id: 'eye-level',
      name: 'Eye-level camera',
      backend: 'dshow' as const,
    };
    const stream = {
      getInfo: () => ({ state: 'running', width: 400, height: 800, fps: 30 }),
      getFrame: async () => ({ jpeg: await calibrationPattern() }),
    };
    const imaging = new CameraImagingController(
      camera,
      stream as never,
      directory,
      controls,
    );
    let reopened: CameraImagingController | undefined;
    try {
      const result = await imaging.focusScreens([
        {
          screenId: 'first-screen',
          correction: {
            points: {
              topLeft: { x: 8, y: 16 },
              topRight: { x: 192, y: 16 },
              bottomRight: { x: 192, y: 384 },
              bottomLeft: { x: 8, y: 384 },
            },
            sourceWidth: 200,
            sourceHeight: 400,
            rotation: 0,
          },
        },
      ]);

      expect(result).toMatchObject({
        state: 'ready',
        screenId: 'first-screen',
        active: true,
      });
      expect(controls.values.focus.mode).toBe('manual');
      expect(
        controls.setCalls.filter(({ property }) => property === 'focus'),
      ).not.toHaveLength(0);
      expect(
        controls.setCalls.filter(({ property }) => property !== 'focus'),
      ).toEqual([]);
      const lockedFocus = controls.values.focus.value;
      const focusSetCount = controls.setCalls.filter(
        ({ property }) => property === 'focus',
      ).length;
      // The eye-level pass corrects the autofocus result; it must not replay the
      // multi-round marker-page search after calibration has completed.
      expect(focusSetCount).toBeLessThanOrEqual(10);
      await imaging.activateScreen('second-screen');
      expect(controls.values.focus).toMatchObject({
        value: lockedFocus,
        mode: 'manual',
      });
      expect(
        controls.setCalls.filter(({ property }) => property === 'focus'),
      ).toHaveLength(focusSetCount);
      await imaging.close();

      controls.values.focus = {
        ...controls.values.focus,
        value: 50,
        mode: 'auto',
      };
      reopened = new CameraImagingController(
        camera,
        stream as never,
        directory,
        controls,
      );
      await reopened.load();
      await reopened.reopenAfterRestart();
      expect(controls.values.focus).toMatchObject({
        value: lockedFocus,
        mode: 'manual',
      });
      expect(reopened.status('first-screen')).toMatchObject({
        state: 'ready',
        focus: lockedFocus,
      });
    } finally {
      await imaging.close();
      await reopened?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('does not persist a preliminary eye-level focus before planning', async () => {
    const controls = new FakeCameraControl();
    const directory = await mkdtemp(
      path.join(tmpdir(), 'midscene-eye-level-preview-focus-'),
    );
    const camera = {
      id: 'eye-level-preview',
      name: 'Eye-level preview camera',
      backend: 'dshow' as const,
    };
    const stream = {
      getInfo: () => ({ state: 'running', width: 400, height: 800, fps: 30 }),
      getFrame: async () => ({ jpeg: await calibrationPattern() }),
    };
    const imaging = new CameraImagingController(
      camera,
      stream as never,
      directory,
      controls,
    );
    let reopened: CameraImagingController | undefined;
    try {
      const result = await imaging.focusScreens(
        [
          {
            screenId: 'current-screen',
            correction: {
              points: {
                topLeft: { x: 8, y: 16 },
                topRight: { x: 192, y: 16 },
                bottomRight: { x: 192, y: 384 },
                bottomLeft: { x: 8, y: 384 },
              },
              sourceWidth: 200,
              sourceHeight: 400,
              rotation: 0,
            },
          },
        ],
        { lock: false },
      );
      expect(result.message).toContain('adjusted');
      await imaging.close();

      controls.values.focus = {
        ...controls.values.focus,
        value: 50,
        mode: 'auto',
      };
      reopened = new CameraImagingController(
        camera,
        stream as never,
        directory,
        controls,
      );
      await reopened.load();
      await reopened.reopenAfterRestart();
      expect(controls.values.focus.mode).toBe('auto');
    } finally {
      await imaging.close();
      await reopened?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('releases the eye-level focus lock when the camera controls are released', async () => {
    const controls = new FakeCameraControl();
    const directory = await mkdtemp(
      path.join(tmpdir(), 'midscene-eye-level-release-'),
    );
    const camera = {
      id: 'eye-level-release',
      name: 'Eye-level camera',
      backend: 'dshow' as const,
    };
    const stream = {
      getInfo: () => ({ state: 'running', width: 400, height: 800, fps: 30 }),
      getFrame: async () => ({ jpeg: await calibrationPattern() }),
    };
    const imaging = new CameraImagingController(
      camera,
      stream as never,
      directory,
      controls,
    );
    let reopened: CameraImagingController | undefined;
    try {
      await imaging.focusScreens([
        {
          screenId: 'first-screen',
          correction: {
            points: {
              topLeft: { x: 8, y: 16 },
              topRight: { x: 192, y: 16 },
              bottomRight: { x: 192, y: 384 },
              bottomLeft: { x: 8, y: 384 },
            },
            sourceWidth: 200,
            sourceHeight: 400,
            rotation: 0,
          },
        },
      ]);
      const file = cameraImagingFile(directory, camera.id);
      expect(controls.values.focus.mode).toBe('manual');
      expect(JSON.parse(await readFile(file, 'utf8')).focusLock).toBeDefined();

      await imaging.releaseControls();

      expect(controls.values.focus.mode).toBe('auto');
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(imaging.status('first-screen').state).toBe('unconfigured');

      // A closed camera must not restore the lock the next time it opens.
      controls.values.focus = {
        ...controls.values.focus,
        value: 25,
        mode: 'manual',
      };
      await imaging.close();
      reopened = new CameraImagingController(
        camera,
        stream as never,
        directory,
        controls,
      );
      await reopened.load();
      await reopened.reopenAfterRestart();
      expect(controls.values.focus).toMatchObject({
        value: 25,
        mode: 'manual',
      });
    } finally {
      await imaging.close();
      await reopened?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('restores the captured baseline, focus included, when controls are released', async () => {
    const controls = new FakeCameraControl();
    const directory = await mkdtemp(
      path.join(tmpdir(), 'midscene-control-release-'),
    );
    const camera = {
      id: 'baseline-camera',
      name: 'Camera',
      backend: 'dshow' as const,
    };
    const stream = {
      getInfo: () => ({ state: 'running', width: 400, height: 800, fps: 30 }),
      getFrame: async () => ({ jpeg: await calibrationPattern() }),
    };
    const file = cameraImagingFile(directory, camera.id);
    await writeFile(
      file,
      JSON.stringify({
        version: 7,
        cameraId: camera.id,
        screens: [],
        focusLock: {
          screenId: 'first-screen',
          value: 60,
          lockedAt: '2026-12-11T08:13:16.948Z',
        },
        original: {
          focus: { value: 40, mode: 'auto' },
          exposure: { value: -6, mode: 'auto' },
        },
        calibratedAt: '2026-12-11T08:13:16.948Z',
      }),
    );
    const imaging = new CameraImagingController(
      camera,
      stream as never,
      directory,
      controls,
    );
    try {
      await imaging.load();
      await imaging.releaseControls();

      expect(controls.values.focus).toMatchObject({ value: 40, mode: 'auto' });
      expect(controls.values.exposure).toMatchObject({
        value: -6,
        mode: 'auto',
      });
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports background imaging initialization and failures without stale ready state', async () => {
    const controls = new FakeCameraControl();
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({ jpeg: await calibrationPattern() }),
      } as never,
      tmpdir(),
      controls,
    );
    try {
      const token = imaging.beginScreensCalibration(['left', 'right']);
      expect(imaging.status('left')).toMatchObject({
        state: 'exposure',
        screenId: 'left',
        active: false,
        message: 'Preparing the camera imaging pattern',
      });

      imaging.failScreensCalibration(
        token,
        ['left', 'right'],
        new Error('Phone left disconnected'),
      );
      expect(imaging.status('left')).toMatchObject({
        state: 'error',
        screenId: 'left',
        active: false,
        message: 'Phone left disconnected',
      });
      expect(imaging.status('right')).toMatchObject({
        state: 'error',
        screenId: 'right',
        active: false,
        message: 'Phone left disconnected',
      });
    } finally {
      await imaging.close();
    }
  });

  it('does not let a stale unsupported state hide a later setup failure', async () => {
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'avfoundation' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({ jpeg: await calibrationPattern() }),
      } as never,
      tmpdir(),
    );
    imaging.registerScreen('left', () => ({
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 100, y: 0 },
        bottomRight: { x: 100, y: 100 },
        bottomLeft: { x: 0, y: 100 },
      },
      sourceWidth: 100,
      sourceHeight: 100,
      rotation: 0,
    }));
    try {
      await expect(imaging.calibrateScreens(['left'])).resolves.toMatchObject({
        state: 'unsupported',
      });
      const token = imaging.beginScreensCalibration(['left']);
      imaging.failScreensCalibration(
        token,
        ['left'],
        new Error('Phone left disconnected'),
      );
      expect(imaging.status('left')).toMatchObject({
        state: 'error',
        message: 'Phone left disconnected',
      });
    } finally {
      await imaging.close();
    }
  });

  it('keeps each pending screen calibration independent', async () => {
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({ jpeg: await calibrationPattern() }),
      } as never,
      tmpdir(),
    );
    const correction = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 100, y: 0 },
        bottomRight: { x: 100, y: 100 },
        bottomLeft: { x: 0, y: 100 },
      },
      sourceWidth: 100,
      sourceHeight: 100,
      rotation: 0 as const,
    };
    imaging.registerScreen('left', () => correction);
    imaging.registerScreen('right', () => correction);
    Object.assign(imaging, {
      calibrateSingle: async () => ({ state: 'ready' }),
    });
    try {
      const leftToken = imaging.beginScreensCalibration(['left']);
      const rightToken = imaging.beginScreensCalibration(['right']);

      await imaging.calibrateScreens(['left'], leftToken);

      expect(imaging.status('right')).toMatchObject({
        state: 'exposure',
        screenId: 'right',
        message: 'Preparing the camera imaging pattern',
      });

      await imaging.calibrateScreens(['right'], rightToken);
    } finally {
      await imaging.close();
    }
  });

  it('allows marker imaging to nest in one camera operation', async () => {
    const controls = new FakeCameraControl();
    controls.values.focus.mode = 'manual';
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      {
        getInfo: () => ({ state: 'running', fps: 30 }),
        getFrame: async () => ({
          jpeg: await calibrationPattern(),
        }),
      } as never,
      tmpdir(),
      controls,
    );
    try {
      await expect(
        Promise.race([
          imaging.withMarkerImaging(async () => {
            await imaging.withMarkerImaging(async () => undefined);
            await imaging.beforeCapture();
            await imaging.releaseForCorrection();
            await imaging.clearScreenBinding('camera');
            return 'captured';
          }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('nested marker imaging deadlocked')),
              15_000,
            ),
          ),
        ]),
      ).resolves.toBe('captured');
    } finally {
      await imaging.close();
    }
  }, 20_000);

  it('rejects neutral patches with a clipped colour channel', async () => {
    const strips = Array.from({ length: 7 }, (_, index) => {
      const offset = index * 2;
      return `<rect x="${Math.floor((index * 400) / 7)}" y="584" width="${Math.ceil(
        400 / 7,
      )}" height="192" fill="rgb(${220 + offset},245,255)"/>`;
    }).join('');
    const jpeg = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#cfcfcf"/>${strips}</svg>`,
      ),
    )
      .jpeg({ quality: 100 })
      .toBuffer();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };

    await expect(
      measureWhiteBalance(jpeg, [{ screenId: 'screen', correction }]),
    ).resolves.toBeUndefined();
  });

  it('measures neutral white balance and a monotonic seven-step tone chart', async () => {
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screens = [{ screenId: 'screen', correction }];
    const neutral = await calibrationPattern(false);
    const warm = await calibrationPattern(true);

    const neutralBalance = await measureWhiteBalance(neutral, screens);
    const warmBalance = await measureWhiteBalance(warm, screens);
    const tone = await measureTone(neutral, screens);

    expect(neutralBalance?.score).toBeLessThan(
      warmBalance?.score ?? Number.POSITIVE_INFINITY,
    );
    expect(tone).toMatchObject({ monotonic: true });
    expect(tone?.spread).toBeGreaterThan(150);
  });

  it('rejects a uniform colour cast instead of treating it as neutral patches', async () => {
    const jpeg = await sharp({
      create: {
        width: 400,
        height: 800,
        channels: 3,
        background: { r: 30, g: 80, b: 130 },
      },
    })
      .jpeg({ quality: 95 })
      .toBuffer();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };

    await expect(
      measureWhiteBalance(jpeg, [{ screenId: 'screen', correction }]),
    ).resolves.toBeUndefined();
  });

  it('stabilizes white balance after camera control lag', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const neutral = await calibrationPattern();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const controls = new FakeCameraControl();
    controls.values.whiteBalance = {
      ...controls.values.whiteBalance,
      value: 4_000,
      mode: 'auto',
      min: 2_000,
      max: 6_500,
      step: 50,
      default: 4_000,
    };
    const frames = new Map<number, Buffer>();
    const frameAt = async (value: number) => {
      const quantized = Math.round(value / 50) * 50;
      const cached = frames.get(quantized);
      if (cached) return cached;
      const offset = (quantized - 4_500) / 1_000;
      const red = Math.max(0.6, Math.min(1.4, 1 + offset * 0.18));
      const blue = Math.max(0.6, Math.min(1.4, 1 - offset * 0.18));
      const frame = await sharp(neutral)
        .linear([red, 1, blue], [0, 0, 0])
        .jpeg({ quality: 95 })
        .toBuffer();
      frames.set(quantized, frame);
      return frame;
    };
    let previousFrame = await frameAt(controls.values.whiteBalance.value);
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => {
        const nextFrame = await frameAt(controls.values.whiteBalance.value);
        const jpeg = previousFrame;
        previousFrame = nextFrame;
        return {
          id: 1,
          capturedAt: Date.now(),
          jpeg,
        };
      },
    };
    const imaging = new CameraImagingController(
      { id: controls.deviceId, name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      controls,
    );
    const search = imaging as unknown as {
      searchWhiteBalance(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{ value: number; score: number } | undefined>;
    };
    try {
      const result = await search.searchWhiteBalance([
        { screenId: 'screen', correction },
      ]);
      expect(result).toBeDefined();
      expect(result?.value).toBeGreaterThanOrEqual(4_300);
      expect(result?.value).toBeLessThanOrEqual(4_700);
      expect(result?.score).toBeLessThanOrEqual(0.08);
      expect(controls.values.whiteBalance).toMatchObject({
        value: result?.value,
        mode: 'manual',
      });
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(['no control bridge', 'bridge failure'] as const)(
    'distinguishes %s from supported imaging',
    async (scenario) => {
      const control = new FakeCameraControl();
      const imaging = new CameraImagingController(
        { id: 'camera', name: 'Camera', backend: 'dshow' },
        {} as never,
        tmpdir(),
        undefined,
        async () => {
          if (scenario === 'bridge failure')
            throw new Error('Driver unavailable');
          return undefined;
        },
      );
      imaging.registerScreen('screen', () => ({
        points: {
          topLeft: { x: 0, y: 0 },
          topRight: { x: 99, y: 0 },
          bottomRight: { x: 99, y: 199 },
          bottomLeft: { x: 0, y: 199 },
        },
        sourceWidth: 100,
        sourceHeight: 200,
        rotation: 0,
      }));
      await imaging.releaseForCorrection();
      expect(imaging.status().state).toBe(
        scenario === 'bridge failure' ? 'error' : 'unsupported',
      );
      if (scenario === 'bridge failure') {
        await expect(imaging.calibrate()).rejects.toThrow('Driver unavailable');
        expect(imaging.status().state).toBe('error');
      } else {
        await expect(imaging.calibrate()).resolves.toMatchObject({
          state: 'unsupported',
        });
        expect(control.setCalls).toEqual([]);
      }
      await imaging.close();
    },
  );

  it('releases an exposure-only camera without inventing focus control', async () => {
    const control = new FakeCameraControl();
    control.read = async () => {
      const { focus: _focus, ...values } = structuredClone(control.values);
      return values;
    };
    const imaging = new CameraImagingController(
      {
        id: 'realsense:color',
        name: 'RealSense RGB',
        backend: 'realsense',
        kind: 'color',
      },
      {} as never,
      tmpdir(),
      undefined,
      async () => control,
    );

    await imaging.releaseForCorrection();

    expect(imaging.status().state).toBe('released');
    expect(control.setCalls.map((call) => call.property)).not.toContain(
      'focus',
    );
  });

  it('calibrates an RGB camera that exposes no focus option', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const jpeg = await calibrationPattern();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg,
      }),
    };
    const control = new FakeCameraControl();
    control.read = async () => {
      const { focus: _focus, ...values } = structuredClone(control.values);
      return values;
    };
    const imaging = new CameraImagingController(
      {
        id: 'realsense:color',
        name: 'RealSense RGB',
        backend: 'realsense',
        kind: 'color',
      },
      stream as never,
      directory,
      control,
    );
    imaging.registerScreen('screen', () => correction);

    try {
      const status = await imaging.calibrate();
      expect(status).toMatchObject({
        state: 'ready',
        exposure: expect.any(Number),
      });
      expect(status.focus).toBeUndefined();
      expect(status.message).toContain(
        'does not expose an adjustable focus control',
      );
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.whiteBalance.mode).toBe('manual');
      expect(control.setCalls.map((call) => call.property)).not.toContain(
        'focus',
      );
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('reopens the control bridge after a failed native control query', async () => {
    const failed = new FakeCameraControl();
    failed.read = async () => {
      throw new Error('Native control process exited');
    };
    const healthy = new FakeCameraControl();
    const imaging = new CameraImagingController(
      { id: healthy.deviceId, name: 'Camera', backend: 'avfoundation' },
      {} as never,
      tmpdir(),
      failed,
      async () => healthy,
    );
    const controller = imaging as unknown as {
      readManualControls(): Promise<
        | {
            controls: CameraHardwareControl;
          }
        | undefined
      >;
    };
    try {
      await expect(controller.readManualControls()).resolves.toMatchObject({
        controls: healthy,
      });
    } finally {
      await imaging.close();
    }
  });

  it('samples only the white calibration tile for exposure convergence', async () => {
    const jpeg = await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800">' +
          '<rect width="400" height="800" fill="black"/>' +
          '<rect x="24" y="656" width="84" height="104" fill="white"/>' +
          '</svg>',
      ),
    )
      .jpeg({ quality: 100 })
      .toBuffer();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screens = [{ screenId: 'screen', correction }];

    const full = await measureExposure(jpeg, screens);
    const calibration = await measureCalibrationExposure(jpeg, screens);

    expect(full.selected.mean).toBeLessThan(80);
    expect(calibration.selected.mean).toBeGreaterThan(220);
    await expect(measureCalibrationExposure(jpeg, [])).rejects.toThrow(
      'requires a corrected calibration-screen region',
    );
  });

  it.each([
    ['clean ramp', undefined, 'grayscale-ramp'],
    ['a fully reflected white bar', 'white-bar', 'grayscale-ramp'],
    ['a partially reflected ramp', 'partial-ramp', 'grayscale-ramp'],
    ['a colored reflection on the ramp', 'colored-glare', 'grayscale-ramp'],
    ['a fully reflected ramp', 'entire-ramp', 'fullscreen-masked'],
    ['a fully reflected screen', 'entire-screen', 'insufficient'],
  ] as const)(
    'classifies exposure references for %s',
    async (_label, glare, mode) => {
      const jpeg = await exposureReferencePattern({ glare });
      const correction: CameraCorrection = {
        points: {
          topLeft: { x: 0, y: 0 },
          topRight: { x: 399, y: 0 },
          bottomRight: { x: 399, y: 799 },
          bottomLeft: { x: 0, y: 799 },
        },
        sourceWidth: 400,
        sourceHeight: 800,
        rotation: 0,
      };
      const reading = await measureCalibrationExposure(jpeg, [
        { screenId: 'screen', correction },
      ]);
      const assessment = reading.screenReadings[0]?.assessment;
      expect(assessment).toMatchObject({ mode });
      if (mode === 'grayscale-ramp')
        expect(assessment?.validToneLevels).toBeGreaterThanOrEqual(4);
      if (glare === 'white-bar') {
        expect(assessment?.validToneLevels).toBeLessThan(7);
        expect(assessment?.warnings).toContain(
          'The white calibration bar was excluded',
        );
      }
      if (glare === 'partial-ramp')
        expect(assessment?.validToneLevels).toBeLessThan(7);
      if (glare === 'colored-glare')
        expect(assessment?.contaminationRatio).toBeGreaterThan(0);
    },
  );

  it('selects the same target exposure when the white bar is reflected', async () => {
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const scores: Array<{ scale: number; score: number }> = [];
    for (const scale of [0.85, 0.9, 0.95, 1, 1.05, 1.1]) {
      const jpeg = await exposureReferencePattern({
        glare: 'white-bar',
        scale,
      });
      const reading = await measureCalibrationExposure(jpeg, [
        { screenId: 'screen', correction },
      ]);
      scores.push({
        scale,
        score: reading.screenReadings[0]!.assessment.score,
      });
    }
    expect(
      scores.reduce((best, candidate) =>
        candidate.score < best.score ? candidate : best,
      ).scale,
    ).toBe(1);
  });

  it('matches the service overexposure and underexposure thresholds', () => {
    const base = {
      mean: 120,
      stddev: 20,
      brightRatio: 0.5,
      darkRatio: 0.1,
      p95: 180,
      p99: 205,
      overExposedRatio: 0,
      underExposedRatio: 0,
      hiTileRatio: 0,
      hiComponentCount: 0,
      hiComponentLargestShare: 0,
    };
    expect(
      classifyExposureExtreme({
        ...base,
        p95: 240,
        p99: 250,
        overExposedRatio: 0.25,
      }),
    ).toBe('too-bright');
    expect(
      classifyExposureExtreme({
        ...base,
        mean: 205,
        brightRatio: 0.95,
      }),
    ).toBe('too-bright');
    expect(
      classifyExposureExtreme({
        ...base,
        mean: 120,
        p95: 235,
        overExposedRatio: 0.03,
        hiTileRatio: 0.4,
        hiComponentCount: 2,
        hiComponentLargestShare: 0.6,
      }),
    ).toBe('too-bright');
    expect(
      classifyExposureExtreme({
        ...base,
        mean: 65,
        p95: 110,
        p99: 135,
        darkRatio: 0.25,
      }),
    ).toBe('too-dark');
    expect(
      classifyExposureExtreme({
        ...base,
        mean: 65,
        p95: 111,
        p99: 135,
        darkRatio: 0.25,
      }),
    ).toBeUndefined();
    expect(
      exposureTargetDirection({
        ...base,
        mean: 120,
        p99: 236,
        overExposedRatio: 0,
      }),
    ).toBe('too-bright');
    expect(
      exposureTargetDirection({
        ...base,
        mean: 181,
        p99: 205,
        overExposedRatio: 0,
      }),
    ).toBe('too-bright');
    expect(
      exposureTargetDirection({
        ...base,
        mean: 89,
        p99: 205,
        overExposedRatio: 0,
      }),
    ).toBe('too-dark');
    expect(
      exposureTargetDirection(
        {
          ...base,
          mean: 29,
          p99: 205,
          overExposedRatio: 0,
        },
        true,
      ),
    ).toBe('too-dark');
    expect(
      exposureTargetDirection(
        {
          ...base,
          mean: 30,
          p99: 205,
          overExposedRatio: 0,
        },
        true,
      ),
    ).toBeUndefined();
  });

  it('competes autofocus with coarse and minimum-step manual candidates', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const jpeg = await calibrationPattern();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screens = [{ screenId: 'screen', correction }];
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg,
      }),
    };

    for (const scenario of [
      {
        value: 100,
        min: 0,
        max: 250,
        step: 5,
        preferred: 110,
        radius: 20,
        source: 'manual',
      },
      {
        value: 0.35,
        min: 0,
        max: 1,
        step: 0.01,
        preferred: 0.39,
        radius: 0.08,
        source: 'manual',
      },
    ]) {
      const control = new FakeCameraControl();
      control.values.focus = {
        ...control.values.focus,
        ...scenario,
        default: scenario.value,
      };
      const controller = new CameraImagingController(
        { id: control.deviceId, name: 'Camera', backend: 'dshow' },
        stream as never,
        directory,
        control,
      );
      const sampled: number[] = [];
      const search = controller as unknown as {
        measureSettledFocus(): Promise<number>;
        searchFocus(
          focus: CameraControlValue,
          screens: typeof screens,
        ): Promise<{ value: number; source: 'auto' | 'manual' }>;
      };
      search.measureSettledFocus = async () => {
        const value = control.values.focus.value;
        sampled.push(value);
        return -Math.abs(value - scenario.preferred);
      };
      try {
        const result = await search.searchFocus(control.values.focus, screens);
        expect(sampled.length).toBeGreaterThan(5);
        expect(
          sampled.some(
            (value) =>
              Math.abs(value - scenario.preferred) <= scenario.step + 1e-9,
          ),
        ).toBe(true);
        expect(
          sampled.every(
            (value) =>
              Math.abs(value - scenario.value) <=
              scenario.radius + scenario.step * 4 + 1e-9,
          ),
        ).toBe(true);
        expect(result.value).toBeCloseTo(scenario.preferred, 6);
        expect(result.source).toBe(scenario.source);
        expect(control.values.focus.mode).toBe('manual');
      } finally {
        await controller.close();
      }
    }
    await rm(directory, { recursive: true, force: true });
  });

  it('locks the autofocus value when no manual candidate improves it', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const control = new FakeCameraControl();
    control.values.focus = {
      ...control.values.focus,
      value: 100,
      min: 0,
      max: 250,
      step: 5,
      default: 100,
    };
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const search = controller as unknown as {
      measureSettledFocus(): Promise<number>;
      searchFocus(
        focus: CameraControlValue,
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{ value: number; score: number; source: 'auto' | 'manual' }>;
    };
    search.measureSettledFocus = async () =>
      -Math.abs(control.values.focus.value - 100);
    try {
      const result = await search.searchFocus(control.values.focus, [
        { screenId: 'screen', correction },
      ]);
      expect(result).toMatchObject({ value: 100, source: 'auto' });
      expect(result.score).toBeCloseTo(0, 6);
      expect(control.values.focus).toMatchObject({
        value: 100,
        mode: 'manual',
      });
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a separate focus value for every shared screen', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const control = new FakeCameraControl();
    control.values.focus = {
      ...control.values.focus,
      value: 0.35,
      min: 0,
      max: 1,
      step: 0.01,
      default: 0.35,
    };
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Mac camera', backend: 'avfoundation' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const sampled: number[] = [];
    const search = controller as unknown as {
      measureSettledFocusForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<Map<string, { score: number; anisotropy: number }>>;
      searchFocusForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<
        Map<string, { value: number; score: number; source: 'auto' | 'manual' }>
      >;
    };
    search.measureSettledFocusForScreens = async () => {
      const value = control.values.focus.value;
      sampled.push(value);
      return new Map([
        ['left', { score: -Math.abs(value - 0.33), anisotropy: 0.8 }],
        ['right', { score: -Math.abs(value - 0.39), anisotropy: 0.8 }],
      ]);
    };
    try {
      const result = await search.searchFocusForScreens([
        { screenId: 'left', correction },
        { screenId: 'right', correction },
      ]);
      expect(sampled.length).toBeGreaterThan(5);
      expect(
        sampled.every(
          (value) =>
            Math.abs(value - 0.35) <= 0.12 + Number.EPSILON &&
            Number.isFinite(value),
        ),
      ).toBe(true);
      expect(result.get('left')?.value).toBeCloseTo(0.33, 6);
      expect(result.get('right')?.value).toBeCloseTo(0.39, 6);
      expect(result.get('left')?.source).toBe('manual');
      expect(result.get('right')?.source).toBe('manual');
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('selects macOS exposure per shared screen from one candidate sweep', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -6,
      min: -12,
      max: -1,
      step: 1,
      default: -6,
    };
    control.values.gain = {
      ...control.values.gain,
      supportsAuto: false,
      supportsManual: false,
    };
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Mac camera', backend: 'avfoundation' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const search = controller as unknown as {
      calibrationExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{
        screenReadings: Array<{
          screenId: string;
          metrics: Record<string, number>;
          assessment: {
            mode: 'grayscale-ramp';
            score: number;
            direction?: 'too-bright' | 'too-dark';
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
            white: number;
            black: number;
            warnings: string[];
          };
        }>;
      }>;
      optimizeExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<Map<string, { exposure: number }>>;
    };
    search.calibrationExposureForScreens = async (screens) => {
      const value = control.values.exposure.value;
      return {
        screenReadings: screens.map(({ screenId }) => {
          const target = screenId === 'left' ? -8 : -5;
          const mean = Math.max(0, 205 - Math.abs(value - target) * 10);
          const score = Math.abs(mean - 205) / 205;
          return {
            screenId,
            metrics: {
              mean,
              stddev: 20,
              brightRatio: 0.8,
              darkRatio: mean < 90 ? 0.4 : 0.02,
              p95: Math.min(235, mean + 20),
              p99: Math.min(245, mean + 30),
              overExposedRatio: 0,
              underExposedRatio: mean < 80 ? 0.4 : 0,
              hiTileRatio: 0,
              hiComponentCount: 0,
              hiComponentLargestShare: 0,
            },
            assessment: {
              mode: 'grayscale-ramp',
              score,
              confidence: 1,
              contaminationRatio: 0,
              validToneLevels: 7,
              white: mean,
              black: 24,
              warnings: [],
            },
          };
        }),
      };
    };
    try {
      const result = await search.optimizeExposureForScreens([
        { screenId: 'left', correction },
        { screenId: 'right', correction },
      ]);
      expect(result.get('left')?.exposure).toBe(-8);
      expect(result.get('right')?.exposure).toBe(-5);
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('excludes screens without clean exposure evidence from shared exposure', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const control = new FakeCameraControl();
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const search = controller as unknown as {
      calibrationExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{
        screenReadings: Array<{
          screenId: string;
          metrics: Record<string, number>;
          assessment: {
            mode: 'grayscale-ramp' | 'insufficient';
            score: number;
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
            white: number;
            black: number;
            warnings: string[];
          };
        }>;
      }>;
      optimizeExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<Map<string, { exposure: number }>>;
      screenErrors: Map<string, string>;
    };
    search.calibrationExposureForScreens = async (screens) => ({
      screenReadings: screens.map(({ screenId }) => ({
        screenId,
        metrics: {
          mean: screenId === 'left' ? 205 : 250,
          stddev: 12,
          brightRatio: 0.8,
          darkRatio: 0.05,
          p95: 230,
          p99: 240,
          overExposedRatio: screenId === 'left' ? 0 : 0.6,
          underExposedRatio: 0,
          hiTileRatio: 0,
          hiComponentCount: 0,
          hiComponentLargestShare: 0,
        },
        assessment:
          screenId === 'left'
            ? {
                mode: 'grayscale-ramp',
                score: Math.abs(control.values.exposure.value + 6) / 10,
                confidence: 1,
                contaminationRatio: 0,
                validToneLevels: 7,
                white: 205,
                black: 24,
                warnings: [],
              }
            : {
                mode: 'insufficient',
                score: 1_000,
                confidence: 0,
                contaminationRatio: 1,
                validToneLevels: 0,
                white: 255,
                black: 255,
                warnings: ['Clean exposure references are unavailable'],
              },
      })),
    });
    try {
      const result = await search.optimizeExposureForScreens([
        { screenId: 'left', correction },
        { screenId: 'right', correction },
      ]);
      expect(result.get('left')?.exposure).toBe(-6);
      expect(result.has('right')).toBe(false);
      expect(search.screenErrors.get('right')).toBe(
        'Clean exposure references are unavailable',
      );
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses exposure selection when every screen reference is obscured', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const search = controller as unknown as {
      calibrationExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{
        screenReadings: Array<{
          screenId: string;
          metrics: Record<string, number>;
          assessment: {
            mode: 'insufficient';
            score: number;
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
            white: number;
            black: number;
            warnings: string[];
          };
        }>;
      }>;
      optimizeExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<Map<string, { exposure: number }>>;
    };
    search.calibrationExposureForScreens = async (screens) => ({
      screenReadings: screens.map(({ screenId }) => ({
        screenId,
        metrics: {
          mean: 255,
          stddev: 0,
          brightRatio: 1,
          darkRatio: 0,
          p95: 255,
          p99: 255,
          overExposedRatio: 1,
          underExposedRatio: 0,
          hiTileRatio: 1,
          hiComponentCount: 1,
          hiComponentLargestShare: 1,
        },
        assessment: {
          mode: 'insufficient',
          score: 1_000,
          confidence: 0,
          contaminationRatio: 1,
          validToneLevels: 0,
          white: 255,
          black: 255,
          warnings: ['Clean exposure references are unavailable'],
        },
      })),
    });
    try {
      await expect(
        search.optimizeExposureForScreens([{ screenId: 'left', correction }]),
      ).rejects.toThrow('obscured by reflection');
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('selects macOS white balance per shared screen', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const control = new FakeCameraControl();
    control.values.whiteBalance = {
      ...control.values.whiteBalance,
      value: 4_000,
      min: 2_000,
      max: 6_500,
      step: 100,
      default: 4_000,
    };
    const controller = new CameraImagingController(
      { id: control.deviceId, name: 'Mac camera', backend: 'avfoundation' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const search = controller as unknown as {
      measureSettledWhiteBalance(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{
        score: number;
        redGreenRatio: number;
        blueGreenRatio: number;
        screens: Array<{
          screenId: string;
          score: number;
          redGreenRatio: number;
          blueGreenRatio: number;
          samples: number;
        }>;
      }>;
      searchWhiteBalanceForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<Map<string, number>>;
    };
    search.measureSettledWhiteBalance = async (screens) => {
      const value = control.values.whiteBalance.value;
      const readings = screens.map(({ screenId }) => {
        const target = screenId === 'left' ? 4_300 : 5_000;
        return {
          screenId,
          score: Math.abs(value - target) / 10_000,
          redGreenRatio: 1,
          blueGreenRatio: 1,
          samples: 7,
        };
      });
      return {
        score: Math.max(...readings.map((reading) => reading.score)),
        redGreenRatio: 1,
        blueGreenRatio: 1,
        screens: readings,
      };
    };
    try {
      const result = await search.searchWhiteBalanceForScreens([
        { screenId: 'left', correction },
        { screenId: 'right', correction },
      ]);
      expect(Math.abs((result.get('left') ?? 0) - 4_300)).toBeLessThanOrEqual(
        100,
      );
      expect(Math.abs((result.get('right') ?? 0) - 5_000)).toBeLessThanOrEqual(
        100,
      );
    } finally {
      await controller.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('ranks a sharp focus chart above a blurred chart', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800">' +
      '<rect width="400" height="800" fill="white"/>' +
      '<text x="20" y="80" font-size="34" font-family="monospace" fill="black">FOCUS 0123456789</text>' +
      '<rect y="120" width="400" height="500" fill="url(#checker)"/>' +
      '<defs><pattern id="checker" width="16" height="16" patternUnits="userSpaceOnUse">' +
      '<rect width="8" height="8" fill="black"/><rect x="8" y="8" width="8" height="8" fill="black"/>' +
      '</pattern></defs></svg>';
    const sharpJpeg = await sharp(Buffer.from(svg))
      .greyscale()
      .jpeg({ quality: 95 })
      .toBuffer();
    const blurredJpeg = await sharp(sharpJpeg)
      .blur(3)
      .jpeg({ quality: 95 })
      .toBuffer();
    const dimSharpJpeg = await sharp(sharpJpeg)
      .linear(0.6, 0)
      .jpeg({ quality: 95 })
      .toBuffer();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screens = [{ screenId: 'screen', correction }];
    const sharpScore = (await measureFocus(sharpJpeg, screens)).score;
    const blurredScore = (await measureFocus(blurredJpeg, screens)).score;
    const dimSharpScore = (await measureFocus(dimSharpJpeg, screens)).score;

    expect(sharpScore).toBeGreaterThan(blurredScore);
    expect(dimSharpScore).toBeGreaterThan(blurredScore);
    expect(dimSharpScore).toBeGreaterThan(sharpScore * 0.8);
    expect(
      exposureTargetDirection({
        mean: 50,
        stddev: 10,
        brightRatio: 0.2,
        darkRatio: 0.7,
        p95: 80,
        p99: 100,
        overExposedRatio: 0,
        underExposedRatio: 0.6,
        hiTileRatio: 0,
        hiComponentCount: 0,
        hiComponentLargestShare: 0,
      }),
    ).toBe('too-dark');
  });

  it('retries the control bridge and keeps a locked focus during exposure changes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const jpeg = await calibrationPattern();
    const darkJpeg = await sharp({
      create: {
        width: 400,
        height: 800,
        channels: 3,
        background: { r: 8, g: 8, b: 8 },
      },
    })
      .jpeg({ quality: 90 })
      .toBuffer();
    let currentJpeg = jpeg;
    const actualFps = 30;
    let frameId = 1;
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId,
        hasFrame: true,
        actualFps,
      }),
      getFrame: async () => ({
        id: ++frameId,
        capturedAt: Date.now(),
        jpeg: currentJpeg,
      }),
    };
    const control = new FakeCameraControl();
    let factoryCalls = 0;
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      undefined,
      async () => {
        factoryCalls++;
        return control;
      },
    );
    imaging.registerScreen('screen', () => correction);
    try {
      const status = await imaging.calibrate();
      expect(factoryCalls).toBe(1);
      expect(status.state).toBe('ready');
      expect(control.values.focus.mode).toBe('manual');
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.brightness.mode).toBe('manual');
      expect(control.values.contrast.mode).toBe('manual');
      expect(control.values.whiteBalance.mode).toBe('manual');
      expect(control.values.gain.mode).toBe('manual');
      expect(
        control.setCalls.some(
          (call) => call.property === 'exposure' && call.mode === 'auto',
        ),
      ).toBe(false);
      expect(
        (imaging as unknown as { monitor?: unknown }).monitor,
      ).toBeDefined();
      const focusBefore = control.values.focus.value;
      const brightnessBefore = control.values.brightness.value;
      const gainBefore = control.values.gain.value;
      control.values.exposure = {
        ...control.values.exposure,
        value: -8,
        mode: 'manual',
      };
      control.setCalls.length = 0;
      currentJpeg = darkJpeg;
      const controller = imaging as unknown as {
        lastSampleAt: number;
        lastAdjustAt: number;
        monitorExposure(): Promise<void>;
      };
      controller.lastSampleAt = 0;
      controller.lastAdjustAt = 0;
      await controller.monitorExposure();
      controller.lastSampleAt = 0;
      controller.lastAdjustAt = 0;
      await controller.monitorExposure();
      expect(control.values.exposure.value).not.toBe(-8);
      expect(
        control.setCalls.every((call) => call.property === 'exposure'),
      ).toBe(true);
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.brightness.value).toBe(brightnessBefore);
      expect(control.values.brightness.mode).toBe('manual');
      expect(control.values.gain.value).toBe(gainBefore);
      expect(control.values.gain.mode).toBe('manual');
      expect(control.values.focus).toMatchObject({
        value: focusBefore,
        mode: 'manual',
      });
      control.setCalls.length = 0;
      await (
        imaging as unknown as {
          applyExposureAdjustment(
            metrics: Record<string, number>,
            direction: 'too-dark',
            background: boolean,
          ): Promise<boolean>;
        }
      ).applyExposureAdjustment(
        {
          mean: 20,
          stddev: 5,
          brightRatio: 0.1,
          darkRatio: 0.8,
          p95: 30,
          p99: 50,
          overExposedRatio: 0,
          underExposedRatio: 0.8,
          hiTileRatio: 0,
          hiComponentCount: 0,
          hiComponentLargestShare: 0,
        },
        'too-dark',
        true,
      );
      expect(
        control.setCalls.every((call) => call.property === 'exposure'),
      ).toBe(true);
      expect(control.values.focus).toMatchObject({
        value: focusBefore,
        mode: 'manual',
      });
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.brightness.value).toBe(brightnessBefore);
      expect(control.values.gain.value).toBe(gainBefore);

      await imaging.releaseForCorrection();
      expect(imaging.status().state).toBe('released');
      expect(control.values.focus.mode).toBe('auto');
      expect(control.values.exposure.mode).toBe('auto');
      expect(control.values.brightness.mode).toBe('manual');
      expect(control.values.contrast.mode).toBe('manual');
      expect(control.values.whiteBalance.mode).toBe('auto');
      expect(control.values.gain.mode).toBe('manual');

      currentJpeg = jpeg;
      const retuned = await imaging.calibrate();
      expect(retuned.state).toBe('ready');
      expect(control.values.focus.mode).toBe('manual');
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.brightness.mode).toBe('manual');
      expect(control.values.contrast.mode).toBe('manual');
      expect(control.values.whiteBalance.mode).toBe('manual');
      expect(control.values.gain.mode).toBe('manual');
      expect(
        (imaging as unknown as { monitor?: unknown }).monitor,
      ).toBeDefined();
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('calibrates an AVFoundation-style camera without Windows tone controls', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const jpeg = await calibrationPattern();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg,
      }),
    };
    const control = new FakeCameraControl();
    control.values = {
      focus: {
        property: 'focus',
        value: 0.35,
        mode: 'auto',
        min: 0,
        max: 1,
        step: 0.01,
        default: 0.35,
        supportsAuto: true,
        supportsManual: true,
      },
      exposure: {
        property: 'exposure',
        value: -6,
        mode: 'auto',
        min: -12,
        max: -1,
        step: 1,
        default: -6,
        supportsAuto: true,
        supportsManual: true,
      },
      gain: {
        property: 'gain',
        value: 100,
        mode: 'auto',
        min: 100,
        max: 1600,
        step: 1,
        default: 100,
        supportsAuto: true,
        supportsManual: true,
      },
      whiteBalance: {
        property: 'whiteBalance',
        value: 5_000,
        mode: 'auto',
        min: 2_000,
        max: 10_000,
        step: 100,
        default: 5_000,
        supportsAuto: true,
        supportsManual: true,
      },
      brightness: {
        property: 'brightness',
        value: 0,
        mode: 'auto',
        min: 0,
        max: 0,
        step: 1,
        default: 0,
        supportsAuto: false,
        supportsManual: false,
      },
      contrast: {
        property: 'contrast',
        value: 0,
        mode: 'auto',
        min: 0,
        max: 0,
        step: 1,
        default: 0,
        supportsAuto: false,
        supportsManual: false,
      },
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'macOS Camera', backend: 'avfoundation' },
      stream as never,
      directory,
      control,
    );
    imaging.registerScreen('screen', () => correction);
    try {
      const status = await imaging.calibrate();
      expect(status.state).toBe('ready');
      expect(control.values.focus.mode).toBe('manual');
      expect(control.values.exposure.mode).toBe('manual');
      expect(control.values.whiteBalance.mode).toBe('manual');
      expect(
        control.setCalls.some(
          (call) =>
            call.property === 'brightness' || call.property === 'contrast',
        ),
      ).toBe(false);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('invalidates a persisted v5 profile with clipped white balance', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screenId = 'screen';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([screenId, correction]))
      .digest('hex');
    await writeFile(
      cameraImagingFile(directory, control.deviceId),
      JSON.stringify({
        version: 5,
        cameraId: control.deviceId,
        rois: [{ screenId, fingerprint }],
        focus: { value: 45, score: 1 },
        exposure: { value: -8 },
        whiteBalance: { value: 2000 },
        brightness: { value: 120 },
        contrast: { value: 160 },
        calibratedAt: new Date().toISOString(),
      }),
    );
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    try {
      await imaging.load();
      imaging.registerScreen(screenId, () => correction);
      await imaging.resumeStored();
      expect(imaging.status().state).toBe('idle');
      expect(control.setCalls).toEqual([]);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rebinds a manual perspective while keeping camera imaging locked', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 12, y: 18 },
        topRight: { x: 388, y: 18 },
        bottomRight: { x: 388, y: 782 },
        bottomLeft: { x: 12, y: 782 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screenId = 'screen';
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const stored = {
      version: 7 as const,
      cameraId: control.deviceId,
      screens: [
        {
          screenId,
          fingerprint: 'old-perspective',
          focus: { value: 45, score: 1 },
          exposure: { value: -8 },
          calibratedAt: new Date().toISOString(),
        },
      ],
      calibratedAt: new Date().toISOString(),
    };
    Object.assign(imaging as unknown as Record<string, unknown>, {
      stored,
      statusValue: { state: 'ready', focus: 45, exposure: -8 },
    });
    try {
      await imaging.rebindPerspective(screenId, correction);

      expect(imaging.status()).toMatchObject({ state: 'ready', focus: 45 });
      expect(control.setCalls).toEqual([]);
      const persisted = JSON.parse(
        await readFile(cameraImagingFile(directory, control.deviceId), 'utf8'),
      ) as typeof stored;
      expect(persisted.screens[0]?.fingerprint).toBe(
        createHash('sha256')
          .update(JSON.stringify([screenId, correction]))
          .digest('hex'),
      );
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('restores the full camera profile and releases it to the original modes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screenId = 'screen';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([screenId, correction]))
      .digest('hex');
    const file = cameraImagingFile(directory, control.deviceId);
    await writeFile(
      file,
      JSON.stringify({
        version: 7,
        cameraId: control.deviceId,
        screens: [
          {
            screenId,
            fingerprint,
            focus: { value: 45, score: 1 },
            exposure: { value: -8 },
            exposureReference: {
              mode: 'grayscale-ramp',
              confidence: 0.95,
              contaminationRatio: 0,
              validToneLevels: 7,
            },
            gain: { value: 16 },
            whiteBalance: { value: 4800 },
            brightness: { value: 132 },
            contrast: { value: 136 },
            calibratedAt: new Date().toISOString(),
          },
        ],
        original: {
          focus: { value: 100, mode: 'auto' },
          exposure: { value: -5, mode: 'auto' },
          gain: { value: 0, mode: 'manual' },
          whiteBalance: { value: 4000, mode: 'auto' },
          brightness: { value: 128, mode: 'manual' },
          contrast: { value: 128, mode: 'manual' },
        },
        calibratedAt: new Date().toISOString(),
      }),
    );
    const stream = {
      getInfo: () => ({ state: 'running', fps: 30 }),
      getFrame: async () => ({ jpeg: Buffer.alloc(0) }),
    };
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    try {
      await imaging.load();
      imaging.registerScreen(screenId, () => correction);
      await imaging.resumeStored();
      expect(control.values).toMatchObject({
        focus: { value: 45, mode: 'manual' },
        exposure: { value: -8, mode: 'manual' },
        gain: { value: 16, mode: 'manual' },
        whiteBalance: { value: 4800, mode: 'manual' },
        brightness: { value: 132, mode: 'manual' },
        contrast: { value: 136, mode: 'manual' },
      });

      await imaging.releaseForCorrection();
      expect(control.values).toMatchObject({
        focus: { value: 100, mode: 'auto' },
        exposure: { value: -5, mode: 'auto' },
        gain: { value: 0, mode: 'manual' },
        whiteBalance: { value: 4000, mode: 'auto' },
        brightness: { value: 128, mode: 'manual' },
        contrast: { value: 128, mode: 'manual' },
      });
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires recalibration for an old v7 exposure without reflected-reference evidence', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const screenId = 'screen';
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([screenId, correction]))
      .digest('hex');
    await writeFile(
      cameraImagingFile(directory, control.deviceId),
      JSON.stringify({
        version: 7,
        cameraId: control.deviceId,
        screens: [
          {
            screenId,
            fingerprint,
            focus: { value: 45, score: 1 },
            exposure: { value: -8 },
            calibratedAt: new Date().toISOString(),
          },
        ],
        calibratedAt: new Date().toISOString(),
      }),
    );
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    try {
      await imaging.load();
      imaging.registerScreen(screenId, () => correction);
      await imaging.resumeStored();
      expect(imaging.status(screenId)).toMatchObject({
        state: 'unconfigured',
        message: 'Calibrate camera imaging for this screen',
      });
      expect(control.setCalls).toEqual([]);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('raises gain only after the frame-safe exposure range cannot reach target', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.gain = {
      property: 'gain',
      value: 100,
      mode: 'manual',
      min: 100,
      max: 1600,
      step: 1,
      default: 100,
      supportsAuto: false,
      supportsManual: true,
    };
    control.values.exposure = {
      ...control.values.exposure,
      value: -8,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const controller = imaging as unknown as {
      calibrationExposureForScreens(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{
        screenReadings: Array<{
          screenId: string;
          metrics: Record<string, number>;
          assessment: {
            mode: 'grayscale-ramp';
            score: number;
            direction?: 'too-bright' | 'too-dark';
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
            white: number;
            black: number;
            warnings: string[];
          };
        }>;
      }>;
      optimizeExposureAndGain(
        screens: Array<{ screenId: string; correction: CameraCorrection }>,
      ): Promise<{ value: number; gain?: number }>;
    };
    controller.calibrationExposureForScreens = async (screens) => {
      const mean = Math.min(
        254,
        5 +
          (control.values.exposure.value + 11) * 3 +
          (control.values.gain.value - 100) * 0.6,
      );
      return {
        screenReadings: screens.map(({ screenId }) => ({
          screenId,
          metrics: {
            mean,
            stddev: 8,
            brightRatio: 0.8,
            darkRatio: 0.05,
            p95: Math.min(255, mean + 10),
            p99: Math.min(255, mean + 20),
            overExposedRatio: Math.max(0, (mean - 245) / 20),
            underExposedRatio: Math.max(0, (175 - mean) / 175),
            hiTileRatio: 0,
            hiComponentCount: 0,
            hiComponentLargestShare: 0,
          },
          assessment: {
            mode: 'grayscale-ramp',
            score: Math.abs(mean - 205) / 205,
            ...(mean > 238
              ? { direction: 'too-bright' as const }
              : mean < 155
                ? { direction: 'too-dark' as const }
                : {}),
            confidence: 1,
            contaminationRatio: 0,
            validToneLevels: 7,
            white: mean,
            black: 24,
            warnings: [],
          },
        })),
      };
    };
    try {
      const result = await controller.optimizeExposureAndGain([
        { screenId: 'screen', correction },
      ]);
      expect(result.value).toBe(-5);
      expect(result.gain).toBeGreaterThan(100);
      expect(control.values.exposure).toMatchObject({
        value: -5,
        mode: 'manual',
      });
      expect(control.values.gain.mode).toBe('manual');
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('applies the service exposure direction within the safe exposure window', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -2,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const brightMetrics = {
      mean: 245,
      stddev: 5,
      brightRatio: 1,
      darkRatio: 0,
      p95: 254,
      p99: 254,
      overExposedRatio: 0.95,
      underExposedRatio: 0,
      hiTileRatio: 0.8,
      hiComponentCount: 1,
      hiComponentLargestShare: 0.9,
    };
    const darkMetrics = {
      ...brightMetrics,
      mean: 20,
      brightRatio: 0.1,
      darkRatio: 0.8,
      p95: 30,
      p99: 50,
      overExposedRatio: 0,
      underExposedRatio: 0.8,
      hiTileRatio: 0,
    };
    const controller = imaging as unknown as {
      applyExposureAdjustment(
        metrics: Record<string, number>,
        direction: 'too-bright' | 'too-dark',
        background: boolean,
      ): Promise<boolean>;
    };
    try {
      expect(
        await controller.applyExposureAdjustment(
          brightMetrics,
          'too-bright',
          true,
        ),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-8);
      expect(control.values.focus.mode).toBe('auto');
      expect(control.values.brightness.value).toBe(128);
      expect(control.values.gain.value).toBe(0);

      control.setCalls.length = 0;
      expect(
        await controller.applyExposureAdjustment(darkMetrics, 'too-dark', true),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-6);
      expect(
        control.setCalls.every((call) => call.property === 'exposure'),
      ).toBe(true);
      expect(control.values.brightness.value).toBe(128);
      expect(control.values.gain.value).toBe(0);

      control.values.exposure = {
        ...control.values.exposure,
        value: -10,
        mode: 'manual',
      };
      expect(
        await controller.applyExposureAdjustment(
          brightMetrics,
          'too-bright',
          true,
        ),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-11);

      control.values.exposure = {
        ...control.values.exposure,
        value: -2,
        mode: 'manual',
      };
      expect(
        await controller.applyExposureAdjustment(darkMetrics, 'too-dark', true),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-5);

      control.values.exposure = {
        ...control.values.exposure,
        value: -5,
        mode: 'manual',
      };
      expect(
        await controller.applyExposureAdjustment(darkMetrics, 'too-dark', true),
      ).toBe(false);
      expect(control.values.exposure.value).toBe(-5);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('raises exposure for a dark capture ROI that is not classified as extreme', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -6,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({ state: 'running', fps: 30 }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const dark = {
      mean: 64,
      stddev: 14,
      brightRatio: 0.999,
      darkRatio: 0.0068,
      p95: 94,
      p99: 101,
      overExposedRatio: 0,
      underExposedRatio: 0,
      hiTileRatio: 0,
      hiComponentCount: 0,
      hiComponentLargestShare: 0,
    };
    const target = {
      ...dark,
      mean: 150,
      p95: 180,
      p99: 200,
    };
    expect(classifyExposureExtreme(dark)).toBeUndefined();
    const controller = imaging as unknown as {
      applied: boolean;
      currentExposureReading(): Promise<{
        selected: typeof dark;
        updatedAt: number;
      }>;
    };
    controller.applied = true;
    let readings = 0;
    controller.currentExposureReading = async () => {
      readings++;
      return {
        selected: control.values.exposure.value >= -3 ? target : dark,
        updatedAt: Date.now(),
      };
    };
    try {
      await imaging.beforeCapture();
      expect(readings).toBeGreaterThanOrEqual(3);
      expect(control.values.exposure.value).toBe(-3);
      expect(control.values.gain.value).toBe(0);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('persists exposure recovered from the real screen content', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -8,
      mode: 'manual',
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const dark = {
      mean: 48,
      stddev: 12,
      brightRatio: 0.25,
      darkRatio: 0.7,
      p95: 59,
      p99: 62,
      overExposedRatio: 0,
      underExposedRatio: 0.8,
      hiTileRatio: 0,
      hiComponentCount: 0,
      hiComponentLargestShare: 0,
    };
    const target = {
      ...dark,
      mean: 110,
      brightRatio: 0.9,
      darkRatio: 0.1,
      p95: 160,
      p99: 190,
      underExposedRatio: 0,
    };
    const controller = imaging as unknown as {
      activeScreenId: string;
      applied: boolean;
      stored: {
        version: 7;
        cameraId: string;
        screens: Array<{
          screenId: string;
          fingerprint: string;
          exposure: { value: number };
          exposureReference: {
            mode: 'grayscale-ramp';
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
          };
          calibratedAt: string;
        }>;
        calibratedAt: string;
      };
      currentExposureReading(): Promise<{
        selected: typeof dark;
        updatedAt: number;
      }>;
    };
    controller.activeScreenId = 'screen';
    controller.applied = true;
    controller.stored = {
      version: 7,
      cameraId: 'camera',
      screens: [
        {
          screenId: 'screen',
          fingerprint: 'fingerprint',
          exposure: { value: -8 },
          exposureReference: {
            mode: 'grayscale-ramp',
            confidence: 1,
            contaminationRatio: 0,
            validToneLevels: 7,
          },
          calibratedAt: new Date().toISOString(),
        },
      ],
      calibratedAt: new Date().toISOString(),
    };
    controller.currentExposureReading = async () => ({
      selected: control.values.exposure.value === -8 ? dark : target,
      updatedAt: Date.now(),
    });
    try {
      await imaging.refreshContentExposure('screen');
      expect(control.values.exposure.value).toBe(-7);
      const stored = JSON.parse(
        await readFile(cameraImagingFile(directory, 'camera'), 'utf8'),
      ) as { screens: Array<{ exposure: { value: number } }> };
      expect(stored.screens[0]?.exposure.value).toBe(-7);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('keeps the capture exposure as the next capture baseline', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -5,
      mode: 'manual',
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const bright = {
      mean: 250,
      stddev: 3,
      brightRatio: 1,
      darkRatio: 0,
      p95: 255,
      p99: 255,
      overExposedRatio: 1,
      underExposedRatio: 0,
      hiTileRatio: 1,
      hiComponentCount: 1,
      hiComponentLargestShare: 1,
    };
    const target = {
      ...bright,
      mean: 150,
      p95: 180,
      p99: 200,
      overExposedRatio: 0,
      hiTileRatio: 0,
    };
    const controller = imaging as unknown as {
      activeScreenId: string;
      applied: boolean;
      stored: {
        version: 7;
        cameraId: string;
        screens: Array<{
          screenId: string;
          fingerprint: string;
          exposure: { value: number };
          calibratedAt: string;
        }>;
        calibratedAt: string;
      };
      currentExposureReading(): Promise<{
        selected: typeof bright;
        updatedAt: number;
      }>;
    };
    controller.activeScreenId = 'screen';
    controller.applied = true;
    controller.stored = {
      version: 7,
      cameraId: 'camera',
      screens: [
        {
          screenId: 'screen',
          fingerprint: 'fingerprint',
          exposure: { value: -5 },
          calibratedAt: new Date().toISOString(),
        },
      ],
      calibratedAt: new Date().toISOString(),
    };
    controller.currentExposureReading = async () => ({
      selected: control.values.exposure.value === -5 ? bright : target,
      updatedAt: Date.now(),
    });
    try {
      await imaging.beforeCapture();
      expect(control.values.exposure.value).toBe(-8);
      const stored = JSON.parse(
        await readFile(cameraImagingFile(directory, 'camera'), 'utf8'),
      ) as { screens: Array<{ exposure: { value: number } }> };
      expect(stored.screens[0]?.exposure.value).toBe(-8);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('converges capture exposure from the current frame without scanning', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -5,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const bright = {
      mean: 250,
      stddev: 3,
      brightRatio: 1,
      darkRatio: 0,
      p95: 255,
      p99: 255,
      overExposedRatio: 1,
      underExposedRatio: 0,
      hiTileRatio: 1,
      hiComponentCount: 1,
      hiComponentLargestShare: 1,
    };
    const target = {
      ...bright,
      mean: 150,
      p95: 180,
      p99: 200,
      overExposedRatio: 0,
      hiTileRatio: 0,
    };
    const controller = imaging as unknown as {
      applied: boolean;
      currentExposureReading(): Promise<{
        selected: typeof bright;
        updatedAt: number;
      }>;
    };
    controller.applied = true;
    controller.currentExposureReading = async () => ({
      selected: control.values.exposure.value === -5 ? bright : target,
      updatedAt: Date.now(),
    });
    try {
      await imaging.beforeCapture();
      expect(control.values.exposure.value).toBe(-8);
      expect(
        control.setCalls.filter((call) => call.property === 'exposure'),
      ).toHaveLength(1);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('runs capture exposure when the same screen profile is no longer applied', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    const internal = imaging as unknown as {
      activeScreenId?: string;
      applied: boolean;
      controls?: FakeCameraControl;
      activateScreenUnlocked(screenId: string): Promise<void>;
      ensureExposureForCapture(): Promise<void>;
    };
    internal.activeScreenId = 'screen';
    internal.applied = false;
    internal.controls = control;
    const activate = rstest
      .spyOn(internal, 'activateScreenUnlocked')
      .mockResolvedValue(undefined);
    const captureExposure = rstest
      .spyOn(internal, 'ensureExposureForCapture')
      .mockResolvedValue(undefined);
    try {
      await imaging.beforeCapture('screen');
      expect(activate).toHaveBeenCalledWith('screen');
      expect(captureExposure).toHaveBeenCalledOnce();
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('restores the locked exposure even when a reduced-exposure capture fails', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -5,
      mode: 'manual',
    };
    const stream = { getInfo: () => ({ fps: 30 }) };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const controller = imaging as unknown as { applied: boolean };
    controller.applied = true;
    try {
      await expect(
        imaging.withReducedVisibilityExposure(async (exposure) => {
          expect(exposure.previous).toBe(-5);
          expect(exposure.reduced).toBeLessThan(-5);
          expect(control.values.exposure.value).toBe(exposure.reduced);
          throw new Error('capture failed');
        }),
      ).rejects.toThrow('capture failed');
      expect(control.values.exposure).toMatchObject({
        value: -5,
        mode: 'manual',
      });
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps background exposure changes limited to extreme samples', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -6,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 30,
        frameId: 1,
        hasFrame: true,
        actualFps: 30,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    const metrics = {
      mean: 181,
      stddev: 20,
      brightRatio: 0.8,
      darkRatio: 0.05,
      p95: 239,
      p99: 240,
      overExposedRatio: 0.1,
      underExposedRatio: 0,
      hiTileRatio: 0.23,
      hiComponentCount: 3,
      hiComponentLargestShare: 0.7,
    };
    const controller = imaging as unknown as {
      applied: boolean;
      lastAdjustAt: number;
      lastSampleAt: number;
      currentExposureReading(): Promise<{
        selected: typeof metrics;
        updatedAt: number;
      }>;
      monitorExposure(): Promise<void>;
    };
    controller.applied = true;
    controller.currentExposureReading = async () => ({
      selected: metrics,
      updatedAt: Date.now(),
    });
    control.setCalls.length = 0;
    try {
      controller.lastSampleAt = 0;
      controller.lastAdjustAt = 0;
      await controller.monitorExposure();
      controller.lastSampleAt = 0;
      controller.lastAdjustAt = 0;
      await controller.monitorExposure();
      expect(control.values.exposure.value).toBe(-6);
      expect(control.setCalls).toHaveLength(0);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the hardware exposure range open and follows the frame budget', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -5,
      mode: 'manual',
    };
    const stream = {
      getInfo: () => ({
        state: 'running',
        width: 400,
        height: 800,
        fps: 10,
        frameId: 1,
        hasFrame: true,
        actualFps: 10,
      }),
      getFrame: async () => ({
        id: 1,
        capturedAt: Date.now(),
        jpeg: Buffer.alloc(0),
      }),
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      stream as never,
      directory,
      control,
    );
    try {
      expect(
        await (
          imaging as unknown as {
            applyExposureAdjustment(
              metrics: Record<string, number>,
              direction: 'too-dark',
              background: boolean,
            ): Promise<boolean>;
          }
        ).applyExposureAdjustment(
          {
            mean: 50,
            stddev: 10,
            brightRatio: 0.2,
            darkRatio: 0.6,
            p95: 90,
            p99: 110,
            overExposedRatio: 0,
            underExposedRatio: 0.3,
            hiTileRatio: 0,
            hiComponentCount: 0,
            hiComponentLargestShare: 0,
          },
          'too-dark',
          true,
        ),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-4);
      expect(control.values.focus.mode).toBe('auto');
      expect(control.values.brightness.value).toBe(128);
      expect(control.values.gain.value).toBe(0);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('allows still capture to use the full hardware exposure range', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    control.values.exposure = {
      ...control.values.exposure,
      value: -5,
      mode: 'manual',
    };
    const imaging = new CameraImagingController(
      { id: 'camera', name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    Object.assign(imaging as unknown as Record<string, unknown>, {
      controls: control,
    });
    const internal = imaging as unknown as {
      applyExposureAdjustment(
        metrics: Record<string, number>,
        direction: 'too-dark',
        background: boolean,
      ): Promise<boolean>;
    };
    try {
      expect(
        await internal.applyExposureAdjustment(
          {
            mean: 10,
            stddev: 5,
            brightRatio: 0,
            darkRatio: 0.9,
            p95: 25,
            p99: 30,
            overExposedRatio: 0,
            underExposedRatio: 0.7,
            hiTileRatio: 0,
            hiComponentCount: 0,
            hiComponentLargestShare: 0,
          },
          'too-dark',
          false,
        ),
      ).toBe(true);
      expect(control.values.exposure.value).toBe(-2);
      expect(control.values.gain.value).toBe(0);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('saves independent screen profiles during one shared calibration', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    imaging.registerScreen('left', () => correction);
    imaging.registerScreen('right', () => correction);
    Object.assign(imaging as unknown as Record<string, unknown>, {
      preset: async () => ({
        exposure: control.values.exposure,
        focus: control.values.focus,
      }),
      optimizeExposureForScreens: async () =>
        new Map([
          [
            'left',
            {
              exposure: -8,
              score: 0.1,
              gain: 0,
              assessment: {
                mode: 'grayscale-ramp' as const,
                score: 0.1,
                confidence: 1,
                contaminationRatio: 0,
                validToneLevels: 7,
                white: 205,
                black: 24,
                warnings: [],
              },
            },
          ],
          [
            'right',
            {
              exposure: -4,
              score: 0.2,
              gain: 0,
              assessment: {
                mode: 'grayscale-ramp' as const,
                score: 0.2,
                confidence: 1,
                contaminationRatio: 0,
                validToneLevels: 7,
                white: 205,
                black: 24,
                warnings: [],
              },
            },
          ],
        ]),
      tuneToneForScreens: async () =>
        new Map([
          [
            'left',
            {
              brightness: 124,
              contrast: 132,
              score: 0.1,
              monotonic: true,
            },
          ],
          [
            'right',
            {
              brightness: 136,
              contrast: 120,
              score: 0.2,
              monotonic: true,
            },
          ],
        ]),
      searchWhiteBalanceForScreens: async () =>
        new Map([
          ['left', 4_800],
          ['right', 5_200],
        ]),
      searchFocusForScreens: async () =>
        new Map([
          [
            'left',
            { value: 100, score: 2, min: 0, max: 250, source: 'auto' as const },
          ],
          [
            'right',
            {
              value: 180,
              score: 3,
              min: 0,
              max: 250,
              source: 'manual' as const,
            },
          ],
        ]),
    });
    try {
      await imaging.calibrateScreens(['left', 'right']);
      const stored = JSON.parse(
        await readFile(cameraImagingFile(directory, control.deviceId), 'utf8'),
      ) as {
        screens: Array<{
          screenId: string;
          focus: { value: number };
          exposure: { value: number };
          exposureReference: {
            mode: string;
            confidence: number;
            contaminationRatio: number;
            validToneLevels: number;
          };
        }>;
      };
      expect(stored.screens).toHaveLength(2);
      expect(
        stored.screens.find((screen) => screen.screenId === 'left'),
      ).toMatchObject({
        focus: { value: 100 },
        exposure: { value: -8 },
        exposureReference: {
          mode: 'grayscale-ramp',
          confidence: 1,
          contaminationRatio: 0,
          validToneLevels: 7,
        },
      });
      expect(
        stored.screens.find((screen) => screen.screenId === 'right'),
      ).toMatchObject({
        focus: { value: 180 },
        exposure: { value: -4 },
        exposureReference: {
          mode: 'grayscale-ramp',
          confidence: 1,
          contaminationRatio: 0,
          validToneLevels: 7,
        },
      });

      await imaging.activateScreen('left');
      expect(control.values.focus).toMatchObject({
        value: 100,
        mode: 'manual',
      });
      await imaging.activateScreen('right');
      expect(control.values.focus).toMatchObject({
        value: 180,
        mode: 'manual',
      });
      expect(control.values.exposure).toMatchObject({
        value: -4,
        mode: 'manual',
      });
      expect(imaging.status('right')).toMatchObject({
        state: 'ready',
        screenId: 'right',
        active: true,
      });

      await imaging.clearScreenBinding('right');
      expect(imaging.status('left').state).toBe('ready');
      expect(imaging.status('right').state).toBe('unconfigured');
      const cleared = JSON.parse(
        await readFile(cameraImagingFile(directory, control.deviceId), 'utf8'),
      ) as { screens: Array<{ screenId: string }> };
      expect(cleared.screens.map((screen) => screen.screenId)).toEqual([
        'left',
      ]);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires recalibration for a shared legacy multi-screen profile', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'camera-imaging-'));
    const control = new FakeCameraControl();
    const correction: CameraCorrection = {
      points: {
        topLeft: { x: 0, y: 0 },
        topRight: { x: 399, y: 0 },
        bottomRight: { x: 399, y: 799 },
        bottomLeft: { x: 0, y: 799 },
      },
      sourceWidth: 400,
      sourceHeight: 800,
      rotation: 0,
    };
    await writeFile(
      cameraImagingFile(directory, control.deviceId),
      JSON.stringify({
        version: 6,
        cameraId: control.deviceId,
        rois: [
          {
            screenId: 'left',
            fingerprint: createHash('sha256')
              .update(JSON.stringify(['left', correction]))
              .digest('hex'),
          },
          {
            screenId: 'right',
            fingerprint: createHash('sha256')
              .update(JSON.stringify(['right', correction]))
              .digest('hex'),
          },
        ],
        focus: { value: 100, score: 1 },
        exposure: { value: -6 },
        calibratedAt: new Date().toISOString(),
      }),
    );
    const imaging = new CameraImagingController(
      { id: control.deviceId, name: 'Camera', backend: 'dshow' },
      { getInfo: () => ({ state: 'running', fps: 30 }) } as never,
      directory,
      control,
    );
    imaging.registerScreen('left', () => correction);
    imaging.registerScreen('right', () => correction);
    try {
      await imaging.load();
      expect(imaging.status('left').state).toBe('unconfigured');
      expect(imaging.status('right').state).toBe('unconfigured');
      expect(control.setCalls).toEqual([]);
    } finally {
      await imaging.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
