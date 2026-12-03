// Invoked explicitly by the Linux desktop job after screen-relay up.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type TestContext, test } from '@rstest/core';
import { request, startCli } from '../cli-harness';

const modelConfigured = [
  'MIDSCENE_MODEL_API_KEY',
  'MIDSCENE_MODEL_BASE_URL',
  'MIDSCENE_MODEL_NAME',
  'MIDSCENE_MODEL_FAMILY',
].every((name) => process.env[name]?.trim());

async function waitFor(
  check: () => unknown,
  description: string,
  timeout = 15000,
) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await delay(75);
  }
}

type BrowserEvent = { type: string; value?: string };
async function startDesktop(t: TestContext, useModel: boolean) {
  const url = await startCli(t, []);
  const screenshot = () => request(url, 'screenshot');
  const { width, height } = await screenshot();
  const html = await readFile(
    join(process.cwd(), 'tests/fixtures/desktop.html'),
  );
  const events: BrowserEvent[] = [];
  let targets: Record<string, [number, number]>;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/ready') targets = message.targets;
    else events.push(message);
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const profile = await mkdtemp(join(tmpdir(), 'relay-browser-'));
  const browserPid = Number(
    execFileSync(
      'screen-relay',
      [
        'run',
        '--',
        'google-chrome',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--kiosk',
        '--window-position=0,0',
        `--window-size=${width},${height}`,
        `--user-data-dir=${profile}`,
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ],
      { encoding: 'utf8' },
    ).trim(),
  );
  t.onTestFinished(async () => {
    if (browserPid > 1) {
      try {
        process.kill(browserPid, 'SIGTERM');
      } catch (error) {
        if (
          !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
        )
          throw error;
      }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  await waitFor(() => targets, 'browser fixture', 60000);

  const point = (name: string) => ({
    x: targets[name][0],
    y: targets[name][1],
  });
  const action = (name: string, body: object) =>
    request(url, `primitives/${name}`, body);
  const observed = (
    type: string,
    predicate: (event: BrowserEvent) => boolean = () => true,
  ) =>
    waitFor(
      () => events.some((event) => event.type === type && predicate(event)),
      type,
    );
  const { agentOverConnectProtocol } = await import('@midscene/connect');
  const agent = await agentOverConnectProtocol({
    url,
    agentOptions: {
      generateReport: useModel,
      modelConfig: useModel
        ? undefined
        : {
            MIDSCENE_MODEL_NAME: 'test-only',
            MIDSCENE_MODEL_FAMILY: 'qwen3-vl',
            MIDSCENE_MODEL_BASE_URL: 'http://127.0.0.1:1',
            MIDSCENE_MODEL_API_KEY: 'test-only',
          },
    },
  });
  t.onTestFinished(() => agent.destroy());
  return {
    agent,
    action,
    events,
    observed,
    point,
    screenshot,
    targets: targets!,
  };
}

test('packaged CLI drives a Chromium window on X11', async (t) => {
  const { agent, action, events, observed, point, screenshot, targets } =
    await startDesktop(t, false);
  const before = (await screenshot()).image;
  const locate = {
    prompt: 'text field',
    locatedPixelResult: { center: targets.input },
  };
  await agent.callActionInActionSpace('Tap', { locate });
  await observed('input-focused');
  await agent.callActionInActionSpace('Input', {
    value: '北京天气',
    mode: 'replace',
  });
  await observed('input', (event) => event.value === '北京天气');
  await agent.callActionInActionSpace('KeyboardPress', { keyName: 'Enter' });
  await observed('enter', (event) => event.value === '北京天气');
  for (const [name, target] of [
    ['hover', 'hover'],
    ['doubleClick', 'dblclick'],
    ['rightClick', 'rightclick'],
  ]) {
    await action(name, { point: point(target) });
    await observed(target);
  }
  const scrollTarget = {
    center: targets.scroll,
    rect: {
      left: point('scroll').x,
      top: point('scroll').y,
      width: 1,
      height: 1,
    },
  };
  await agent.callActionInActionSpace('Scroll', {
    scrollType: 'scrollToBottom',
    locate: {
      prompt: 'scrollable list',
      locatedPixelResult: scrollTarget,
    },
  });
  await observed('last-item-visible');
  await action('scroll', { direction: 'up', locate: scrollTarget });
  await observed('scroll-up');
  await action('dragAndDrop', {
    from: point('dragSource'),
    to: point('dropTarget'),
  });
  await observed('target-held');
  await observed('dropped');
  assert.ok(!events.some((event) => event.type === 'drag-lost-button'));
  await waitFor(
    async () => (await screenshot()).image !== before,
    'updated screenshot',
  );
}, 120000);

test.skipIf(!modelConfigured)(
  'model-driven aiAct and aiAssert',
  async (t) => {
    const { agent, events } = await startDesktop(t, true);
    await agent.aiAct(
      'Click the text field at the top, replace its contents with RELAY42, then press Enter.',
    );
    await agent.aiAssert(
      'The text field contains RELAY42 and the badge next to it reads ENTER:RELAY42.',
    );
    assert.equal(
      events.filter((event) => event.type === 'enter').at(-1)?.value,
      'RELAY42',
    );
  },
  360000,
);
