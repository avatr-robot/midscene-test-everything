import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from '@rstest/core';

export async function startCli(
  t: TestContext,
  args: string[],
  env: Record<string, string> = {},
) {
  const cli = process.env.SCREEN_RELAY_TEST_CLI ?? resolve('dist/cli.js');
  const child = spawn(process.execPath, [cli, '--port', '0', ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  t.onTestFinished(async () => {
    child.kill();
    await exit;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith('Connect URL: '))
      return line.slice('Connect URL: '.length);
  }
  throw new Error(`CLI exited before serving: ${stderr}`);
}

export async function request(url: string, route: string, body?: unknown) {
  const response = await fetch(
    `${url}/api/${route}`,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
