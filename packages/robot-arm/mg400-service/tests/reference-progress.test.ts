import { expect, it } from '@rstest/core';
import { ReferenceProgressStore } from '../src/server/reference-progress';

it('publishes the live search rounds and removes them when the search ends', () => {
  const store = new ReferenceProgressStore();
  const progress = store.begin('screen-a', 'session-1');

  expect(store.get('screen-a')).toBe(progress);
  expect(progress.phase).toBe('preparing');

  store.phase(progress, 'locating-tip');
  store.requestStarted(progress, 1);
  store.summarized(progress, {
    text: 'tip above the screen',
    model: 'm',
    request: 1,
  });
  store.observed(progress, { overheadTip: { x: 420, y: 300 } });

  const live = store.get('screen-a');
  expect(live?.phase).toBe('locating-tip');
  expect(live?.visionRequest).toEqual({
    count: 1,
    startedAt: expect.any(Number),
  });
  expect(live?.modelSummary).toEqual({
    text: 'tip above the screen',
    model: 'm',
    request: 1,
    at: expect.any(String),
  });
  expect(live?.overheadTip).toEqual({ x: 420, y: 300 });

  store.end('screen-a', 'session-1');
  expect(store.get('screen-a')).toBeUndefined();
});

it('keeps the entry while a different session still owns it', () => {
  const store = new ReferenceProgressStore();
  const progress = store.begin('screen-a', 'session-1');

  store.end('screen-a', 'session-2');
  expect(store.get('screen-a')).toBe(progress);
});

it('does not let an abandoned search erase the next one', () => {
  const store = new ReferenceProgressStore();
  store.begin('screen-a', 'session-1');
  const next = store.begin('screen-a', 'session-2');

  store.end('screen-a', 'session-1');
  expect(store.get('screen-a')).toBe(next);
});

it('records the latest model reading for the preview overlay', () => {
  const store = new ReferenceProgressStore();
  const progress = store.begin('screen-a', 'session-1');

  store.observed(progress, { overheadTip: null });
  expect(store.get('screen-a')?.overheadTip).toBeNull();

  store.observed(progress, { overheadTip: { x: 1, y: 2 } });
  expect(store.get('screen-a')?.overheadTip).toEqual({ x: 1, y: 2 });
});
