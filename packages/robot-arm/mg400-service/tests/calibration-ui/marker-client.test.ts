import { expect, it, rstest } from '@rstest/core';
import {
  RobotVisionClient,
  ScreenCalibClient,
  isTransientMarkerRequestError,
  markerRequest,
} from '../../src/ui/calibration/marker-client';

it('lets perspective clearing bypass a blocked screen request', async () => {
  const blocked = new AbortController();
  const fetchMock = rstest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input, init) => {
      if (String(input).endsWith('/hold')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal!.reason),
            { once: true },
          );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
  const held = markerRequest('/hold', undefined, blocked.signal);
  await new Promise((resolve) => setImmediate(resolve));

  try {
    await expect(
      new ScreenCalibClient('camera').clearCameraPerspectives('camera'),
    ).resolves.toEqual({ ok: true });
    const clear = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith('/api/screen-pages'),
    );
    expect(JSON.parse(String(clear?.[1]?.body))).toEqual({
      cameraId: 'camera',
      action: 'clear-perspectives',
    });
  } finally {
    blocked.abort();
    await expect(held).rejects.toMatchObject({ name: 'AbortError' });
    fetchMock.mockRestore();
  }
});

it('serializes a screen-scoped perspective clear request', async () => {
  const fetchMock = rstest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  try {
    await new ScreenCalibClient('overhead').clearCameraPerspectives(
      'overhead',
      ['screen'],
    );
    const clear = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith('/api/screen-pages'),
    );
    expect(JSON.parse(String(clear?.[1]?.body))).toEqual({
      cameraId: 'overhead',
      action: 'clear-perspectives',
      screenIds: ['screen'],
    });
  } finally {
    fetchMock.mockRestore();
  }
});

it('requests installation teaching reset with a single-camera perspective clear', async () => {
  const fetchMock = rstest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  try {
    await new ScreenCalibClient('overhead').clearCameraPerspectives(
      'overhead',
      undefined,
      true,
    );
    const clear = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith('/api/screen-pages'),
    );
    expect(JSON.parse(String(clear?.[1]?.body))).toEqual({
      cameraId: 'overhead',
      action: 'clear-perspectives',
      resetInstallationTeaching: true,
    });
  } finally {
    fetchMock.mockRestore();
  }
});

it('polls marker status while a detect request still holds the screen transport', async () => {
  let finishDetection: ((response: Response) => void) | undefined;
  const fetchMock = rstest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((_input, init) => {
      const action = JSON.parse(String(init?.body ?? '{}')).action;
      if (action === 'detect')
        return new Promise<Response>((resolve) => {
          finishDetection = resolve;
        });
      return Promise.resolve(
        new Response(JSON.stringify({ id: 'session', targets: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
  const client = new RobotVisionClient('camera');
  const detection = client.detectMarkerCalibration('session', 'token');
  await new Promise((resolve) => setImmediate(resolve));

  try {
    await expect(
      client.markerCalibrationStatus('session', 'token'),
    ).resolves.toMatchObject({ id: 'session' });
  } finally {
    finishDetection?.(
      new Response(
        JSON.stringify({
          session: { id: 'session', targets: [] },
          frames: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await detection.catch(() => undefined);
    fetchMock.mockRestore();
  }
});

it('treats a starved poll as transport noise, not a calibration failure', () => {
  expect(
    isTransientMarkerRequestError(
      new DOMException('signal timed out', 'TimeoutError'),
    ),
  ).toBe(true);
  expect(
    isTransientMarkerRequestError(new Error('Screen request failed')),
  ).toBe(false);
});

it('allows marker detection time to finish its focus sweep', async () => {
  const timeout = rstest.spyOn(AbortSignal, 'timeout');
  const fetchMock = rstest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  try {
    await new RobotVisionClient('camera').detectMarkerCalibration(
      'session',
      'token',
    );
    expect(timeout).toHaveBeenCalledWith(120_000);
  } finally {
    timeout.mockRestore();
    fetchMock.mockRestore();
  }
});

it('allows marker apply time to finish mapping and imaging handoff', async () => {
  const timeout = rstest.spyOn(AbortSignal, 'timeout');
  const fetchMock = rstest.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ screenIds: [], mappingErrors: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  try {
    await new RobotVisionClient('camera').applyMarkerCalibration(
      'session',
      'token',
    );
    expect(timeout).toHaveBeenCalledWith(60_000);
  } finally {
    timeout.mockRestore();
    fetchMock.mockRestore();
  }
});
