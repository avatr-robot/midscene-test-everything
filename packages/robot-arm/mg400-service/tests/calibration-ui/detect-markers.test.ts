import { expect, it } from '@rstest/core';
import { detectMarkersWithRetry } from '../../src/ui/calibration/utils/detect-markers';

it('does not repeat a focus sweep for screens it could not read', async () => {
  let calls = 0;
  const api = {
    async detectMarkerCalibration() {
      calls += 1;
      return {
        session: {
          id: 'session',
          state: 'failed',
          streamId: 'camera',
          createdAt: 0,
          expiresAt: Number.MAX_SAFE_INTEGER,
          targets: [{ id: 'phone', name: 'Phone', state: 'failed' }],
        },
        frames: {},
        diagnostics: {
          markerFocusSweep: { autofocus: 50, steps: [], completed: {} },
        },
      };
    },
  };
  const response = await detectMarkersWithRetry(
    api as never,
    'session',
    'token',
    ['phone'],
    {
      signal: new AbortController().signal,
      countdown: () => {},
      response: () => {},
    },
  );
  expect(calls).toBe(1);
  expect(response.session.targets[0]?.state).toBe('failed');
}, 10_000);
