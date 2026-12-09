import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, rstest, test } from '@rstest/core';
import sharp from 'sharp';
import { DeviceConfigStore } from '../dist/hardware/config/store.js';
import { HIDInputSession } from '../dist/hardware/input/session.js';
import * as detector from '../dist/hardware/pointer/detector.js' with {
  rstest: 'importActual',
};
import {
  type PointerTurn,
  screenDeltaToPointer,
} from '../dist/hardware/pointer/mapping.js';
import {
  planRelativeDrag,
  planRelativePath,
  predictMovement,
} from '../dist/hardware/pointer/motion-model.js';
import {
  compatibleMotionProfile,
  motionBinding,
} from '../dist/hardware/pointer/motion-profile.js';
import type {
  DeviceConfig,
  Point,
  ScreenFrame,
} from '../dist/hardware/types.js';
import { curveModel, physicalMovement } from './fixtures/pointer-model.js';

// Simulate only image detection; calibration still sends probes, waits for
// stable positions, fits a model and validates it using the measured motion.
const measuredPositions = new WeakMap<ScreenFrame, Point>();
rstest.mock('../dist/hardware/pointer/detector.js', () => {
  return {
    ...detector,
    scorePointerPositions: async (
      before: ScreenFrame,
      after: ScreenFrame,
      positions: Point[],
    ) => {
      const end = measuredPositions.get(after);
      if (!end) return detector.scorePointerPositions(before, after, positions);
      return positions.map(({ x, y }) =>
        Math.hypot(
          x * (after.width - 1) - end.x,
          y * (after.height - 1) - end.y,
        ) < 2
          ? { mean: 80, fraction: 0.8 }
          : { mean: 0, fraction: 0 },
      );
    },
    detectPointerChanges: async (before: ScreenFrame, after: ScreenFrame) => {
      const start = measuredPositions.get(before);
      const end = measuredPositions.get(after);
      if (!start || !end) return detector.detectPointerChanges(before, after);
      if (start.x === end.x && start.y === end.y) return [];
      return [start, end].map(({ x, y }) => ({
        x,
        y,
        area: 530,
        strength: 180,
        bounds: { left: x - 13, top: y - 13, right: x + 13, bottom: y + 13 },
      }));
    },
  };
});

const linear = curveModel({ a: 1, b: 0 }, { a: 1, b: 0 });
function displacement(reports: Point[], model = linear, turn: PointerTurn = 0) {
  return reports.reduce(
    (sum, report) => {
      const raw = screenDeltaToPointer(report, ((4 - turn) % 4) as PointerTurn);
      const d = predictMovement(model, raw);
      return { x: sum.x + d.x, y: sum.y + d.y };
    },
    { x: 0, y: 0 },
  );
}

test('an out-of-range ideal still advances, rather than selecting zero', () => {
  const plan = planRelativeDrag(
    { x: 0, y: 0 },
    { x: 140, y: 0 },
    300,
    linear,
    0,
  );
  assert.ok(plan.reports[0].x > 0);
  assert.ok(plan.reports.every((p) => Math.hypot(p.x, p.y) <= 8));
  assert.ok(Math.abs(displacement(plan.reports).x - 140) <= 1);
  assert.ok(plan.reports.at(-1)!.x > 0, 'no held stationary tail');
}, 60_000);

test('bounded duration extension preserves distance without increasing step size', () => {
  const plan = planRelativeDrag(
    { x: 0, y: 0 },
    { x: 260, y: 0 },
    300,
    linear,
    0,
  );
  assert.ok(plan.durationMs > 300 && plan.durationMs <= 608);
  assert.ok(Math.abs(displacement(plan.reports).x - 260) <= 1);
  assert.throws(
    () => planRelativeDrag({ x: 0, y: 0 }, { x: 10000, y: 0 }, 300, linear, 0),
    /timing limit/,
  );
}, 60_000);

test('nonlinear diagonal paths and all pointer rotations preserve their endpoints', () => {
  const model = curveModel();
  for (const turn of [0, 1, 2, 3] as const)
    for (const target of [
      { x: 160, y: 210 },
      { x: -160, y: 210 },
      { x: 160, y: -210 },
    ]) {
      const plan = planRelativeDrag({ x: 0, y: 0 }, target, 500, model, turn);
      const end = displacement(plan.reports, model, turn);
      assert.ok(Math.hypot(end.x - target.x, end.y - target.y) <= 1.1);
      assert.ok(plan.reports.every((p) => Math.hypot(p.x, p.y) <= 8));
    }
}, 60_000);

