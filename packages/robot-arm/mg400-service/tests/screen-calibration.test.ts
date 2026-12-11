import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArmController, type CameraSessionManager } from '@midscene/arm-kit';
import { markerSvg } from '@midscene/arm-kit/internal/camera/calibration-markers';
import { CameraSession } from '@midscene/arm-kit/internal/camera/session';
import { ProfileStore } from '@midscene/arm-kit/internal/runtime/profile-store';
import { TestRobotAdapter } from '@midscene/arm-kit/internal/testkit/test-adapter';
import { calibrationPageMarkers } from '@midscene/robotics-shared/assisted-contracts';
import { markerCaptureRecommended } from '@midscene/robotics-shared/marker-contracts';
import type {
  MarkerCalibrationDetectionResponse,
  TargetDisplaySession,
} from '@midscene/robotics-shared/marker-contracts';
import { RobotVisionError } from '@midscene/robotics-vision/camera/errors';
import { afterEach, expect, it, rstest } from '@rstest/core';
import sharp from 'sharp';
import { PlaygroundDevices } from '../src/server/devices';
import { PhonePairings } from '../src/server/phone-pairings';
import { ScreenCalibration } from '../src/server/screen-calibration';
import { ScreenControl } from '../src/server/screen-control';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture({ screens = true }: { screens?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'screen-bench-test-'));
  const adapter = new TestRobotAdapter();
  const store = new ProfileStore(join(directory, 'profiles.json'));
  const arm = new ArmController({ adapter, profileStore: store });
  await arm.connect();
  let image = Buffer.alloc(0);
  const frame = () => ({ jpeg: image, id: Date.now(), capturedAt: Date.now() });
  const stream = {
    currentFrame: () => (image.length ? frame() : undefined),
    getInfo: () => ({ state: 'running' }),
    getFrame: async () => frame(),
    getOptions: () => ({ width: 1000, height: 900 }),
  };
  const root = new CameraSession(
    { id: 'cam', name: 'Test camera', backend: 'avfoundation' },
    stream as never,
    join(directory, 'cameras'),
  );
  const scoped = new Map<string, CameraSession>();
  const cameras = {
    acquire: async (_id: string, _owner: string, screenId?: string) => {
      if (!screenId) return root;
      let session = scoped.get(screenId);
      if (!session) {
        session = await root.forScreen(screenId);
        scoped.set(screenId, session);
      }
      return session;
    },
    release: async () => {},
    clearPerspective: async (_id: string, screenId?: string) =>
      (screenId ? scoped.get(screenId) : root)?.clearPerspective(),
    releaseAllImaging: async () => {},
    close: async () => {},
  } as unknown as CameraSessionManager;
  const pairings = new PhonePairings(join(directory, 'pairings.json'));
  const devices = new PlaygroundDevices(arm, {
    cameras,
    pairings,
    phoneLinks: (token) => [
      {
        name: 'LAN',
        url: `http://127.0.0.1:5173/phone-calibration?token=${token}`,
      },
    ],
  });
  cleanups.push(async () => {
    await devices.close();
    await arm.close();
    await rm(directory, { recursive: true, force: true });
  });
  const host = await devices.ensureHost('cam');
  await host.configure({
    tool: {
      offsetMm: { x: 0, y: 0, z: 0 },
      contactDirection: { x: 0, y: 0, z: -1 },
    },
    motion: {
      pressDepthMm: 0.5,
      safeHeightMm: 5,
      actionSpeed: { kind: 'ratio', value: 0.1 },
      actionAcceleration: { kind: 'ratio', value: 0.1 },
      contactMs: 30,
      swipeEndpointHoldMs: 30,
      longPressMs: 500,
      dragHoldMs: 80,
      releaseSpeedFactor: 0.4,
      releaseAccelerationFactor: 0.4,
      successorStartLeadMs: 0,
      motionTimeoutMs: 60000,
    },
  });
  const service = devices.markerCalibration;
  // A bench can start without any saved screen, which is the state the phone
  // dialog and the camera-mapping step have to grow from.
  const session = screens
    ? await service.create('cam', ['Screen 1', 'Screen 2'])
    : undefined;
  for (const target of session?.targets ?? [])
    await service.pageAction({
      action: 'create-display',
      visionSessionId: session!.id,
      targetId: target.id,
      visionToken: target.token,
    });
  const link = session
    ? ((await service.pageAction({
        action: 'bind-link',
        visionSessionId: session.id,
        targets: session.targets.map((t) => ({ id: t.id, token: t.token })),
      })) as { path: string })
    : undefined;
  const ticket = link?.path.split('=')[1];
  async function connect(pageKey = randomUUID()) {
    if (!session || !ticket) throw new Error('No marker session in fixture');
    const registered = await service.register({ pageKey, ticket });
    const token = new URL(registered.url, 'http://localhost').searchParams.get(
      'token',
    )!;
    const page = (await service.phoneHost(token))!;
    const targetId = page.saved.targetId!;
    const targetHost = page.host!;
    const pageId = targetHost.service.openPhonePage();
    targetHost.service.receivePhone({
      pageId,
      sequence: 1,
      platform: 'android',
      displayMode: 'fullscreen',
      visible: true,
      markersPainted: true,
      markerRequest: targetHost.service.phoneView().markerRequest,
      layout: {
        revision: 1,
        width: 400,
        height: 800,
        screen: { width: 400, height: 800, devicePixelRatio: 1 },
        markers: calibrationPageMarkers(400, 800).map((m, i) => ({
          ...m,
          code: devices.markerCodes(targetId)[i],
        })),
      },
    });
    return { page, targetHost, pageKey, token, targetId, pageId };
  }
  /** A view without the phone: the markers are no longer readable. */
  async function blankFrame() {
    image = await sharp({
      create: {
        width: 1000,
        height: 900,
        channels: 3,
        background: '#8a8a8a',
      },
    })
      .jpeg()
      .toBuffer();
  }
  async function render(
    missingSecond = false,
    secondOffsetX = 0,
    hideSecondChecks = false,
  ) {
    if (!session) throw new Error('No marker session in fixture');
    const chunks = session.targets
      .map(
        (target, index) =>
          `<g transform="translate(${index * 480 + 30 + (index === 1 ? secondOffsetX : 0)},50)"><rect width="400" height="800" fill="white"/>${calibrationPageMarkers(
            400,
            800,
          )
            .map((m, i) => ({ ...m, code: devices.markerCodes(target.id)[i] }))
            .filter(
              (m) =>
                !missingSecond ||
                index === 0 ||
                (m.purpose === 'fit' && m.x < 200),
            )
            .filter(
              (m) => !hideSecondChecks || index === 0 || m.purpose !== 'check',
            )
            .map((m) =>
              markerSvg(m.code).replace(
                '<svg ',
                `<svg x="${m.x - m.size / 2}" y="${m.y - m.size / 2}" width="${m.size}" height="${m.size}" `,
              ),
            )
            .join('')}</g>`,
      )
      .join('');
    image = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="900"><rect width="100%" height="100%" fill="#999"/>${chunks}</svg>`,
      ),
    )
      .jpeg()
      .toBuffer();
  }
  /** One frame with only the named phones; others are out of focus/absent. */
  async function renderTargets(ids: readonly string[]) {
    if (!session) throw new Error('No marker session in fixture');
    const selected = new Set(ids);
    const chunks = session.targets
      .map((target, index) => ({ target, index }))
      .filter(({ target }) => selected.has(target.id))
      .map(
        ({ target, index }) =>
          `<g transform="translate(${index * 480 + 30},50)"><rect width="400" height="800" fill="white"/>${calibrationPageMarkers(
            400,
            800,
          )
            .map((m, i) => ({ ...m, code: devices.markerCodes(target.id)[i] }))
            .map((m) =>
              markerSvg(m.code).replace(
                '<svg ',
                `<svg x="${m.x - m.size / 2}" y="${m.y - m.size / 2}" width="${m.size}" height="${m.size}" `,
              ),
            )
            .join('')}</g>`,
      )
      .join('');
    image = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="900"><rect width="100%" height="100%" fill="#888"/>${chunks}</svg>`,
      ),
    )
      .jpeg()
      .toBuffer();
    return image;
  }
  return {
    arm,
    adapter,
    store,
    devices,
    directory,
    service,
    session: session!,
    connect,
    render,
    renderTargets,
    blankFrame,
    host,
  };
}
it('binds each phone once, gives it distinct markers and applies all passing perspectives without moving the arm', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  expect(first.targetId).not.toBe(second.targetId);
  expect(f.devices.markerCodes(first.targetId)).not.toEqual(
    f.devices.markerCodes(second.targetId),
  );
  await f.render();
  const result = (await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  })) as MarkerCalibrationDetectionResponse;
  expect(result.session.targets.map((t) => t.state)).toEqual([
    'succeeded',
    'succeeded',
  ]);
  expect(f.store.list().devices).toBeUndefined();
  await f.service.markerAction({
    action: 'apply',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  });
  // A delayed cancellation from Add Screen must keep an applied result.
  await f.service.pageAction({
    action: 'delete-screen',
    cameraId: 'cam',
    id: second.targetId,
    onlyIfEmpty: true,
  });
  expect(
    f.devices.entries.get(first.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(second.targetHost.service.setup().selection?.toolProfileId).toBe(
    first.targetHost.service.setup().selection?.toolProfileId,
  );
  expect(f.adapter.movements).toHaveLength(0);
});
it('completes each phone at its own focus during one sweep', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  const camera = f.devices.entries.get('cam')!.camera;
  const frames = new Map<number, Buffer>();
  frames.set(50, await f.renderTargets([]));
  frames.set(40, await f.renderTargets([first.targetId]));
  frames.set(60, await f.renderTargets([second.targetId]));
  let focus = 50;
  camera.withMarkerImaging = async (capture) =>
    capture({
      autofocus: 50,
      candidates: [50, 40, 60],
      set: async (value) => {
        focus = value;
      },
    });
  camera.rawFrame = async () => frames.get(focus)!;
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };

  const result = (await f.service.markerAction({
    ...command,
    action: 'detect',
  })) as MarkerCalibrationDetectionResponse;

  expect(result.session.targets.map((target) => target.state)).toEqual([
    'succeeded',
    'succeeded',
  ]);
  expect(result.diagnostics?.markerFocusSweep).toMatchObject({
    autofocus: 50,
    steps: [
      { value: 50, targets: [] },
      { value: 40, targets: [first.targetId] },
      { value: 60, targets: [second.targetId] },
    ],
    completed: {
      [first.targetId]: 40,
      [second.targetId]: 60,
    },
  });
  expect(result.frames[first.targetId]).toBeDefined();
  expect(result.frames[second.targetId]).toBeDefined();
  expect(
    await f.service.markerAction({ ...command, action: 'apply' }),
  ).toMatchObject({ mappingErrors: {} });
  expect(
    f.devices.entries.get(first.targetId)!.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)!.camera.getCorrection(),
  ).toBeDefined();
}, 30_000);

