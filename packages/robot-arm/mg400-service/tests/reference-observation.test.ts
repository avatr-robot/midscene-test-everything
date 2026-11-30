import { expect, it } from '@rstest/core';
import { readReferenceLanding } from '../src/server/reference-landing';
import { verifyReferenceObservation } from '../src/server/reference-observation';

const model = {
  provider: 'OpenRouter',
  modelName: 'vision-model',
  modelFamily: 'qwen3-vl',
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
};

const observation = {
  overhead: { jpeg: Buffer.from('overhead') },
  side: { jpeg: Buffer.from('side') },
  targetOutline: {
    topLeft: { x: 10, y: 20 },
    topRight: { x: 110, y: 20 },
    bottomRight: { x: 110, y: 220 },
    bottomLeft: { x: 10, y: 220 },
  },
  centered: false,
  trackOverheadTip: true,
  signal: new AbortController().signal,
};

const reading = {
  targetVisible: true,
  tipVisible: true,
  viewClear: true,
  visibleGapAboveTarget: true,
  aboveScreens: true,
  confidence: 0.91,
  overheadTip: { x: 520, y: 340 },
};

function reply(content: string, status = 200) {
  return (async () =>
    new Response(
      status === 200
        ? JSON.stringify({ choices: [{ message: { content } }] })
        : content,
      { status },
    )) as typeof fetch;
}

it('returns the eye-level reading the preview overlays', async () => {
  const result = await verifyReferenceObservation(
    observation,
    model,
    undefined,
    reply(JSON.stringify(reading)),
  );

  expect(result.hovering).toBe(true);
  expect(result.aboveScreens).toBe(true);
  expect(result.overheadTip).toEqual({ x: 520, y: 340 });
  expect(result.debug).toMatchObject({
    ok: true,
    model: 'vision-model',
    targetVisible: true,
    tipVisible: true,
    viewClear: true,
    visibleGapAboveTarget: true,
    aboveScreens: true,
    confidence: 0.91,
    overheadTip: { x: 520, y: 340 },
  });
});

it('reports an off-screen tip that still needs lifting instead of rejecting it', async () => {
  const result = await verifyReferenceObservation(
    observation,
    model,
    undefined,
    reply(JSON.stringify({ ...reading, aboveScreens: false })),
  );
  expect(result.aboveScreens).toBe(false);
  expect(result.debug.aboveScreens).toBe(false);
});

it('uses both stylus axes to find the landing even when the overhead tip appears centered', () => {
  const markers = [
    { x: 100, y: 100 },
    { x: 900, y: 100 },
    { x: 900, y: 900 },
    { x: 100, y: 900 },
  ].map((page, id) => ({
    id,
    page,
    pageCorners: [
      [-25, -25],
      [25, -25],
      [25, 25],
      [-25, 25],
    ].map(([dx, dy]) => ({ x: page.x + dx, y: page.y + dy })),
    overhead: { x: 100 + page.x * 0.5, y: 100 + page.y * 0.5 },
  }));
  const sideImage = ({ x, y }: { x: number; y: number }) => ({
    x: 50 + x * 0.6,
    y: 180 + y * 0.45,
  });
  const sideMarkers = {
    points: new Map(markers.map(({ id, page }) => [id, sideImage(page)])),
    corners: new Map(
      markers.map(({ id, pageCorners }) => [id, pageCorners.map(sideImage)]),
    ),
    ambiguous: new Set<number>(),
  };
  const check = { detail: false, confirmHover: false, markers };
  const evidence = {
    ...reading,
    overheadTip: { x: 350, y: 350 },
    overheadShaft: { x: 200, y: 350 },
    sideTip: { x: 410, y: 370 },
    sideShaft: { x: 410, y: 200 },
  };
  const landing = readReferenceLanding(check, evidence, sideMarkers);
  expect(landing.point?.x).toBeCloseTo(600);
  expect(landing.point?.y).toBeCloseTo(500);
  expect(landing.overhead?.landing?.x).toBeCloseTo(400);
  expect(landing.diagnostics?.sideProjection).toBe('marker-corners');

  const parallel = readReferenceLanding(
    check,
    {
      ...evidence,
      sideTip: { x: 300, y: 400 },
      sideShaft: { x: 150, y: 400 },
    },
    sideMarkers,
  );
  expect(parallel.issue).toBe('unstable-intersection');
  expect(parallel.point).toBeUndefined();
});