test('ordinary drags ease out while retaining motion at release', () => {
  const plan = planRelativeDrag(
    { x: 0, y: 0 },
    { x: 80, y: 0 },
    500,
    linear,
    0,
  );
  const third = Math.floor(plan.reports.length / 3);
  const first = plan.reports.slice(0, third).reduce((n, p) => n + p.x, 0);
  const last = plan.reports.slice(-third).reduce((n, p) => n + p.x, 0);
  assert.ok(first > last);
  assert.ok(last > first / 2);
  assert.ok(plan.reports.at(-1)!.x > 0);
  assert.throws(
    () => planRelativeDrag({ x: 0, y: 0 }, { x: 0, y: 0 }, 300, linear, 0),
    /different endpoints/,
  );
}, 60_000);

function fastTimers() {
  const real = globalThis.setTimeout;
  rstest
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay: number,
      ...args: unknown[]
    ) => real(callback, Math.min(delay, 1), ...args)) as typeof setTimeout);
}

/** Simulated HID transport, optionally with rendered pointer frames. */
function simulatedPhone(
  config: DeviceConfig,
  model = curveModel(),
  {
    movement,
    renderFrames = false,
  }: {
    movement?: (delta: Point) => Point;
    renderFrames?: boolean;
  } = {},
) {
  let point = { x: 350, y: 650 };
  let sequence = 0;
  let pressed = 0;
  let dropMovement = false;
  let cancel: AbortController | undefined;
  const probes: Point[] = [];
  const input = new HIDInputSession(
    {
      send: async (_peer: string, report: number, bytes: number[]) => {
        if (report === 2)
          point = {
            x: ((bytes[1] + bytes[2] * 256) / 32767) * 799,
            y: ((bytes[3] + bytes[4] * 256) / 32767) * 1199,
          };
        return true;
      },
    } as unknown as ConstructorParameters<typeof HIDInputSession>[0],
    'peer-a',
  );
  Object.assign(input, {
    mapping: { width: 800, height: 1200, turn: 0 },
    moveTo: async (p: Point) => {
      point = { ...p };
    },
    relative: async (delta: Point, buttons = 0) => {
      if (buttons) pressed++;
      else probes.push(delta);
      const d =
        movement?.(delta) ??
        (Math.hypot(delta.x, delta.y) > 8
          ? delta
          : physicalMovement(model, delta));
      if (!dropMovement)
        point = {
          x: Math.min(799, Math.max(0, point.x + d.x)),
          y: Math.min(1199, Math.max(0, point.y + d.y)),
        };
      cancel?.abort();
    },
  });
  const screen = {
    getFrame: async () => {
      const position = { ...point };
      const frame = {
        jpeg: renderFrames
          ? await sharp(
              Buffer.from(
                `<svg width="800" height="1200"><rect width="800" height="1200" fill="white"/><circle cx="${position.x}" cy="${position.y}" r="13" fill="#444"/></svg>`,
              ),
            )
              .png()
              .toBuffer()
          : Buffer.alloc(0),
        width: 800,
        height: 1200,
        sequence: ++sequence,
        receivedAt: Date.now(),
      };
      if (!renderFrames) measuredPositions.set(frame, position);
      return frame;
    },
    close: async () => {},
  };
  let saved = 0;
  input.configureMotion(config, async () => {
    saved++;
  });
  // Keep the calibrated orientation, then exercise the same preparation used by verify().
  const prepare = () => {
    // biome-ignore lint/complexity/useLiteralKeys: Exercise private measurement without native Bluetooth orientation setup.
    return input['prepareMotion'](screen, new AbortController().signal);
  };
  return {
    input,
    screen,
    prepare,
    probes,
    saved: () => saved,
    pressed: () => pressed,
    drop: () => {
      dropMovement = true;
    },
    cancelWith: (c: AbortController) => {
      cancel = c;
    },
  };
}
const phoneConfig = (): DeviceConfig => ({
  id: 'phone-a',
  name: 'Phone',
  bluetoothPeerId: 'peer-a',
  screen: { source: 'usb', deviceId: 'usb-a' },
});