it('keeps a recognized phone when another one never becomes readable', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  const camera = f.devices.entries.get('cam')!.camera;
  const frames = new Map<number, Buffer>();
  frames.set(50, await f.renderTargets([]));
  frames.set(40, await f.renderTargets([first.targetId]));
  let focus = 50;
  camera.withMarkerImaging = async (capture) =>
    capture({
      autofocus: 50,
      candidates: [50, 40],
      set: async (value) => {
        focus = value;
      },
    });
  camera.rawFrame = async () => frames.get(focus)!;
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };

  const result = (await f.service.markerAction({
    ...command,
    action: 'detect',
  })) as MarkerCalibrationDetectionResponse;

  expect(result.session.state).toBe('partially-succeeded');
  expect(result.session.targets.map((target) => target.state)).toEqual([
    'succeeded',
    'failed',
  ]);
  expect(
    result.session.targets.find((target) => target.id === second.targetId)
      ?.error,
  ).toContain('No focus produced four readable');
  expect(result.frames[first.targetId]).toBeDefined();
  expect(result.frames[second.targetId]).toBeUndefined();
  expect(
    await f.service.markerAction({ ...command, action: 'apply' }),
  ).toMatchObject({ mappingErrors: {} });
  expect(
    f.devices.entries.get(first.targetId)!.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)!.camera.getCorrection(),
  ).toBeUndefined();
}, 30_000);

