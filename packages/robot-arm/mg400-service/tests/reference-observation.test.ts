import { expect, it } from '@rstest/core';
import {
  SCREEN,
  renderFrame,
} from '../../arm-kit/tests/fixtures/perspective-frame';
import {
  fuseLandingPoint,
  measureCameraPlacement,
  parallaxBiasUnits,
  readReferenceLanding,
} from '../src/server/reference-landing';
import { verifyReferenceObservation } from '../src/server/reference-observation';

/** The five markers and the view this rig reported at 11:09:10. */
const recordedMarkers = [
  {
    id: 10,
    page: { x: 160.06, y: 120.02 },
    overhead: { x: 468.74, y: 862.15 },
  },
  {
    id: 11,
    page: { x: 840.31, y: 120.02 },
    overhead: { x: 470.77, y: 639.15 },
  },
  {
    id: 12,
    page: { x: 840.31, y: 880.12 },
    overhead: { x: 780.06, y: 621.89 },
  },
  { id: 14, page: { x: 300.1, y: 500.07 }, overhead: { x: 636.18, y: 804.26 } },
  {
    id: 15,
    page: { x: 700.26, y: 500.07 },
    overhead: { x: 627.21, y: 672.86 },
  },
].map((marker) => {
  const left = marker.page.x - 72;
  const top = marker.page.y - 34;
  return {
    ...marker,
    pageCorners: [
      { x: left, y: top },
      { x: left + 144, y: top },
      { x: left + 144, y: top + 68 },
      { x: left, y: top + 68 },
    ],
  };
});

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
  // A parallel pair pins one direction only. The tip still supplies the other,
  // so the search keeps a point instead of failing the screen outright.
  expect(parallel.issue).toBeUndefined();
  expect(parallel.degraded).toBe(true);
  expect(parallel.warnings).toContain('intersection-angle');
  // Both views see the shaft along one line: the fix is to separate the
  // cameras, so the advice names the eye-level one instead of the overhead.
  expect(parallel.warnings).toContain('narrow-two-view');
  expect(parallel.point?.x).toBeGreaterThan(485);
  expect(parallel.point?.x).toBeLessThan(515);
  expect(parallel.point?.y).toBeGreaterThan(480);
  expect(parallel.point?.y).toBeLessThan(510);
  // The free direction is as wide as the tip prior, so this can steer but must
  // never pass the centring check.
  expect(parallel.measurementRadius).toBeGreaterThan(75);
});

it('keeps a landing when the eye-level camera decodes no markers', () => {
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
  const landing = readReferenceLanding(
    { detail: false, confirmHover: false, markers },
    {
      ...reading,
      overheadTip: { x: 350, y: 350 },
      overheadShaft: { x: 200, y: 350 },
      sideTip: { x: 600, y: 700 },
      sideShaft: { x: 600, y: 500 },
    },
    { points: new Map(), corners: new Map(), ambiguous: new Set<number>() },
  );
  // The eye-level camera is only needed for the gap: its markers are optional.
  expect(landing.issue).toBeUndefined();
  expect(landing.degraded).toBe(true);
  expect(landing.point?.x).toBeGreaterThan(485);
  expect(landing.point?.x).toBeLessThan(515);
  expect(landing.point?.y).toBeCloseTo(500, 0);
  expect(landing.measurementRadius).toBeGreaterThan(75);
});

it('keeps one page epoch when the eye-level camera resolves no markers', () => {
  const session = {};
  const noSideMarkers = {
    points: new Map(),
    corners: new Map(),
    ambiguous: new Set<number>(),
  };
  const check = {
    detail: false,
    confirmHover: false,
    markers: recordedMarkers,
  };
  const evidence = {
    ...reading,
    overheadTip: { x: 520, y: 340 },
    overheadShaft: { x: 380, y: 340 },
    sideTip: { x: 600, y: 700 },
    sideShaft: { x: 600, y: 500 },
  };
  const first = readReferenceLanding(
    check,
    evidence,
    noSideMarkers,
    undefined,
    undefined,
    session,
  );
  const second = readReferenceLanding(
    check,
    evidence,
    noSideMarkers,
    undefined,
    undefined,
    session,
  );
  // The overhead markers alone fix the page frame, so the motion model and the
  // landing probe stay available even without a side homography.
  expect(first.mappingEpoch).toBeDefined();
  expect(second.mappingEpoch).toBe(first.mappingEpoch);

  const moved = recordedMarkers.map((marker) => ({
    ...marker,
    overhead: { x: marker.overhead.x + 60, y: marker.overhead.y },
  }));
  const third = readReferenceLanding(
    { ...check, markers: moved },
    evidence,
    noSideMarkers,
    undefined,
    undefined,
    session,
  );
  expect(third.mappingEpoch).toBeGreaterThan(first.mappingEpoch!);
});