for (const type of ['swipe', 'swipePath'] as const)
  test(`a 5000 ms ${type} can be cancelled after movement and releases the button`, async () => {
    fastTimers();
    const cancel = new AbortController();
    const buttons: number[] = [];
    const input = new HIDInputSession(
      {
        send: async (_peer: string, report: number, bytes: number[]) => {
          if (report === 3) {
            buttons.push(bytes[0]);
            if (bytes[0] && (bytes[1] || bytes[2])) cancel.abort();
          }
        },
        sendBatch: async () => assert.fail('gesture must remain interruptible'),
      } as unknown as ConstructorParameters<typeof HIDInputSession>[0],
      'peer-a',
    );
    Object.assign(input, {
      mapping: { width: 800, height: 1200, turn: 0 },
      motion: linear,
    });
    const { screen } = simulatedPhone(phoneConfig());
    await assert.rejects(
      input.execute(
        type === 'swipePath'
          ? {
              type,
              points: [
                { x: 100, y: 100 },
                { x: 700, y: 100 },
                { x: 700, y: 1000 },
              ],
              durationMs: 5000,
            }
          : {
              type: 'swipe',
              from: { x: 100, y: 100 },
              to: { x: 700, y: 1000 },
              durationMs: 5000,
            },
        screen,
        cancel.signal,
      ),
      { name: 'AbortError' },
    );
    assert.equal(buttons.at(-1), 0);
  });

