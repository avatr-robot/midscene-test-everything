import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isCancel, select } from '@clack/prompts';
import { execa } from 'execa';

const commandTimeoutMs = 75_000;

class CommandTimeout extends Error {}

function responseFrom(stdout: string): {
  status?: string;
  data?: unknown;
  error?: string;
} | null {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

async function run(args: string[], timeout = commandTimeoutMs) {
  const result = await execa('esp32agent', args, {
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
    reject: false,
  });
  if ('code' in result && result.code === 'ENOENT') {
    throw new Error(
      'esp32agent was not found on PATH. Install ESP32 Agent CLI first.',
    );
  }
  if (result.timedOut)
    throw new CommandTimeout(`esp32agent ${args[0]} timed out.`);

  const response = responseFrom(result.stdout);
  if (result.failed) {
    const detail = response?.error || result.stderr.trim();
    throw new Error(detail || `esp32agent ${args[0]} failed.`);
  }
  if (response?.status !== 'ok') {
    throw new Error(
      response?.error || `Invalid response from esp32agent ${args[0]}.`,
    );
  }
  return response.data;
}

interface Board {
  id: string;
  name: string;
  platform: string;
  state: string;
  paired: boolean;
}

type DeviceIdentity = { id: string; name?: string };

export async function resolveDevice(
  configured?: string,
): Promise<DeviceIdentity> {
  if (configured !== undefined) return { id: configured };
  if (process.env.ESP32AGENT_DEVICE)
    return { id: process.env.ESP32AGENT_DEVICE };
  const result = (await run(['devices'])) as { devices?: Board[] } | undefined;
  if (!Array.isArray(result?.devices)) {
    throw new Error('esp32agent devices returned an invalid device list.');
  }
  const boards = result.devices.filter(
    (board) =>
      board.platform === 'ios' &&
      board.state === 'online' &&
      board.paired &&
      board.id,
  );
  if (!boards.length) {
    throw new Error(
      'No online, paired iPhone boards found. Power on the board, run `esp32agent pair` if needed, then run `esp32agent devices`.',
    );
  }
  if (boards.length === 1) return boards[0];

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const list = boards
      .map((board) => `${board.name} (${board.id})`)
      .join('\n');
    throw new Error(
      `Multiple boards available. Pass --device <id> or set ESP32AGENT_DEVICE:\n${list}`,
    );
  }
  const choice = await select({
    message: 'Select an iPhone board',
    options: boards.map((board) => ({
      value: board,
      label: board.name,
      hint: board.id,
    })),
  });
  if (isCancel(choice)) throw new Error('Device selection cancelled.');
  return choice;
}

export async function getBoardIdentity(device: string) {
  return (await run(['device', 'info', '--device', device], 5000)) as
    | Partial<DeviceIdentity>
    | undefined;
}

export type ScreenSize = { width: number; height: number };
type ScreenshotMetadata = ScreenSize & { stale?: boolean };

function screenshotMetadata(data: unknown): ScreenshotMetadata {
  const meta = data as Partial<ScreenshotMetadata> | null | undefined;
  if (
    typeof meta?.width !== 'number' ||
    !Number.isSafeInteger(meta.width) ||
    meta.width <= 0 ||
    typeof meta.height !== 'number' ||
    !Number.isSafeInteger(meta.height) ||
    meta.height <= 0
  ) {
    throw new Error('esp32agent returned invalid screenshot dimensions.');
  }
  return { width: meta.width, height: meta.height, stale: meta.stale };
}

export function createEsp32Agent(device: string, staleRetryMs: number) {
  const deviceArgs = ['--device', device];
  async function screenshot() {
    const directory = await mkdtemp(join(tmpdir(), 'midscene-esp32-'));
    try {
      async function capture(attempt: number, timeout?: number) {
        // File output preserves the JSON stale flag and keeps the native pixel dimensions.
        const file = join(directory, `screen-${attempt}.jpg`);
        const { stale, width, height } = screenshotMetadata(
          await run(
            ['screenshot', ...deviceArgs, '--format', 'jpeg', '--output', file],
            timeout,
          ),
        );
        return stale
          ? undefined
          : { image: await readFile(file), width, height };
      }

      const initial = await capture(0);
      if (initial) return initial;

      const deadline = performance.now() + staleRetryMs;
      for (let attempt = 1; ; attempt += 1) {
        const remainingBeforeSleep = deadline - performance.now();
        if (remainingBeforeSleep < 1) break;
        const delay = Math.min(attempt * 1_000, 3_000);
        // Leave enough budget for the retry capture instead of sleeping until the deadline expires.
        const sleepMs = Math.min(delay, Math.floor(remainingBeforeSleep / 2));
        if (sleepMs > 0) await sleep(sleepMs);
        const timeout = Math.floor(deadline - performance.now());
        if (timeout < 1) break;
        try {
          const frame = await capture(attempt, timeout);
          if (frame) return frame;
        } catch (error) {
          if (error instanceof CommandTimeout) break;
          throw error;
        }
      }
      throw new Error(
        `Screen Mirroring did not deliver a fresh screenshot within ${staleRetryMs / 1_000}s. Try another screenshot or reconnect Screen Mirroring on the iPhone.`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  return {
    async checkInstalled() {
      await run(['version'], 5_000);
    },
    screenshot,
    async io(command: string, args: string[], flags: string[] = []) {
      // Pass text and coordinates as positional arguments even if they start with '-'.
      await run(['io', ...deviceArgs, ...flags, '--', command, ...args]);
    },
  };
}