it('measures how far the overhead camera is from a top-down view', () => {
  const placement = measureCameraPlacement(recordedMarkers, {
    width: 1920,
    height: 1080,
  });
  // The recorded rig viewed the screen at about 20 degrees, not overhead.
  expect(placement?.anisotropy).toBeCloseTo(2.87, 1);
  expect(placement?.elevationDeg).toBeCloseTo(20.4, 0);
  // A true top-down view images a square marker as a square, so the two page
  // axes must share one scale once the marker's own aspect is accounted for.
  const topDown = recordedMarkers.map((marker) => ({
    ...marker,
    overhead: {
      x: 500 + (marker.page.x - 500) * (68 / 144),
      y: 500 + (marker.page.y - 500),
    },
  }));
  const square = measureCameraPlacement(topDown, {
    width: 1000,
    height: 1000,
  });
  expect(square?.anisotropy).toBeCloseTo(1, 1);
  expect(square?.elevationDeg).toBeCloseTo(90, 0);
});

it('flags the oblique overhead camera when the landing degrades', () => {
  const landing = readReferenceLanding(
    { detail: false, confirmHover: false, markers: recordedMarkers },
    {
      targetVisible: true,
      tipVisible: true,
      viewClear: true,
      confidence: 0.9,
      overheadTip: { x: 471, y: 385 },
      overheadShaft: { x: 454, y: 93 },
      sideTip: { x: 745, y: 216 },
      sideShaft: { x: 751, y: 60 },
    },
    // No side markers: the side line cannot be placed on the page at all.
    { points: new Map(), corners: new Map(), ambiguous: new Set<number>() },
    undefined,
    {},
    undefined,
    { width: 1920, height: 1080 },
  );
  expect(landing.degraded).toBe(true);
  expect(landing.point).toBeDefined();
  expect(landing.warnings).toContain('oblique-overhead');
  expect(landing.diagnostics?.placement?.elevationDeg).toBeLessThan(56);
});

it('bounds the hover parallax from the measured elevation', () => {
  const screen = { widthMm: 69, heightMm: 147 };
  // This rig: 5 mm of hover at 20 degrees reads as ~13 mm of ground offset.
  expect(parallaxBiasUnits(20.4, screen)).toBeCloseTo(195, 0);
  // A camera that really looks down keeps the same hover nearly free.
  expect(parallaxBiasUnits(70, screen)).toBeLessThan(40);
  expect(parallaxBiasUnits(90, screen)).toBeCloseTo(0, 5);
});

it('uses the physical screen size to weight the tip pixel', () => {
  const landing = readReferenceLanding(
    {
      detail: false,
      confirmHover: false,
      markers: recordedMarkers,
      screenMm: { widthMm: 69, heightMm: 147 },
    },
    {
      targetVisible: true,
      tipVisible: true,
      viewClear: true,
      confidence: 0.9,
      overheadTip: { x: 471, y: 385 },
      overheadShaft: { x: 454, y: 93 },
      sideTip: { x: 745, y: 216 },
      sideShaft: { x: 751, y: 60 },
    },
    { points: new Map(), corners: new Map(), ambiguous: new Set<number>() },
    undefined,
    {},
    undefined,
    { width: 1920, height: 1080 },
  );
  expect(landing.degraded).toBe(true);
  // The bound is measured, not the nominal 120 page units.
  expect(landing.biasBound).toBeCloseTo(196, 0);
  expect(landing.measurementRadius).toBeGreaterThan(landing.biasBound ?? 0);
});