it.each([
  ['clear', {}, 'clear'],
  ['too-low', {}, 'too-low'],
  ['unknown', {}, 'unknown'],
  [undefined, { aboveScreens: false }, 'unknown'],
  ['too-low', { tipVisible: false }, 'unknown'],
  ['too-low', { confidence: 0.4 }, 'unknown'],
  ['clear', { sideTip: null }, 'unknown'],
] as const)(
  'checks travel clearance independently of hovering and the overhead tip (%s, %j)',
  async (travelClearance, evidence, expected) => {
    const result = await verifyReferenceObservation(
      { ...observation, clearanceCheck: { detail: false } },
      model,
      undefined,
      reply(
        JSON.stringify({
          targetVisible: true,
          tipVisible: true,
          viewClear: true,
          sideTip: { x: 120, y: 380 },
          confidence: 0.91,
          travelClearance,
          ...evidence,
        }),
      ),
    );

    expect(result.travelClearance).toBe(expected);
    expect(result.hovering).toBe(false);
    expect(result.debug.travelClearance).toBe(expected);
  },
);

it('asks only for the overhead tip when the search needs a bearing', async () => {
  let body: { max_tokens?: number; messages?: { content: unknown[] }[] } = {};
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                overheadTip: { x: 120, y: 800 },
                confidence: 0.7,
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const result = await verifyReferenceObservation(
    { ...observation, side: undefined, tipOnly: true },
    model,
    undefined,
    fetchImpl,
  );

  expect(result).toMatchObject({
    overheadTip: { x: 120, y: 800 },
    hovering: false,
  });
  // One image, and a budget that still leaves room for a model that reasons.
  expect(body.messages?.[1]?.content).toHaveLength(1);
  expect(body.max_tokens).toBe(400);
});

it('retries once when the answer drops the stylus tip', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    const content =
      calls === 1
        ? { ...reading, overheadTip: null }
        : { ...reading, overheadTip: { x: 430, y: 610 } };
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(content) } }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const result = await verifyReferenceObservation(
    observation,
    model,
    undefined,
    fetchImpl,
  );

  expect(calls).toBe(2);
  expect(result.overheadTip).toEqual({ x: 430, y: 610 });
});

it('retries one unparsable answer before failing the call', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'I cannot tell.' } }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  await expect(
    verifyReferenceObservation(observation, model, undefined, fetchImpl),
  ).rejects.toMatchObject({
    message:
      'The model did not return usable JSON. Check that it supports vision JSON output.',
    details: { modelFailure: 'response' },
  });
  expect(calls).toBe(2);
});

it('accepts a retry when the first attempt was a server error', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return calls === 1
      ? new Response('upstream failure', { status: 500 })
      : new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(reading) } }],
          }),
          { status: 200 },
        );
  }) as typeof fetch;

  const result = await verifyReferenceObservation(
    observation,
    model,
    undefined,
    fetchImpl,
  );
  expect(calls).toBe(2);
  expect(result.debug).toMatchObject({ ok: true });
});

it('does not retry a rejected API key', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response('bad key', { status: 401 });
  }) as typeof fetch;

  await expect(
    verifyReferenceObservation(observation, model, undefined, fetchImpl),
  ).rejects.toMatchObject({
    message: 'The model rejected the API key. Check the model settings.',
    details: { modelFailure: 'auth' },
  });
  expect(calls).toBe(1);
});

it('reports a truncated transport as a timeout', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new DOMException('This operation was aborted', 'AbortError');
  }) as typeof fetch;

  await expect(
    verifyReferenceObservation(observation, model, undefined, fetchImpl),
  ).rejects.toMatchObject({
    message: 'The model did not answer in time. Check the network and retry.',
    details: { modelFailure: 'timeout' },
  });
  expect(calls).toBe(2);
});

it('reports which observation the model rejected', async () => {
  await expect(
    verifyReferenceObservation(
      observation,
      model,
      undefined,
      reply(
        JSON.stringify({
          ...reading,
          tipVisible: false,
          visibleGapAboveTarget: false,
          confidence: 0.42,
        }),
      ),
    ),
  ).rejects.toMatchObject({
    details: {
      referenceObservation: {
        ok: false,
        targetVisible: true,
        tipVisible: false,
        confidence: 0.42,
      },
    },
  });
});
