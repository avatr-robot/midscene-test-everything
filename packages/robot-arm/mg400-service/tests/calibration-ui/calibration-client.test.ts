import { expect, it, rstest } from '@rstest/core';
import {
  CALIBRATION_TIMEOUT_MESSAGE,
  CalibrationRequestError,
  createCalibrationClient,
} from '../../src/ui/calibration/client';
import type { VlmModelSettings } from '../../src/ui/components/robot-arm/vlm-model-settings';

const model = {} as VlmModelSettings;

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Capture the deadline each request asks for without waiting for it. */
function recordTimeouts() {
  const timeouts: number[] = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  const spy = rstest
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms: number) => {
      timeouts.push(ms);
      return original(ms);
    });
  return { timeouts, restore: () => spy.mockRestore() };
}

it('keeps a long budget for reference search and motion commands', async () => {
  const { timeouts, restore } = recordTimeouts();
  const fetch = rstest.fn(async () =>
    jsonResponse({ session: {}, setup: {}, phone: {} }),
  );
  try {
    const client = createCalibrationClient({
      baseUrl: '/api/devices/screen/calibration',
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await client.locateCalibrationReference('attempt', model);
    await client.assistedCalibrationCommand('attempt', 'start-fast', true);
    await client.assistedCalibrationSafety('attempt', {
      type: 'return-safe',
      commandId: 'command',
      expectedRevision: 1,
    });
    await client.assistedCalibrationSetup();

    // The first three requests own robot motion; only the setup read may expire
    // on the short budget.
    expect(timeouts.slice(0, 3).every((ms) => ms >= 10 * 60_000)).toBe(true);
    expect(timeouts[3]).toBe(180_000);
  } finally {
    restore();
  }
});

it('reports an expired request as a readable calibration error', async () => {
  const fetch = rstest.fn(async () => {
    throw new DOMException('signal timed out', 'TimeoutError');
  });
  const client = createCalibrationClient({
    baseUrl: '/api/devices/screen/calibration',
    fetch: fetch as unknown as typeof globalThis.fetch,
  });

  const error = await client
    .locateCalibrationReference('attempt', model)
    .catch((cause: unknown) => cause);

  expect(error).toBeInstanceOf(CalibrationRequestError);
  expect((error as Error).message).toBe(CALIBRATION_TIMEOUT_MESSAGE);
});
