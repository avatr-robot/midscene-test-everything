import type { SingleReferenceProgress } from '@midscene/robotics-shared/assisted-contracts';
import { expect, it } from '@rstest/core';
import { singleReferenceGuidance } from '../../src/ui/calibration/single-reference-guidance';

const progress: SingleReferenceProgress = {
  screenId: 'screen-a',
  sessionId: 'session-1',
  phase: 'locating-tip',
  updatedAt: 1_700_000_001_000,
  visionRequest: { count: 2, startedAt: 1_700_000_000_500 },
  modelSummary: {
    text: '笔尖在屏幕上方',
    model: 'gpt-test',
    at: '2026-12-09T00:00:00.000Z',
    request: 2,
  },
  observation: {
    at: '2026-12-09T00:00:00.000Z',
    ok: true,
    targetVisible: true,
    tipVisible: true,
  },
  overheadTip: { x: 400, y: 200 },
};

it('adapts a live snapshot to the guidance the shared status UI reads', () => {
  expect(singleReferenceGuidance(progress, 'screen-a')).toEqual({
    screenId: 'screen-a',
    phase: 'locating-tip',
    visionRequest: progress.visionRequest,
    modelSummary: progress.modelSummary,
    observation: progress.observation,
    overheadTip: progress.overheadTip,
  });
});

it('keeps the guidance minimal before the first model round', () => {
  expect(
    singleReferenceGuidance(
      {
        screenId: 'screen-a',
        sessionId: 'session-1',
        phase: 'preparing',
        updatedAt: 1_700_000_000_000,
        visionRequest: { count: 0 },
      },
      'screen-a',
    ),
  ).toEqual({
    screenId: 'screen-a',
    phase: 'preparing',
    visionRequest: { count: 0 },
  });
});

it('keeps a confirmed empty tip reading instead of dropping the field', () => {
  expect(
    singleReferenceGuidance({ ...progress, overheadTip: null }, 'screen-a'),
  ).toMatchObject({ overheadTip: null });
});

it('ignores snapshots that belong to another screen', () => {
  expect(singleReferenceGuidance(progress, 'screen-b')).toBeUndefined();
});

it('shows nothing without a snapshot', () => {
  expect(singleReferenceGuidance(undefined, 'screen-a')).toBeUndefined();
});