it('fuses the shallow pair this rig produced instead of giving up', () => {
  // Recorded at 11:09:10: two page lines 8.14 degrees apart and the tip pixel.
  const fused = fuseLandingPoint({
    tip: { x: 1829.1, y: 114.1 },
    lines: [
      {
        view: 'overhead',
        normal: { x: -0.0433, y: -0.9991 },
        offset: -193.8,
        noise: 15.8,
      },
      {
        view: 'side',
        normal: { x: -0.0985, y: 0.9951 },
        offset: -39.06,
        noise: 11.7,
      },
    ],
  });
  expect(fused).toBeDefined();
  // Between the intersection (1638,123) and the tip pixel (1829,114).
  expect(fused?.point.x).toBeGreaterThan(1600);
  expect(fused?.point.x).toBeLessThan(1850);
  expect(Math.abs((fused?.point.y ?? 0) - 127)).toBeLessThan(10);
  expect(fused?.evidence).toBe('tip+axis');
  // A shallow pair only pins the common normal, so one axis stays wide.
  expect(fused?.sigma.xx).toBeGreaterThan((fused?.sigma.yy ?? 0) * 4);
  expect(fused?.radius).toBeGreaterThan(200);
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

it.each([
  [
    { x: 600, y: 450 },
    { x: 526.09, y: 386.94 },
  ],
  [
    { x: 990, y: 980 },
    { x: 520, y: 390 },
  ],
  [null, { x: 520, y: 390 }],
] as const)(
  'refines only a consistent overhead tip during the clearance read (%j)',
  async (overheadDetailTip, expected) => {
    const overhead = await renderFrame({ screen: SCREEN });
    const response = reply(
      JSON.stringify({
        ...reading,
        overheadTip: { x: 520, y: 390 },
        overheadDetailTip,
        sideTip: { x: 120, y: 380 },
        travelClearance: 'clear',
      }),
    );
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.messages[0].content).toContain(
        'Image 3 is an original-resolution crop',
      );
      expect(body.messages[1].content).toHaveLength(3);
      return response(url, init);
    }) as typeof fetch;
    const result = await verifyReferenceObservation(
      {
        ...observation,
        overhead,
        clearanceCheck: { detail: false },
        overheadTipDetail: { hint: { x: 500, y: 400 } },
      },
      model,
      undefined,
      fetchImpl,
    );

    expect(result.overheadTip?.x).toBeCloseTo(expected.x, 2);
    expect(result.overheadTip?.y).toBeCloseTo(expected.y, 2);
    expect(result.travelClearance).toBe('clear');
  },
);

it('maps a clipped overhead crop back to the full frame without granting clearance', async () => {
  const overhead = await renderFrame({ screen: SCREEN });
  const response = reply(
    JSON.stringify({
      overheadDetailTip: { x: 400, y: 640 },
      travelClearance: 'clear',
    }),
  );
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body.messages[1].content).toHaveLength(1);
    return response(url, init);
  }) as typeof fetch;
  const result = await verifyReferenceObservation(
    {
      ...observation,
      overhead,
      side: undefined,
      clearanceCheck: { detail: false },
      overheadTipDetail: { hint: { x: 60, y: 930 }, only: true },
    },
    model,
    undefined,
    fetchImpl,
  );

  expect(result.overheadTip).toEqual({ x: 76.25, y: 928 });
  expect(result.travelClearance).toBeUndefined();
  expect(result.hovering).toBe(false);
});

it.each([
  ['clear', true, 20, 'clear'],
  ['clear', false, 20, 'unknown'],
  ['clear', true, -1, 'unknown'],
  ['clear', true, 1, 'unknown'],
  ['too-low', true, 20, 'too-low'],
  ['unknown', true, 20, 'unknown'],
] as const)(
  'checks %s against current visibility %s and measured gap %s',
  async (reported, viewClear, targetGlassGapMm, expected) => {
    const result = await verifyReferenceObservation(
      {
        ...observation,
        clearanceCheck: {
          detail: true,
          operatorConfirmedHeight: true,
          targetGlassGapMm,
        },
      },
      model,
      undefined,
      reply(
        JSON.stringify({
          ...reading,
          viewClear,
          sideTip: { x: 200, y: 350 },
          travelClearance: reported,
        }),
      ),
    );
    expect(result.travelClearance).toBe(expected);
  },
);

it('uses the measured height and prior views for comparison while requiring current clearance', async () => {
  const earlier = {
    overhead: { jpeg: Buffer.from('earlier overhead') },
    side: { jpeg: Buffer.from('earlier side') },
    deltaZMm: -0.12,
  };
  let body: {
    messages?: { content: string | { image_url: { url: string } }[] }[];
  } = {};
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              ...reading,
              sideTip: { x: 120, y: 380 },
              travelClearance: 'unknown',
            }),
          },
        },
      ],
    });
  }) as typeof fetch;
  const result = await verifyReferenceObservation(
    {
      ...observation,
      clearanceCheck: { detail: true },
      clearanceReference: earlier,
    },
    model,
    undefined,
    fetchImpl,
  );

  expect(body.messages?.[0]?.content).toContain('Images 3 and 4');
  expect(body.messages?.[0]?.content).toContain('-0.12 mm');
  expect(body.messages?.[1]?.content).toEqual(
    [
      observation.overhead,
      observation.side,
      earlier.overhead,
      earlier.side,
    ].map(({ jpeg }) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` },
    })),
  );
  expect(result.travelClearance).toBe('unknown');
});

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