it('clears every perspective and mapping for one camera', async () => {
  const f = await fixture();
  const phones = [await f.connect(), await f.connect()];
  await f.render();
  const command = {
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  };
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.service.markerAction({ ...command, action: 'apply' });

  await f.service.pageAction({
    action: 'clear-perspectives',
    cameraId: 'cam',
  });

  for (const phone of phones) {
    expect(
      f.devices.entries.get(phone.targetId)?.camera.getCorrection(),
    ).toBeUndefined();
    expect(phone.targetHost.service.setup().mapping).toBeUndefined();
  }
});
it('clears requested single-camera teaching even when extra camera sessions exist', async () => {
  const f = await fixture();
  const phone = await f.connect();
  const robot = f.store.list().robots[0]!;
  const tool = f.store.list().tools[0]!;
  const pose = {
    positionMm: { x: 100, y: 50, z: 80 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    frame: 'base' as const,
  };
  await f.store.saveInstallationTeaching({
    id: 'mount',
    recordedAt: new Date().toISOString(),
    robotProfileId: robot.id,
    toolProfileId: tool.id,
    cameraId: 'cam',
    robotGeometryRevision: robot.geometryRevision,
    toolGeometryRevision: tool.geometryRevision,
    referencePose: pose,
    poses: { reference: pose },
    corridorConfirmed: true,
  });
  await f.store.saveInstallationTeachingDraft({
    id: 'draft',
    context: 'single-camera-test',
    robotProfileId: robot.id,
    toolProfileId: tool.id,
    screenProfileId: phone.targetId,
    cameraId: 'cam',
    poses: { reference: pose },
  });
  (
    f.devices.cameras as unknown as {
      activeCameraIds: () => string[];
    }
  ).activeCameraIds = () => ['cam', 'side'];

  await f.service.pageAction({
    action: 'clear-perspectives',
    cameraId: 'cam',
    resetInstallationTeaching: true,
  });

  expect(
    f.store.installationTeaching({
      robotProfileId: robot.id,
      toolProfileId: tool.id,
      cameraId: 'cam',
    }),
  ).toBeUndefined();
  expect(f.store.list().installationTeachingDrafts).toEqual([]);
});
it('keeps installation teaching when clearing a dual-camera perspective', async () => {
  const f = await fixture();
  await f.connect();
  const robot = f.store.list().robots[0]!;
  const tool = f.store.list().tools[0]!;
  const pose = {
    positionMm: { x: 100, y: 50, z: 80 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    frame: 'base' as const,
  };
  await f.store.saveInstallationTeaching({
    id: 'mount',
    recordedAt: new Date().toISOString(),
    robotProfileId: robot.id,
    toolProfileId: tool.id,
    cameraId: 'cam',
    robotGeometryRevision: robot.geometryRevision,
    toolGeometryRevision: tool.geometryRevision,
    referencePose: pose,
    poses: { reference: pose },
    corridorConfirmed: true,
  });
  (
    f.devices.cameras as unknown as {
      activeCameraIds: () => string[];
    }
  ).activeCameraIds = () => ['cam', 'side'];

  await f.service.pageAction({
    action: 'clear-perspectives',
    cameraId: 'cam',
  });

  expect(
    f.store.installationTeaching({
      robotProfileId: robot.id,
      toolProfileId: tool.id,
      cameraId: 'cam',
    }),
  ).toBeDefined();
});
it('releases every camera parameter when clearing perspectives', async () => {
  const f = await fixture();
  await f.connect();
  const release = rstest.spyOn(f.devices.cameras, 'releaseAllImaging');

  await f.service.pageAction({
    action: 'clear-perspectives',
    cameraId: 'cam',
  });

  // The eye-level focus lock lives on the other camera, so the clear has to
  // release every camera, not only the one that owns the screens.
  expect(release).toHaveBeenCalledTimes(1);
});
it('keeps unselected screen perspectives when clearing only online screens', async () => {
  const f = await fixture();
  const phones = [await f.connect(), await f.connect()];
  await f.render();
  const command = {
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  };
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.service.markerAction({ ...command, action: 'apply' });

  await f.service.pageAction({
    action: 'clear-perspectives',
    cameraId: 'cam',
    screenIds: [phones[0]!.targetId],
  });

  expect(
    f.devices.entries.get(phones[0]!.targetId)?.camera.getCorrection(),
  ).toBeUndefined();
  expect(
    f.devices.entries.get(phones[1]!.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(phones[1]!.targetHost.service.setup().mapping).toBeDefined();
});
it('does not clear camera imaging when discarding an empty added screen', async () => {
  const f = await fixture();
  const clearCorrection = rstest.spyOn(
    CameraSession.prototype,
    'clearCorrection',
  );
  try {
    const added = await f.devices.addScreen('cam');
    await f.service.pageAction({
      action: 'delete-screen',
      cameraId: 'cam',
      id: added.id,
      onlyIfEmpty: true,
    });
    expect(clearCorrection).not.toHaveBeenCalled();
  } finally {
    clearCorrection.mockRestore();
  }
});
it('discards an explicitly added screen without touching camera imaging', async () => {
  const f = await fixture();
  const clearCorrection = rstest.spyOn(
    CameraSession.prototype,
    'clearCorrection',
  );
  try {
    const added = await f.devices.addScreen('cam');
    await f.devices.pruneUnusedScreenTargets('cam');
    expect(f.devices.screenTarget(added.id)?.archived).not.toBe(true);
    const discard = {
      action: 'discard-added-screen',
      cameraId: 'cam',
      id: added.id,
    };
    await Promise.all([
      f.service.pageAction(discard),
      f.service.pageAction(discard),
    ]);
    expect(clearCorrection).not.toHaveBeenCalled();
    expect(f.devices.screens().some((screen) => screen.id === added.id)).toBe(
      false,
    );
    expect(
      f.store.list().screenTargets?.find((screen) => screen.id === added.id)
        ?.archived,
    ).toBe(true);
  } finally {
    clearCorrection.mockRestore();
  }
});
it('keeps legacy marker-target removal idempotent without clearing imaging', async () => {
  const f = await fixture();
  const clearCorrection = rstest.spyOn(
    CameraSession.prototype,
    'clearCorrection',
  );
  try {
    const added = await f.devices.addScreen('cam');
    const session = await f.service.create('cam', undefined, [
      f.session.targets[0]!.id,
      added.id,
    ]);
    const remove = () =>
      f.service.markerAction({
        action: 'remove',
        cameraId: 'cam',
        id: session.id,
        token: session.token,
        targetId: added.id,
      });
    const first = await remove();
    const second = await remove();
    expect(first.targets).toHaveLength(1);
    expect(second.targets).toHaveLength(1);
    expect(clearCorrection).not.toHaveBeenCalled();
    expect(
      f.store.list().screenTargets?.find((screen) => screen.id === added.id)
        ?.archived,
    ).toBe(true);
  } finally {
    clearCorrection.mockRestore();
  }
});
it('deletes a connected screen page with its perspective', async () => {
  const f = await fixture();
  const [first, second] = [await f.connect(), await f.connect()];
  await f.render();
  const command = {
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  };
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.service.markerAction({ ...command, action: 'apply' });

  await f.service.pageAction({
    action: 'delete-screen-page',
    cameraId: 'cam',
    id: first.page.saved.id,
  });

  expect(
    f.devices.screens().some((screen) => screen.id === first.targetId),
  ).toBe(false);
  expect(
    f.devices.entries.get(first.targetId)?.camera.getCorrection(),
  ).toBeUndefined();
  expect(
    (await f.service.pageAction({ action: 'list', cameraId: 'cam' })).devices,
  ).toEqual([expect.objectContaining({ id: second.page.saved.id })]);
});
it('applies passing multi-screen results after marker display ends', async () => {
  const f = await fixture();
  const phones = [await f.connect(), await f.connect()];
  await f.render();
  const command = {
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  };
  await f.service.markerAction({ ...command, action: 'detect' });
  for (const phone of phones) {
    const request = phone.targetHost.service.phoneView().markerRequest;
    if (request) phone.targetHost.service.finishMarkerDisplay(request, false);
    expect(phone.targetHost.service.phoneObservation()).toBeDefined();
  }

  let finishImaging!: () => void;
  const imagingPending = new Promise<void>((resolve) => {
    finishImaging = resolve;
  });
  const imagingCalibration = rstest
    .spyOn(f.devices, 'calibrateCameraImaging')
    .mockReturnValue(imagingPending);
  const imagingPattern = rstest.spyOn(f.devices, 'setCameraImagingPattern');
  await expect(
    f.service.markerAction({ ...command, action: 'apply' }),
  ).resolves.toBeDefined();
  expect(imagingCalibration).toHaveBeenCalledTimes(1);
  expect(imagingCalibration).toHaveBeenCalledWith('cam', [
    phones[0]!.targetId,
    phones[1]!.targetId,
  ]);
  expect(phones[0]!.targetHost.service.setup().imaging?.state).toBe(
    'unsupported',
  );
  expect(imagingPattern).not.toHaveBeenCalled();
  expect(
    f.devices.entries.get(phones[0]!.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(phones[1]!.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  finishImaging();
}, 20_000);

it('keeps screen listing and perspective clearing available when another page action is stuck', async () => {
  const f = await fixture();
  (f.service as unknown as { serial: Promise<unknown> }).serial = new Promise(
    () => {},
  );

  await expect(
    Promise.race([
      f.service.pageAction({ action: 'list', cameraId: 'cam' }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('screen list remained queued')), 500),
      ),
    ]),
  ).resolves.toMatchObject({
    devices: expect.any(Array),
  });

  await expect(
    Promise.race([
      f.service.pageAction({
        action: 'clear-perspectives',
        cameraId: 'cam',
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('clear remained queued')), 500),
      ),
    ]),
  ).resolves.toEqual({});
});

it('waits for the iPhone origin before projecting its full display from the markers', async () => {
  const f = await fixture();
  const { page, targetHost, targetId } = await f.connect();
  const initial = targetHost.service.phoneObservation()!;
  const layout = {
    ...initial.layout,
    screen: { ...initial.layout.screen, height: 839 },
    insetDiagnostics: {
      version: 1 as const,
      userAgent: 'iPhone',
      viewportMeta: null,
      measurementMatchesViewport: false,
      reason: 'awaiting-origin-tap',
    },
  };
  const update = {
    ...initial,
    platform: 'ios' as const,
    displayMode: 'standalone' as const,
    layout,
    sequence: 2,
    markersPainted: false,
  };
  targetHost.service.receivePhone(update);
  expect(page.summary()).toMatchObject({
    awaitingOriginTap: true,
    markersReady: false,
  });
  targetHost.service.receivePhone({
    ...update,
    sequence: 3,
    markersPainted: true,
    layout: {
      ...layout,
      revision: 2,
      topInset: 0,
      insetDiagnostics: {
        ...layout.insetDiagnostics,
        reason: 'touch-origin',
        measurementMatchesViewport: true,
      },
    },
  });
  expect(page.summary()).toMatchObject({
    awaitingOriginTap: false,
    markersReady: true,
  });
  await f.render();
  const detection = (await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
    targetIds: [targetId],
  })) as MarkerCalibrationDetectionResponse;
  const result = detection.session.targets.find(
    (target) => target.id === targetId,
  )?.result;
  expect(result?.points.topLeft.y).toBeCloseTo(50, -1);
  expect(result?.points.bottomLeft.y).toBeCloseTo(889, -1);
});
it('applies a screen mapping when only its four outer markers remain visible', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.render(false, 0, true);
  const command = {
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  };
  const detected = (await f.service.markerAction({
    ...command,
    action: 'detect',
  })) as MarkerCalibrationDetectionResponse;
  expect(detected.session.targets.map((target) => target.state)).toEqual([
    'succeeded',
    'succeeded',
  ]);
  expect(detected.session.targets[1].result?.markerIds).toHaveLength(4);
  expect(markerCaptureRecommended(detected.session.targets[1].result!)).toBe(
    true,
  );
  const applied = await f.service.markerAction({
    ...command,
    action: 'apply',
  });
  expect(applied).toMatchObject({ mappingErrors: {} });
  expect(
    f.devices.entries.get(first.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)?.camera.getCorrection(),
  ).toBeDefined();
});
it('maps a screen from fresh source markers when its corrected image loses the codes', async () => {
  const f = await fixture();
  await f.connect();
  const second = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.render();
  await f.service.markerAction({ ...command, action: 'detect' });
  const blank = await sharp({
    create: { width: 400, height: 800, channels: 3, background: '#fff' },
  })
    .jpeg()
    .toBuffer();
  const camera = f.devices.entries.get(second.targetId)!.camera;
  const correctedFrame = rstest
    .spyOn(camera, 'correctedFrame')
    .mockResolvedValue(blank);
  try {
    expect(
      await f.service.markerAction({ ...command, action: 'apply' }),
    ).toMatchObject({ mappingErrors: {} });
    expect(second.targetHost.service.setup().mapping?.accuracy).toMatchObject({
      fit: { count: 4 },
      validation: { count: 2 },
    });
  } finally {
    correctedFrame.mockRestore();
  }
});

it('maps from the frame that detected the markers when the live view no longer reads them', async () => {
  const f = await fixture();
  await f.connect();
  const second = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.render();
  await f.service.markerAction({ ...command, action: 'detect' });
  /*
   * Applying used to re-read the markers from a fresh snapshot, after another
   * autofocus/exposure pass. A single frame that lost the markers then failed
   * the whole apply even though detection had just produced a valid outline.
   * The page is unchanged here, so the detected frame still describes it.
   */
  await f.blankFrame();
  const applied = (await f.service.markerAction({
    ...command,
    action: 'apply',
  })) as { mappingErrors: Record<string, string> };
  expect(applied.mappingErrors).toEqual({});
  expect(second.targetHost.service.setup().mapping).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)!.camera.getCorrection(),
  ).toBeDefined();
}, 20_000);

