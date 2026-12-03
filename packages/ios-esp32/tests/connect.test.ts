import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { onTestFinished, test } from '@rstest/core';

import ts from 'typescript';

const fixture = ts.transpileModule(
  await readFile(join(import.meta.dirname, 'fixtures/esp32agent.ts'), 'utf8'),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;

const explicitDevice = 'user-supplied-selector';

async function startBridge(
  scenario: 'recover' | 'timeout' | 'single' | 'empty' | 'multiple',
  ...flags: string[]
) {
  const directory = await mkdtemp(join(tmpdir(), 'midscene-esp32-test-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, 'commands.jsonl');
  const esp32agent = join(directory, 'esp32agent');
  await writeFile(esp32agent, fixture, { mode: 0o755 });
  const child = spawn(
    process.execPath,
    [
      join(import.meta.dirname, '../dist/commands.js'),
      ...(scenario === 'recover' || scenario === 'timeout'
        ? ['--device', explicitDevice]
        : []),
      '--port',
      '0',
      ...flags,
    ],
    {
      env: {
        ...process.env,
        ESP32AGENT_DEVICE: '',
        PATH: `${directory}${delimiter}${process.env.PATH}`,
        MIDSCENE_TEST_ESP32_LOG: log,
        MIDSCENE_TEST_ESP32_SCENARIO: scenario,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = once(child, 'close');
  onTestFinished(async () => {
    child.kill();
    await exited;
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5_000) }),
    exited.then(([code]) => {
      throw new Error(`Connect server exited (${code}). ${stderr}`);
    }),
  ]);
  const url = line.match(/^Connect URL: (.+)$/)?.[1];
  assert.ok(url, `Expected the Connect URL, got ${line}`);

  return {
    request(
      path: string,
      body?: Record<string, unknown>,
      headers?: Record<string, string>,
    ) {
      const init = body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
          }
        : headers
          ? { headers }
          : undefined;
      return fetch(`${url}/api${path}`, {
        ...init,
        signal: AbortSignal.timeout(6_000),
      });
    },
    async commands(): Promise<string[][]> {
      return (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
  };
}

test('serves a recovered screenshot and sends each requested gesture once', async () => {
  const bridge = await startBridge('recover');
  const info = await (await bridge.request('/info')).json();
  assert.equal(info.pointerType, 'touch');

  const first = await (await bridge.request('/screenshot')).json();
  assert.equal(first.width, 100);
  assert.equal(first.height, 200);
  assert.deepEqual(await (await bridge.request('/size')).json(), {
    width: 100,
    height: 200,
  });
  assert.equal(
    (await bridge.request('/primitives/tap', { point: { x: 25.4, y: 50.6 } }))
      .status,
    200,
  );
  const recovered = await (await bridge.request('/screenshot')).json();
  assert.match(recovered.image, /^data:image\/png;base64,/);
  assert.equal(
    (await bridge.request('/primitives/scroll', { direction: 'down' })).status,
    200,
  );

  const commands = await bridge.commands();
  assert.deepEqual(
    commands
      .filter(([command]) => command !== 'device')
      .map(([command]) => command),
    ['version', 'screenshot', 'io', 'screenshot', 'screenshot', 'io'],
  );
  assert.deepEqual(
    commands.filter(([command]) => command === 'io'),
    [
      ['io', '--device', explicitDevice, '--', 'tap', '25,51'],
      ['io', '--device', explicitDevice, '--', 'swipe', '50,160,50,40'],
    ],
  );
});

test('bounds the time spent in a slow screenshot retry', async () => {
  const bridge = await startBridge('timeout', '--stale-retry-ms', '2000');
  const result = await bridge.request('/screenshot');
  assert.equal(result.status, 500);
  assert.match((await result.json()).error, /within 2s/);
  assert.equal(
    (await bridge.commands()).filter(([command]) => command === 'screenshot')
      .length,
    2,
  );
});

test('exposes keyboard actions together and validates text before replacing it', async () => {
  const bridge = await startBridge('recover');
  const { primitives } = await (await bridge.request('/info')).json();
  for (const primitive of ['keyboardPress', 'clearInput', 'typeText']) {
    assert.ok(primitives.includes(primitive));
  }
  const invalid = await bridge.request('/primitives/typeText', {
    text: '电池',
    replace: true,
  });
  assert.equal(invalid.status, 500);
  assert.match((await invalid.json()).error, /printable ASCII/);
  assert.equal(
    (
      await bridge.request('/primitives/typeText', {
        text: '--hello',
        replace: true,
        autoDismissKeyboard: true,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await bridge.request('/primitives/keyboardPress', {
        key: 'Control + Return',
      })
    ).status,
    200,
  );
  const commands = (await bridge.commands()).filter(
    ([command]) => command === 'io',
  );
  assert.deepEqual(
    commands.map((args) => args.slice(args.indexOf('--') + 1)),
    [
      ['keys', 'cmd+a'],
      ['text', '--hello'],
      ['keys', 'ctrl+enter'],
    ],
  );
});

test('selects the only online paired board and sends gestures to it', async () => {
  const bridge = await startBridge('single');
  assert.equal(
    (await bridge.request('/primitives/tap', { point: { x: 1, y: 2 } })).status,
    200,
  );
  assert.deepEqual(
    (await bridge.commands()).filter(([command]) => command !== 'device'),
    [
      ['devices'],
      ['version'],
      ['io', '--device', '0123456789ab', '--', 'tap', '1,2'],
    ],
  );
});

test('explains how to connect when no paired board is available', async () => {
  await assert.rejects(
    startBridge('empty'),
    /No online, paired iPhone boards found/,
  );
});

test('lists candidate IDs for non-interactive callers with multiple boards', async () => {
  await assert.rejects(
    startBridge('multiple'),
    /--device <id>[\s\S]*0123456789ab[\s\S]*000000002222/,
  );
});

test('enforces --token on API requests when provided', async () => {
  const bridge = await startBridge('recover', '--token', 'secret-token');
  assert.equal((await bridge.request('/info')).status, 401);
  assert.equal(
    (
      await bridge.request('/info', undefined, {
        Authorization: 'Bearer secret-token',
      })
    ).status,
    200,
  );
});
