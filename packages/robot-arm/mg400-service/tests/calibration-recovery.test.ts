import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CalibrationRecoveryDecision,
  CalibrationRecoveryEvidence,
} from '@midscene/robotics-shared/calibration-recovery';
import { expect, it } from '@rstest/core';
import {
  CalibrationRecoveryMemory,
  createCalibrationRecoveryAdvisor,
} from '../src/server/calibration-recovery.js';

const model = {
  provider: 'OpenRouter',
  modelName: 'vision-model',
  modelFamily: 'qwen3-vl',
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
};

const evidence: CalibrationRecoveryEvidence = {
  version: 1,
  observedAt: '2026-11-30T00:00:00.000Z',
  calibrationSessionId: 'session',
  deviceId: 'screen',
  robotProfileId: 'robot',
  toolProfileId: 'tool',
  stage: 'collecting',
  failure: {
    code: 'CALIBRATION_QUALITY',
    message: 'Measured heights do not define a plane',
    status: 409,
    details: { recoveryPhase: 'height' },
  },
  progress: {
    phase: 'height',
    targetId: 'fit-2',
    directionSamples: 3,
    heightSamples: 1,
    gridSamples: 0,
  },
  budgets: {
    recoveryAttempts: 1,
    maxRecoveryAttempts: 6,
    sameStrategyAttempts: 0,
    maxSameStrategyAttempts: 2,
  },
  history: [],
};

it('asks the recovery model for one allowed structured strategy', async () => {
  let body: { messages?: { content: unknown[] }[] } = {};
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                strategy: 'retry-height',
                reason: 'The measured height segment did not define a plane.',
                confidence: 0.86,
              }),
            },
          },
        ],
      }),
    );
  }) as typeof fetch;
  const advisor = createCalibrationRecoveryAdvisor({
    model,
    memory: new CalibrationRecoveryMemory(undefined),
    captureOverheadFrame: async () => Buffer.from('frame'),
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await expect(advisor.decide(evidence)).resolves.toEqual({
      strategy: 'retry-height',
      reason: 'The measured height segment did not define a plane.',
      confidence: 0.86,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(JSON.stringify(body)).toContain('retry-height');
  expect(JSON.stringify(body)).toContain('CALIBRATION_QUALITY');
  expect(JSON.stringify(body)).toContain('image_url');
});

it('falls back when the model chooses a strategy outside the failure policy', async () => {
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                strategy: 'retry-point',
                reason: 'Retry the point.',
                confidence: 0.9,
              }),
            },
          },
        ],
      }),
    )) as typeof fetch;
  const advisor = createCalibrationRecoveryAdvisor({
    model,
    memory: new CalibrationRecoveryMemory(undefined),
    captureOverheadFrame: async () => undefined,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await expect(advisor.decide(evidence)).resolves.toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('persists successful recovery outcomes by failure signature', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'recovery-memory-'));
  const path = join(directory, 'recovery.jsonl');
  const decision: CalibrationRecoveryDecision = {
    strategy: 'retry-height',
    reason: 'Retry the height segment.',
  };
  try {
    const first = new CalibrationRecoveryMemory(path);
    await first.record({
      evidence,
      decision,
      outcome: 'success',
    });
    await first.record({
      evidence,
      decision: { strategy: 'retry-screen', reason: 'Restart the screen.' },
      outcome: 'failure',
      failure: { code: 'TOUCH_CONTACT_LOST', message: 'Touch was lost.' },
    });

    const restarted = new CalibrationRecoveryMemory(path);
    await restarted.load();
    expect(restarted.statsFor(evidence)).toEqual({
      'retry-height': { successes: 1, failures: 0 },
      'retry-screen': { successes: 0, failures: 1 },
    });
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