it('keeps markers visible and retries applying a screen whose page mapping failed', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.render();
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.render(true);
  /*
   * Force the detected frame out of the first attempt so it falls back to a
   * fresh capture. The markers are hidden now, so that attempt fails and the
   * dialog has to keep the page in marker mode for a retry.
   */
  const camera = f.devices.entries.get(second.targetId)!.camera;
  const sourceDetection = rstest
    .spyOn(camera, 'detectMarkersInSource')
    .mockRejectedValueOnce(
      new RobotVisionError('NO_SCREEN_DETECTED', 'No markers in this frame'),
    );
  try {
    const applied = await f.service.markerAction({
      ...command,
      action: 'apply',
    });
    expect(applied).toMatchObject({
      mappingErrors: {
        [second.targetId]:
          'Keep at least four of the six calibration markers visible and in focus.',
      },
    });
    expect(first.targetHost.service.phoneView().view).toBe('touch-preview');
    expect(second.targetHost.service.phoneView().view).toBe('markers');
    expect(second.targetHost.service.setup().mapping).toBeUndefined();
    expect(
      f.devices.entries.get(second.targetId)!.camera.getCorrection(),
    ).toBeDefined();
  } finally {
    sourceDetection.mockRestore();
  }

  await f.render();
  second.targetHost.service.receivePhone({
    ...second.targetHost.service.phoneObservation()!,
    sequence: 2,
    view: 'markers',
    markersPainted: true,
    markerRequest: undefined,
  });
  expect(
    await f.service.markerAction({ ...command, action: 'apply' }),
  ).toMatchObject({ mappingErrors: {} });
  expect(second.targetHost.service.setup().mapping).toBeDefined();
  expect(second.targetHost.service.phoneView().view).toBe('touch-preview');
  expect(f.adapter.movements).toHaveLength(0);
}, 20_000);
it('preserves a passing screen and only retries the failed phone, retaining stable page bindings', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.render(true);
  const partial = (await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  })) as MarkerCalibrationDetectionResponse;
  expect(partial.session.targets.map((t) => t.state)).toEqual([
    'succeeded',
    'failed',
  ]);
  const observation = second.targetHost.service.phoneObservation()!;
  second.targetHost.service.receivePhone({
    ...observation,
    sequence: 2,
    markerRequest: second.targetHost.service.phoneView().markerRequest,
  });
  await f.render();
  const result = (await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
    targetIds: [second.targetId],
  })) as MarkerCalibrationDetectionResponse;
  expect(result.session.targets.map((t) => t.state)).toEqual([
    'succeeded',
    'succeeded',
  ]);
  expect(result.frames[first.targetId]).toEqual(partial.frames[first.targetId]);
  expect(
    f.store.list().screenPages?.find((p) => p.pageKey === first.pageKey)
      ?.targetId,
  ).toBe(first.targetId);
}, 20_000);
it('keeps saved identity when restoring home, and permits explicit release and reassignment', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.service.pageAction({
    action: 'release',
    id: first.page.saved.id,
    keepBinding: true,
  });
  expect(first.page.summary().mode).toBe('waiting');
  // The marker display is released too, so the dialog can bind the page again.
  expect(first.page.summary().targetDisplayId).toBeUndefined();
  expect(
    f.store.list().screenPages?.find((p) => p.id === first.page.saved.id)
      ?.targetId,
  ).toBe(first.targetId);
  await f.service.pageAction({
    action: 'assign',
    id: first.page.saved.id,
    role: 'mapping',
    cameraId: 'cam',
  });
  expect(first.page.summary().mode).toBe('mapping');
  await f.service.pageAction({ action: 'release', id: first.page.saved.id });
  await f.service.pageAction({ action: 'release', id: second.page.saved.id });
  const displays = (await f.service.pageAction({
    action: 'displays',
  })) as TargetDisplaySession[];
  await f.service.pageAction({
    action: 'assign',
    id: first.page.saved.id,
    role: 'markers',
    targetDisplayId: displays.find((d) => d.visionTargetId === second.targetId)!
      .id,
  });
  expect(first.page.saved.targetId).toBe(second.targetId);
  expect(first.page.saved.token).toBe(first.token);
  expect(f.adapter.movements).toHaveLength(0);
});
it('keeps a deleted screen page available without reactivating its target', async () => {
  const f = await fixture();
  const first = await f.connect();
  await f.connect();
  await f.service.pageAction({
    action: 'delete-screen',
    cameraId: 'cam',
    id: first.targetId,
  });
  const listed = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as {
    devices: Array<{ id: string; mode: string; screenId?: string }>;
  };
  expect(
    listed.devices.find((device) => device.id === first.page.saved.id),
  ).toMatchObject({ mode: 'waiting', screenId: undefined });
  expect(
    f.store.list().screenPages?.find((page) => page.id === first.page.saved.id),
  ).toMatchObject({
    cameraId: 'cam',
    pageKey: first.pageKey,
    targetId: undefined,
  });
  expect(
    f.devices.screens().some((screen) => screen.id === first.targetId),
  ).toBe(false);
  const replacement = await f.service.create('cam', ['Replacement']);
  expect(replacement.targets.map((target) => target.id)).not.toContain(
    first.targetId,
  );
  const afterCreate = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as {
    devices: Array<{ id: string; screenId?: string }>;
  };
  expect(
    afterCreate.devices.find((device) => device.id === first.page.saved.id)
      ?.screenId,
  ).toBeUndefined();
});
it('lists online phone pages after deleting every screen for a camera', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  for (const targetId of [first.targetId, second.targetId])
    await f.service.pageAction({
      action: 'delete-screen',
      cameraId: 'cam',
      id: targetId,
    });
  await f.devices.stop('cam');
  expect(f.devices.entries.has('cam')).toBe(false);
  const listed = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as {
    devices: Array<{ id: string; mode: string; screenId?: string }>;
    pairing: unknown;
  };
  const ids = [first.page.saved.id, second.page.saved.id];
  expect(listed.devices.filter((device) => ids.includes(device.id))).toEqual([
    expect.objectContaining({
      id: first.page.saved.id,
      mode: 'waiting',
      screenId: undefined,
    }),
    expect.objectContaining({
      id: second.page.saved.id,
      mode: 'waiting',
      screenId: undefined,
    }),
  ]);
  expect(listed.pairing).toBeDefined();
});
it('rejects applying captured results after either phone changed layout', async () => {
  const f = await fixture();
  await f.connect();
  const second = await f.connect();
  await f.render();
  await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  });
  const observation = second.targetHost.service.phoneObservation()!;
  second.targetHost.service.receivePhone({
    ...observation,
    sequence: 2,
    layout: {
      ...observation.layout,
      revision: observation.layout.revision + 1,
      width: observation.layout.width - 1,
    },
  });
  await expect(
    f.service.markerAction({
      action: 'apply',
      cameraId: 'cam',
      id: f.session.id,
      token: f.session.token,
    }),
  ).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
  expect(
    f.devices.entries.get(second.targetId)?.camera.getCorrection(),
  ).toBeUndefined();
  expect(f.adapter.movements).toHaveLength(0);
});