test('connection measures and persists movement before the first swipe; reconnect reuses saved data without probes', async () => {
  fastTimers();
  const config = phoneConfig();
  const first = simulatedPhone(config, undefined, { renderFrames: true });
  await first.input.verify(first.screen);
  assert.equal(first.pressed(), 0);
  assert.equal(config.pointerMotion!.samples.length, 10);
  assert.equal(config.pointerMotion!.validation.samples.length, 4);
  assert.ok(first.probes.some((d) => Math.abs(d.x) === 2));
  assert.ok(first.probes.some((d) => Math.abs(d.y) === 2));
  const measuredAt = config.pointerMotion!.measuredAt;
  await first.input.execute(
    {
      type: 'swipe',
      from: { x: 200, y: 300 },
      to: { x: 350, y: 450 },
      durationMs: 500,
    },
    first.screen,
  );
  assert.equal(config.pointerMotion!.measuredAt, measuredAt);
  assert.ok(first.pressed() > 0);
  const directory = await mkdtemp(join(tmpdir(), 'ios-motion-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new DeviceConfigStore(directory);
  await store.load();
  await store.save(config);
  const disk = JSON.parse(
    await readFile(join(directory, 'devices.json'), 'utf8'),
  );
  assert.deepEqual(disk.devices[0].pointerMotion, config.pointerMotion);
  const nextStore = new DeviceConfigStore(directory);
  await nextStore.load();
  const restored = nextStore.resolve({ id: config.id });
  const next = simulatedPhone(restored);
  await next.input.verify(next.screen);
  assert.equal(restored.pointerMotion!.measuredAt, measuredAt);
  assert.deepEqual(
    next.probes,
    [],
    'matching reconnect does not move the pointer',
  );
  assert.equal(next.saved(), 0, 'reuse does not rewrite validation timestamps');
}, 60_000);

// Allow for two full calibrations with image processing on CI runners.
test('explicit reconfiguration refits changed pointer sensitivity before any drag', async () => {
  fastTimers();
  const config = phoneConfig();
  await simulatedPhone(config).prepare();
  const old = predictMovement(config.pointerMotion!.model, { x: 8, y: 0 }).x;
  config.pointerMotion = undefined; // The setup checkbox explicitly requests remeasurement.
  const next = simulatedPhone(
    config,
    curveModel({ a: 1.8, b: 0.11 }, { a: 1.7, b: 0.1 }),
  );
  await next.input.verify(next.screen);
  assert.ok(next.probes.some((p) => Math.abs(p.x) === 2));
  assert.ok(
    predictMovement(config.pointerMotion!.model, { x: 8, y: 0 }).x > old + 0.5,
  );
  assert.equal(next.saved(), 1, 'save only the verified replacement');
  assert.equal(next.pressed(), 0);
}, 120_000);

test('failed revalidation clears stale disk data, and cancellation never starts a drag', async () => {
  fastTimers();
  const config = phoneConfig();
  await simulatedPhone(config).prepare();
  const broken = simulatedPhone(config);
  broken.drop();
  await assert.rejects(
    broken.prepare(),
    /Pointer (start position|endpoint) did not settle/,
  );
  assert.equal(config.pointerMotion, undefined);
  assert.equal(broken.saved(), 1);
  assert.equal(broken.pressed(), 0);
  const abort = new AbortController();
  const cancelled = simulatedPhone(phoneConfig());
  cancelled.cancelWith(abort);
  await assert.rejects(
    cancelled.input.execute(
      { type: 'swipe', from: { x: 100, y: 100 }, to: { x: 200, y: 200 } },
      cancelled.screen,
      abort.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(cancelled.pressed(), 0);
  assert.equal(cancelled.saved(), 0);
}, 60_000);

test('a first connection fails if movement cannot be measured, without clicking or saving a profile', async () => {
  fastTimers();
  const config = phoneConfig();
  const phone = simulatedPhone(config);
  phone.drop();
  await assert.rejects(
    phone.input.verify(phone.screen),
    /Pointer (start position|endpoint) did not settle/,
  );
  assert.equal(config.pointerMotion, undefined);
  assert.equal(phone.saved(), 0);
  assert.equal(phone.pressed(), 0);
}, 60_000);

test('cache binding includes source, Bluetooth identity, dimensions, rotation and camera correction', async () => {
  fastTimers();
  const config = phoneConfig();
  await simulatedPhone(config).prepare();
  const geometry = { width: 800, height: 1200, turn: 0 as const };
  const binding = motionBinding(config, geometry);
  assert.ok(compatibleMotionProfile(config.pointerMotion, binding));
  const missingY = structuredClone(config.pointerMotion!);
  missingY.validation.samples.pop();
  assert.equal(compatibleMotionProfile(missingY, binding), false);
  missingY.validation.samples.push(missingY.validation.samples[0]);
  assert.equal(compatibleMotionProfile(missingY, binding), false);
  const unconfirmed = structuredClone(config.pointerMotion!);
  unconfirmed.samples.find(
    (s) => s.delta.x === 2 && s.delta.y === 0,
  )!.repetitions = undefined;
  assert.equal(compatibleMotionProfile(unconfirmed, binding), false);
  for (const other of [
    { ...config, bluetoothPeerId: 'peer-b' },
    { ...config, screen: { source: 'airplay' as const } },
  ])
    assert.notEqual(motionBinding(other, geometry), binding);
  assert.notEqual(motionBinding(config, { ...geometry, width: 801 }), binding);
  assert.notEqual(motionBinding(config, { ...geometry, turn: 1 }), binding);
  const camera = {
    ...config,
    screen: { source: 'camera' as const, cameraId: 'cam' },
    camera: {
      cameraId: 'cam',
      width: 720,
      height: 1280,
      correction: { rotation: 0, points: [{ x: 10, y: 10 }] },
    } as unknown as DeviceConfig['camera'],
  };
  assert.notEqual(
    motionBinding(camera, geometry),
    motionBinding(
      {
        ...camera,
        camera: {
          ...camera.camera!,
          correction: { ...camera.camera!.correction, rotation: 90 },
        },
      },
      geometry,
    ),
  );
  assert.equal(
    compatibleMotionProfile(
      { ...config.pointerMotion!, version: 999 },
      binding,
    ),
    false,
  );
  const bad = {
    ...config.pointerMotion!,
    model: {
      reports: config.pointerMotion!.model.reports.map((point, index) =>
        index === 0
          ? { ...point, displacement: { x: Number.NaN, y: 0 } }
          : point,
      ),
    },
  };
  assert.equal(compatibleMotionProfile(bad, binding), false);
}, 60_000);

test('non-quadratic response from the real AirPlay failure calibrates without extrapolation', async () => {
  fastTimers();
  const response = curveModel();
  for (const point of response.reports) {
    if (point.delta.x === 6 && !point.delta.y)
      point.displacement.x = 52.4154486036839 / 12;
    if (point.delta.y === 6 && !point.delta.x)
      point.displacement.y = 54.150702426564465 / 12;
    if (point.delta.x === 8 && !point.delta.y)
      point.displacement.x = 111.50824181637361 / 16;
    if (point.delta.y === 8 && !point.delta.x)
      point.displacement.y = 101.14728682170545 / 15;
  }
  const config = phoneConfig();
  const phone = simulatedPhone(config, response);
  await phone.prepare();
  assert.ok(config.pointerMotion!.validation.maxRelativeError < 0.08);
  assert.ok(!phone.probes.some((p) => Math.hypot(p.x, p.y) > 8));
  for (const target of [
    { x: 180, y: 240 },
    { x: -90, y: 150 },
  ]) {
    const plan = planRelativeDrag(
      { x: 0, y: 0 },
      target,
      700,
      config.pointerMotion!.model,
      0,
    );
    const actual = plan.reports.reduce(
      (sum, report) => {
        const d = physicalMovement(response, report);
        return { x: sum.x + d.x, y: sum.y + d.y };
      },
      { x: 0, y: 0 },
    );
    assert.ok(Math.hypot(actual.x - target.x, actual.y - target.y) < 3);
  }
}, 60_000);

test('stable validation drift is corrected and checked again before the table is saved', async () => {
  fastTimers();
  const response = curveModel();
  let warmed = false;
  const config = phoneConfig();
  const phone = simulatedPhone(config, response, {
    movement: (delta) => {
      if (Math.abs(delta.x) === 2 && Math.abs(delta.y) === 2) warmed = true;
      const d = physicalMovement(response, delta);
      if (warmed && delta.x === 8 && !delta.y) d.x *= 1.12;
      return d;
    },
  });
  await phone.prepare();
  const measured = predictMovement(config.pointerMotion!.model, {
    x: 8,
    y: 0,
  }).x;
  const expected = physicalMovement(response, { x: 8, y: 0 }).x * 1.12;
  assert.ok(Math.abs(measured - expected) < 0.15);
  assert.ok(config.pointerMotion!.validation.maxRelativeError < 0.08);
  assert.equal(
    phone.saved(),
    1,
    'save only after the corrected table passes new probes',
  );
  assert.equal(phone.pressed(), 0);
}, 60_000);

test('absolute nudges by one raw unit on first call and after relative motion', async () => {
  const sent: { report: number; x: number; y: number }[] = [];
  const input = new HIDInputSession(
    {
      send: async (_peer: string, report: number, bytes: number[]) => {
        if (report === 2)
          sent.push({
            report,
            x: bytes[1] + bytes[2] * 256,
            y: bytes[3] + bytes[4] * 256,
          });
        return true;
      },
    } as unknown as ConstructorParameters<typeof HIDInputSession>[0],
    'peer-a',
  );
  await input.absolute({ x: 0.5, y: 0.5 });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].x, sent[1].x);
  assert.equal(sent[1].x, Math.round(0.5 * 32767));

  await input.absolute({ x: 0.25, y: 0.25 });
  assert.equal(sent.length, 3);

  await input.relative({ x: 4, y: 0 });
  await input.absolute({ x: 0.75, y: 0.75 });
  assert.equal(sent.length, 5);
  assert.notEqual(sent[3].x, sent[4].x);
  assert.equal(sent[4].x, Math.round(0.75 * 32767));
});

test('closed stroke follows bends through unevenly spaced vertices', () => {
  const points = [
    { x: 20, y: 20 },
    { x: 21, y: 20 },
    { x: 60, y: 20 },
    { x: 60, y: 60 },
    { x: 20, y: 60 },
    { x: 20, y: 20 },
  ];
  const { reports } = planRelativePath(points, 640, linear, 1);
  for (const [i, p] of points.slice(2).entries()) {
    const d = displacement(reports.slice(0, (i + 1) * 10), linear, 1);
    assert.ok(Math.hypot(d.x + 20 - p.x, d.y + 20 - p.y) <= 1);
  }
});

test('rejects a reversal that would disappear between reports', () => {
  const points = Array.from({ length: 15 }, (_, i) => ({
    x: 100 + i + (i % 2) * 20,
    y: 100,
  }));
  assert.throws(
    () => planRelativePath(points, 112, linear, 0),
    /Increase duration/,
  );
});

test('a slow path moves immediately and stays pressed through the corner', async () => {
  fastTimers();
  const events: string[] = [];
  const input = new HIDInputSession(
    {
      send: async (_peer: string, report: number, bytes: number[]) => {
        if (report !== 3 || (!bytes[0] && !events.length)) return;
        events.push(!bytes[0] ? 'up' : bytes[1] || bytes[2] ? 'move' : 'hold');
      },
    } as unknown as ConstructorParameters<typeof HIDInputSession>[0],
    'peer-a',
  );
  Object.assign(input, {
    mapping: { width: 800, height: 1200, turn: 0 },
    motion: linear,
  });
  await input.execute(
    {
      type: 'swipePath',
      points: [
        { x: 100, y: 100 },
        { x: 105, y: 100 },
        { x: 105, y: 105 },
      ],
      durationMs: 1000,
    },
    simulatedPhone(phoneConfig()).screen,
  );
  assert.deepEqual(events.slice(0, 2), ['hold', 'move']);
  assert.deepEqual(events.slice(-2), ['move', 'up']);
  assert.equal(events.indexOf('up'), events.length - 1);
});