it('rechecks both phones after asynchronous frame validation and before committing the first screen', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.render();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.service.markerAction({ ...command, action: 'detect' });
  const camera = f.devices.entries.get(first.targetId)!.camera;
  const validate = camera.checkCorrection.bind(camera);
  camera.checkCorrection = async (...args) => {
    second.targetHost.service.disconnectPhone();
    return validate(...args);
  };
  await expect(
    f.service.markerAction({ ...command, action: 'apply' }),
  ).rejects.toMatchObject({ code: 'PAGE_CHANGED' });
  expect(camera.getCorrection()).toBeUndefined();
  expect(
    f.devices.entries.get(second.targetId)?.camera.getCorrection(),
  ).toBeUndefined();
});
it('adopts an existing single-screen phone once and does not recreate a released association', async () => {
  const f = await fixture();
  const pageId = f.host.service.openPhonePage();
  f.host.service.receivePhone({
    pageId,
    sequence: 1,
    platform: 'android',
    displayMode: 'fullscreen',
    visible: true,
    markersPainted: true,
    layout: {
      revision: 1,
      width: 400,
      height: 800,
      screen: { width: 400, height: 800, devicePixelRatio: 1 },
      markers: calibrationPageMarkers(400, 800),
    },
  });
  const first = (await f.service.pageAction({ action: 'list' })) as {
    devices: { id: string }[];
  };
  expect(first.devices).toHaveLength(1);
  await f.service.pageAction({ action: 'release', id: first.devices[0].id });
  await f.service.pageAction({ action: 'list' });
  expect(f.store.list().screenPages).toHaveLength(1);
  expect(f.store.list().screenPages?.[0].targetId).toBeUndefined();
  expect(f.adapter.movements).toHaveLength(0);
});
it('leaves an extra phone waiting until the original first-calibration UI allocates and assigns its screen', async () => {
  const f = await fixture();
  await f.connect();
  await f.connect();
  const link = (await f.service.pageAction({
    action: 'bind-link',
    visionSessionId: f.session.id,
    targets: f.session.targets.map((t) => ({ id: t.id, token: t.token })),
  })) as { path: string };
  const third = await f.service.register({
    pageKey: randomUUID(),
    ticket: link.path.split('=')[1],
  });
  const page = (await f.service.phoneHost(
    new URL(third.url, 'http://localhost').searchParams.get('token'),
  ))!;
  expect(page.saved.targetId).toBeUndefined();
  expect(f.devices.screens()).toHaveLength(2);
  const added = (await f.service.markerAction({
    action: 'add',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
    name: 'Screen 3',
  })) as { target: { id: string; token: string } };
  const display = (await f.service.pageAction({
    action: 'create-display',
    visionSessionId: f.session.id,
    targetId: added.target.id,
    visionToken: added.target.token,
  })) as TargetDisplaySession;
  await f.service.pageAction({
    action: 'assign',
    id: page.saved.id,
    role: 'markers',
    targetDisplayId: display.id,
  });
  expect(page.saved.targetId).toBe(added.target.id);
  expect(f.devices.screens()).toHaveLength(3);
  expect(f.adapter.movements).toHaveLength(0);
});

it('keeps commands gated while a real Controller queue is occupied, then grants the calibration session', async () => {
  const f = await fixture();
  const other = await f.devices.addScreen('cam', 'Other screen');
  await f.devices.open(other.id);
  const control = new ScreenControl(f.devices, () => undefined);
  const tapOther = () =>
    control.perform(other.id, { type: 'tap', point: { x: 10, y: 10 } });
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owner = f.arm.configureForDevice('queue-owner', async () => {
    entered();
    await gate;
  });
  try {
    await ready;
    const opening = f.devices.startCalibration('cam');
    await expect(tapOther()).rejects.toMatchObject({ code: 'BUSY' });
    const status = (await opening) as {
      phase: string;
      attemptId: string;
    };
    expect(status.phase).toBe('queued');
    await expect(tapOther()).rejects.toMatchObject({ code: 'BUSY' });
    expect(() =>
      f.devices.assertCalibrationRunning('cam', status.attemptId),
    ).toThrow('Controller queue');
    expect(f.adapter.movements).toHaveLength(0);
    release();
    await owner;
    await f.devices.entries.get('cam')!.calibration!.ready;
    await expect(tapOther()).rejects.toMatchObject({ code: 'BUSY' });
    expect(() =>
      f.devices.assertCalibrationRunning('cam', status.attemptId),
    ).not.toThrow();
    await f.devices.cancelCalibration('cam');
    expect(f.devices.status('cam').phase).toBe('cancelled');
    expect(f.adapter.movements).toHaveLength(0);
  } finally {
    release();
    await owner;
  }
});
it('cancels a queued sibling without stopping the selected screen and rejects stale lease commands', async () => {
  const f = await fixture();
  const right = f.session!.targets.find((target) => target.id !== 'cam')!.id;
  await f.devices.startCalibration('cam');
  const first = f.devices.entries.get('cam')!.calibration!;
  await first.ready;
  await f.devices.startCalibration(right);
  const sibling = f.devices.entries.get(right)!.calibration!;
  expect(sibling.phase).toBe('queued');
  await f.devices.cancelCalibration(right, sibling.attemptId);
  expect(first.phase).toBe('running');
  expect(sibling.phase).toBe('cancelled');
  await f.devices.cancelCalibration('cam', first.attemptId);
  await f.devices.startCalibration(right);
  const retry = f.devices.entries.get(right)!.calibration!;
  await retry.ready;
  await f.devices.cancelCalibration(right, sibling.attemptId);
  expect(() =>
    f.devices.assertCalibrationRunning(right, first.attemptId),
  ).toThrow('attempt changed');
  expect(() =>
    f.devices.assertCalibrationRunning(right, sibling.attemptId),
  ).toThrow('attempt changed');
  expect(() =>
    f.devices.assertCalibrationRunning(right, retry.attemptId),
  ).not.toThrow();
  expect(f.adapter.movements).toHaveLength(0);
});
it('reports a missing phone network instead of generating a controller-cable or loopback QR code', async () => {
  const f = await fixture();
  f.devices.pairingLinks = () => [];
  await expect(f.service.pageAction({ action: 'list' })).rejects.toMatchObject({
    code: 'PHONE_NETWORK_UNAVAILABLE',
  });
  expect(f.adapter.movements).toHaveLength(0);
});
it('pairs directly from the phone dialog without a marker session and keeps QR and code stable while polling', async () => {
  const f = await fixture();
  const service = new ScreenCalibration(f.devices);
  cleanups.push(() => service.close());
  const first = (await service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as { pairing: { path: string; code: string } };
  const second = (await service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as typeof first;
  expect(second.pairing).toEqual(first.pairing);
  const link = new URL(first.pairing.path, 'http://localhost');
  expect(link.pathname).toBe('/phone-calibration/connect');
  const registered = await service.register({
    pageKey: randomUUID(),
    ticket: new URLSearchParams(link.hash.slice(1)).get('bind')!,
  });
  const token = new URL(registered.url, 'http://localhost').searchParams.get(
    'token',
  );
  const page = (await service.phoneHost(token))!;
  expect(page.saved.targetId).toBeDefined();
  expect(page.mode).toBe('mapping');
  const same = await service.register({
    pageKey: page.saved.pageKey,
    code: first.pairing.code,
  });
  expect(same.url).toBe(registered.url);
  expect(f.store.list().screenPages).toHaveLength(1);
  expect(f.adapter.movements).toHaveLength(0);
});
it('creates one named screen per device when connected from the computer', async () => {
  const f = await fixture({ screens: false });
  for (const userAgent of ['Mozilla/5.0 (iPhone)', 'Mozilla/5.0 (iPhone)']) {
    const { url } = await f.service.register(
      { pageKey: randomUUID() },
      userAgent,
    );
    const page = (await f.service.phoneHost(
      new URL(url, 'http://localhost').searchParams.get('token'),
    ))!;
    expect(page.saved.targetId).toBeUndefined();
    expect(page.saved.name).toBe(`iPhone · ${page.summary().label}`);
    for (let attempt = 0; attempt < 2; attempt++)
      await f.service.pageAction({
        action: 'assign',
        id: page.saved.id,
        role: 'mapping',
        cameraId: 'cam',
      });
    expect(
      f.devices.screens().find((screen) => screen.id === page.saved.targetId)
        ?.name,
    ).toBe(page.saved.name);
  }
  expect(f.devices.screens()).toHaveLength(2);
  expect(f.adapter.movements).toHaveLength(0);
});
it('keeps the screen label and the device label on the same name', async () => {
  const f = await fixture();
  const { page, targetId } = await f.connect();
  await f.service.pageAction({
    action: 'rename',
    id: page.saved.id,
    name: 'Left phone',
  });
  expect(
    f.devices.screens().find((screen) => screen.id === targetId)!.name,
  ).toBe('Left phone');
});
it('keeps paired pages at home on restart until their own calibration screen opens', async () => {
  const f = await fixture({ screens: false });
  const info = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as { pairing: { code: string } };
  const registered = await f.service.register({
    pageKey: randomUUID(),
    code: info.pairing.code,
  });
  const token = new URL(registered.url, 'http://localhost').searchParams.get(
    'token',
  )!;
  const page = (await f.service.phoneHost(token))!;
  expect(page.mode).toBe('mapping');
  // A restart builds a new service over the same store; the page comes back
  // home but keeps the screen it was paired with.
  const restarted = new ScreenCalibration(f.devices);
  cleanups.push(() => restarted.close());
  const listed = (await restarted.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as { devices: Array<{ id: string; mode: string; screenId?: string }> };
  const device = listed.devices.find((item) => item.id === page.saved.id)!;
  expect(device.mode).toBe('waiting');
  expect(device.screenId).toBe(page.saved.targetId);
  const restored = (await restarted.phoneHost(token))!;
  const other = await f.devices.addScreen('cam', 'Other');
  // The wizard selects the new screen immediately; its host must already be
  // prepared or the first configuration poll reports "Calibration is not ready".
  expect(f.devices.entries.get(other.id)?.host).toBeDefined();
  await restarted.resumeBoundPage(await f.devices.ensureHost(other.id));
  expect(restored.mode).toBe('waiting');
  const host = await f.devices.ensureHost(device.screenId!);
  await restarted.resumeBoundPage(host);
  expect(restored.mode).toBe('mapping');
  expect(restored.host).toBe(host);
  expect(host.service.status()).toBeNull();
  expect(f.adapter.movements).toHaveLength(0);
});
it('keeps a page home after the operator restores it and opens the screen again', async () => {
  const f = await fixture();
  const { page, targetId } = await f.connect();
  await f.service.pageAction({
    action: 'release',
    id: page.saved.id,
    keepBinding: true,
  });
  expect(page.mode).toBe('waiting');

  await f.service.pageAction({ action: 'list', cameraId: 'cam' });
  await f.service.resumeBoundPage(await f.devices.ensureHost(targetId));

  expect(page.mode).toBe('waiting');
  expect(page.host).toBeUndefined();
});
it('removes a forgotten phone and its perspective from saved screens and open marker sessions', async () => {
  const f = await fixture();
  const android = await f.connect();
  const harmony = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.render();
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.service.markerAction({ ...command, action: 'apply' });
  const camera = f.devices.entries.get(android.targetId)!.camera;
  expect(camera.hasSavedPerspective()).toBe(true);
  await expect(
    f.service.pageAction({ action: 'forget', id: android.page.saved.id }),
  ).rejects.toThrow('still connected');
  await f.service.pageAction({
    action: 'release',
    id: android.page.saved.id,
    keepBinding: true,
  });
  await f.service.pageAction({ action: 'forget', id: android.page.saved.id });
  expect(await f.service.phoneHost(android.token)).toBeUndefined();
  expect(camera.hasSavedPerspective()).toBe(false);
  expect(f.devices.screens()).toMatchObject([
    { id: harmony.targetId, pageKey: harmony.pageKey, hasCorrection: true },
  ]);
  expect(
    await f.service.markerAction({ ...command, action: 'status' }),
  ).toMatchObject({ targets: [{ id: harmony.targetId }] });
  await f.store.load();
  expect(f.store.list().screenPages?.map((p) => p.id)).toEqual([
    harmony.page.saved.id,
  ]);
  expect(f.devices.screens().map((s) => s.id)).toEqual([harmony.targetId]);
  expect(f.adapter.movements).toHaveLength(0);
});
it('forgets a bound offline page with the camera unplugged and keeps a released page’s former screen', async () => {
  const f = await fixture();
  const bound = await f.connect();
  const released = await f.connect();
  const legacyToken = new URL(
    f.host.service.phoneStatus().links[0].url,
  ).searchParams.get('token');
  expect(
    f.store
      .list()
      .screenTargets?.find((screen) => screen.id === released.targetId)
      ?.pending,
  ).toBe(false);
  await f.service.pageAction({ action: 'release', id: released.page.saved.id });
  await f.service.pageAction({
    action: 'release',
    id: bound.page.saved.id,
    keepBinding: true,
  });
  await f.devices.stop('cam');
  for (const { page } of [released, bound])
    await f.service.pageAction({ action: 'forget', id: page.saved.id });
  expect(f.store.list().screenPages).toEqual([]);
  expect(f.devices.screens().map((s) => s.id)).toEqual([released.targetId]);
  expect(await f.devices.resolvePhoneHost(legacyToken)).toBeUndefined();
  expect(f.devices.entries.size).toBe(0);
});
it('keeps removed marker targets out of every session and camera discovery, including the last target', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  const reopened = await f.service.create('cam', undefined, [
    first.targetId,
    second.targetId,
  ]);
  await f.service.markerAction({
    ...command,
    action: 'remove',
    targetId: second.targetId,
  });
  expect(f.devices.screens().map((s) => s.id)).toEqual([first.targetId]);
  expect(second.page.summary()).toMatchObject({
    mode: 'waiting',
    screenId: undefined,
  });
  expect(first.page.summary()).toMatchObject({
    mode: 'markers',
    screenId: first.targetId,
  });
  expect(
    await f.service.markerAction({
      action: 'status',
      cameraId: 'cam',
      id: reopened.id,
      token: reopened.token,
    }),
  ).toMatchObject({
    targets: [{ id: first.targetId }],
    excludedPageIds: [second.page.saved.id],
  });
  await Promise.all([
    expect(
      f.service.markerAction({
        ...command,
        action: 'remove',
        targetId: first.targetId,
      }),
    ).resolves.toMatchObject({ state: 'cancelled', targets: [] }),
    expect(
      f.service.markerAction({
        ...command,
        action: 'add',
        name: 'Stale auto-add',
      }),
    ).rejects.toMatchObject({ code: 'MARKER_CALIBRATION_EXPIRED' }),
  ]);
  await f.store.load();
  await f.devices.startAll(async () => [], ['cam']);
  expect([...f.devices.entries.keys()]).toEqual(['cam']);
  expect(f.devices.screens()).toEqual([]);
  expect(f.adapter.movements).toHaveLength(0);
});
it('can remove a saved marker target left without its page by an older version', async () => {
  const f = await fixture();
  const android = await f.connect();
  const harmony = await f.connect();
  const command = { cameraId: 'cam', id: f.session.id, token: f.session.token };
  await f.render();
  await f.service.markerAction({ ...command, action: 'detect' });
  await f.service.markerAction({ ...command, action: 'apply' });
  await f.service.pageAction({
    action: 'release',
    id: android.page.saved.id,
    keepBinding: true,
  });
  // The old forget operation deleted only the browser identity.
  await f.store.removeScreenPage(android.page.saved.id);
  const restarted = new ScreenCalibration(f.devices);
  cleanups.push(() => restarted.close());
  const session = await restarted.create('cam', undefined, [
    android.targetId,
    harmony.targetId,
  ]);
  await restarted.markerAction({
    action: 'remove',
    cameraId: 'cam',
    id: session.id,
    token: session.token,
    targetId: android.targetId,
  });
  expect(f.devices.screens()).toMatchObject([
    { id: harmony.targetId, pageKey: harmony.pageKey, hasCorrection: true },
  ]);
  await expect(
    restarted.create('cam', undefined, [android.targetId]),
  ).rejects.toThrow('Screen not found');
});
it('does not steal a saved screen when more phones use the global connection code', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  const info = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as { pairing: { code: string } };
  for (let i = 0; i < 3; i++)
    await f.service.register({
      pageKey: randomUUID(),
      code: info.pairing.code,
    });
  const pages = f.store.list().screenPages!;
  expect(pages).toHaveLength(5);
  expect(new Set(pages.map((page) => page.targetId)).size).toBe(5);
  expect(first.page.saved.targetId).toBe(first.targetId);
  expect(second.page.saved.targetId).toBe(second.targetId);
  expect(f.devices.screens()).toHaveLength(5);
  expect(f.adapter.movements).toHaveLength(0);
});
it('refuses a global reconnect while the bound screen is collecting samples', async () => {
  const f = await fixture();
  const info = (await f.service.pageAction({
    action: 'list',
    cameraId: 'cam',
  })) as { pairing: { code: string } };
  const { pageKey, page } = await f.connect();
  const original = page.host!.service.status;
  page.host!.service.status = () =>
    ({ id: 'active', stage: 'collecting' }) as ReturnType<typeof original>;
  try {
    await expect(
      f.service.register({ pageKey, code: info.pairing.code }),
    ).rejects.toMatchObject({ code: 'BUSY' });
  } finally {
    page.host!.service.status = original;
  }
  expect(f.adapter.movements).toHaveLength(0);
});

it('applies detected perspectives without running drift detection', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.render();
  await f.service.markerAction({
    action: 'detect',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  });
  await f.render(false, 30);
  await f.service.markerAction({
    action: 'apply',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  });
  expect(
    f.devices.entries.get(first.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(
    f.devices.entries.get(second.targetId)?.camera.getCorrection(),
  ).toBeDefined();
  expect(f.adapter.movements).toHaveLength(0);
});

it('does not expose a stored perspective after the applied correction is cleared', async () => {
  const f = await fixture({ screens: false });
  await f.store.saveScreenTarget({ id: 'seed', cameraId: 'cam', name: 'Seed' });
  const file = join(f.directory, 'profiles.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  // Older naming builds persisted the whole screen DTO, snapshot included.
  data.screenTargets.push({
    id: 'cam',
    cameraId: 'cam',
    name: '111',
    hasCorrection: true,
    hasSavedPerspective: true,
    correction: {
      points: {
        topLeft: { x: 10, y: 10 },
        topRight: { x: 90, y: 10 },
        bottomRight: { x: 90, y: 90 },
        bottomLeft: { x: 10, y: 90 },
      },
      sourceWidth: 100,
      sourceHeight: 100,
      rotation: 0,
    },
  });
  await writeFile(file, JSON.stringify(data));
  await f.store.load();

  const screen = f.devices.screens().find((entry) => entry.id === 'cam');
  expect(screen?.hasCorrection).toBe(false);
  expect(screen?.correction).toBeUndefined();
  expect(screen?.hasSavedPerspective).toBe(false);

  await f.store.saveScreenTarget({
    id: 'fresh',
    cameraId: 'cam',
    name: 'Fresh',
    correction: data.screenTargets[1].correction,
  } as never);
  expect(
    f.store.list().screenTargets?.find((entry) => entry.id === 'fresh'),
  ).toEqual({ id: 'fresh', cameraId: 'cam', name: 'Fresh' });
});

it('starts a marker session for the explicitly created Add Screen target', async () => {
  const f = await fixture();
  const created = await f.devices.addScreen('cam', 'Fresh');
  const session = await f.service.create('cam', undefined, [created.id]);
  expect(session.targets.map((target) => target.id)).toEqual([created.id]);
  expect(f.devices.screens().some((screen) => screen.id === created.id)).toBe(
    false,
  );
  expect(f.devices.screenTarget(created.id)).toBeDefined();
  const other = await f.devices.addScreen('cam', 'Created in another tab');
  const discard = {
    action: 'delete-screen',
    cameraId: 'cam',
    id: created.id,
    onlyIfEmpty: true,
  };
  await f.service.pageAction(discard);
  await f.service.pageAction(discard);
  const ids = f.devices.screens().map((screen) => screen.id);
  expect(ids).not.toContain(created.id);
  expect(ids).not.toContain(other.id);
  expect(
    f.store.list().screenTargets?.find((screen) => screen.id === other.id)
      ?.archived,
  ).not.toBe(true);
});
it('ignores abandoned empty targets when listing and numbering screens', async () => {
  const f = await fixture();
  await f.connect();
  await f.connect();
  await f.store.saveScreenTarget({
    id: 'abandoned-3',
    cameraId: 'cam',
    name: 'Screen 3',
  });
  await f.store.saveScreenTarget({
    id: 'abandoned-4',
    cameraId: 'cam',
    name: 'Screen 4',
  });

  expect(f.devices.screens().map((screen) => screen.id)).not.toContain(
    'abandoned-3',
  );
  expect(f.devices.screens().map((screen) => screen.id)).not.toContain(
    'abandoned-4',
  );

  const added = await f.devices.addScreen('cam');
  expect(added.name).toBe('Screen 3');
  expect(
    f.store
      .list()
      .screenTargets?.filter((screen) =>
        ['abandoned-3', 'abandoned-4'].includes(screen.id),
      )
      .every((screen) => screen.archived),
  ).toBe(true);
});
it('keeps a refreshed Add Screen draft out of lists and reuses its number', async () => {
  const f = await fixture();
  await f.connect();
  await f.connect();

  const firstDraft = await f.devices.addScreen('cam');
  expect(firstDraft.name).toBe('Screen 3');
  expect(f.devices.screens().map((screen) => screen.id)).not.toContain(
    firstDraft.id,
  );
  expect(
    f.store.list().screenTargets?.find((screen) => screen.id === firstDraft.id)
      ?.pending,
  ).toBe(true);

  // A workbench load discards Add Screen drafts left behind by a page reload.
  await f.devices.pruneUnusedScreenTargets('cam', { includePending: true });
  const replacement = await f.devices.addScreen('cam');
  expect(replacement.name).toBe('Screen 3');
  expect(f.devices.screens().map((screen) => screen.id)).not.toContain(
    replacement.id,
  );
  expect(
    f.store.list().screenTargets?.find((screen) => screen.id === firstDraft.id)
      ?.archived,
  ).toBe(true);
  const session = await f.service.create('cam', undefined, [replacement.id]);
  expect(session.targets.map((target) => target.id)).toEqual([replacement.id]);
});
it('renames a marker target and its bound page without leaving the dialog', async () => {
  const f = await fixture();
  const phone = await f.connect();
  await f.service.pageAction({
    action: 'rename-screen',
    cameraId: 'cam',
    id: phone.targetId,
    name: 'Front panel',
  });

  expect(
    f.devices.screens().find((screen) => screen.id === phone.targetId)?.name,
  ).toBe('Front panel');
  expect(phone.page.saved.name).toBe('Front panel');
  const status = await f.service.markerAction({
    action: 'status',
    cameraId: 'cam',
    id: f.session.id,
    token: f.session.token,
  });
  expect(
    status.targets.find((target) => target.id === phone.targetId)?.name,
  ).toBe('Front panel');
});
it('assigns available names to concurrent Add Screen requests when numbers have gaps', async () => {
  const f = await fixture({ screens: false });
  await f.service.addScreen('cam', 'Screen 3');
  const [left, right] = await Promise.all([
    f.service.addScreen('cam'),
    f.service.addScreen('cam'),
  ]);
  expect([left.name, right.name]).toEqual(['Screen 4', 'Screen 5']);
  expect(left.id).not.toBe(right.id);
});
it('releases the camera and screen name after a new calibration host fails to open', async () => {
  const f = await fixture({ screens: false });
  const before = [...f.devices.entries.keys()];
  const open = rstest
    .spyOn(f.devices, 'ensureHost')
    .mockImplementationOnce(async (id) => {
      await f.devices.open(id);
      throw new Error('Camera unavailable');
    });
  try {
    await expect(f.service.addScreen('cam', 'Fresh')).rejects.toThrow(
      'Camera unavailable',
    );
    expect([...f.devices.entries.keys()]).toEqual(before);
    expect(f.devices.screens().some((screen) => screen.name === 'Fresh')).toBe(
      false,
    );
  } finally {
    open.mockRestore();
  }
  await expect(f.service.addScreen('cam', 'Fresh')).resolves.toMatchObject({
    name: 'Fresh',
  });
});
it('reassigns a released phone to an explicitly created replacement screen', async () => {
  const f = await fixture();
  const first = await f.connect();
  const second = await f.connect();
  await f.service.pageAction({
    action: 'delete-screen',
    cameraId: 'cam',
    id: second.targetId,
  });
  const replacement = await f.devices.addScreen('cam', 'Replacement');
  const session = await f.service.create('cam', undefined, [replacement.id]);
  expect(session.targets.map((target) => target.id)).toEqual([replacement.id]);
  const display = (await f.service.pageAction({
    action: 'create-display',
    visionSessionId: session.id,
    targetId: replacement.id,
    visionToken: session.targets[0].token,
  })) as TargetDisplaySession;
  await f.service.pageAction({
    action: 'assign',
    id: second.page.saved.id,
    role: 'markers',
    targetDisplayId: display.id,
  });
  expect(second.page.saved.targetId).toBe(replacement.id);
  expect(first.page.saved.targetId).toBe(first.targetId);
});
