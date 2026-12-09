import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import sharp from 'sharp';
import type { ScreenFrame } from '../types.js';
import type { PreviewReader, ScreenSession } from './source.js';

const execute = promisify(execFile);

export interface SimulatorDevice {
  id: string;
  name: string;
  modelName?: string;
  runtime?: string;
}

interface SimctlDeviceEntry {
  udid?: string;
  name?: string;
  state?: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

function formatRuntime(runtimeKey: string): string | undefined {
  const match = runtimeKey.match(/SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)/);
  if (!match) return undefined;
  return `${match[1]} ${match[2]}.${match[3]}`;
}

export async function listSimulators(): Promise<SimulatorDevice[]> {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout } = await execute(
      '/usr/bin/xcrun',
      ['simctl', 'list', 'devices', 'booted', '--json'],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      devices?: Record<string, SimctlDeviceEntry[]>;
    };
    const results: SimulatorDevice[] = [];
    for (const [runtimeKey, entries] of Object.entries(parsed.devices ?? {})) {
      if (!Array.isArray(entries)) continue;
      const runtime = formatRuntime(runtimeKey);
      for (const entry of entries) {
        if (
          entry.state !== 'Booted' ||
          entry.isAvailable === false ||
          !entry.udid ||
          !entry.name
        )
          continue;
        results.push({
          id: entry.udid,
          name: runtime ? `${entry.name} (${runtime})` : entry.name,
          modelName: entry.name,
          runtime,
        });
      }
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    const err = error as Error & { killed?: boolean; stderr?: string };
    const detail = err.stderr?.trim() || err.message || String(error);
    if (/ENOENT|unable to find utility "simctl"/i.test(detail)) return [];
    throw new Error(
      `无法列出 iOS 模拟器：${err.killed ? `命令超时 (${detail})` : detail}`,
    );
  }
}

export async function captureSimulatorFrame(
  udid: string,
  timeoutMs = 15_000,
): Promise<{ jpeg: Buffer; width: number; height: number }> {
  const file = join(tmpdir(), `midscene-sim-${randomUUID()}.jpg`);
  try {
    await execute(
      '/usr/bin/xcrun',
      ['simctl', 'io', udid, 'screenshot', '--type=jpeg', file],
      { timeout: Math.max(1000, timeoutMs) },
    );
    const jpeg = await readFile(file);
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
      throw new Error('模拟器截图返回了无效的图像数据。');
    const meta = await sharp(jpeg).metadata();
    if (!meta.width || !meta.height)
      throw new Error('无法解析模拟器截图尺寸。');
    return { jpeg, width: meta.width, height: meta.height };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

/** Pulls JPEG frames from a booted Xcode iOS Simulator via `xcrun simctl io`. */
export class SimulatorScreenSession implements ScreenSession {
  private sequence = 0;
  private closed = false;
  private lastFrame?: ScreenFrame;
  private inflight?: Promise<ScreenFrame>;

  constructor(
    readonly udid: string,
    private readonly capture = captureSimulatorFrame,
  ) {}

  static async open(udid: string): Promise<SimulatorScreenSession> {
    const session = new SimulatorScreenSession(udid);
    await session.getFrame({ fresh: true, timeoutMs: 30_000 });
    return session;
  }

  async getFrame(
    options: {
      fresh?: boolean;
      afterSequence?: number;
      allowUnchanged?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<ScreenFrame> {
    if (this.closed) throw new Error('Simulator screen session closed');
    if (
      !options.fresh &&
      this.lastFrame &&
      (options.afterSequence === undefined ||
        this.lastFrame.sequence > options.afterSequence)
    ) {
      return this.lastFrame;
    }
    this.inflight ??= this.capture(this.udid, options.timeoutMs ?? 10_000)
      .then(({ jpeg, width, height }) => {
        if (this.closed) throw new Error('Simulator screen session closed');
        const frame: ScreenFrame = {
          jpeg,
          width,
          height,
          receivedAt: Date.now(),
          sequence: ++this.sequence,
        };
        this.lastFrame = frame;
        return frame;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }

  openPreview(signal: AbortSignal): PreviewReader {
    let lastDeliveredAt = 0;
    return {
      getFrame: async () => {
        signal.throwIfAborted();
        const waitMs = 250 - (Date.now() - lastDeliveredAt);
        if (waitMs > 0) await delay(waitMs, undefined, { signal });
        signal.throwIfAborted();
        const frame = await this.getFrame({ fresh: true, timeoutMs: 5000 });
        lastDeliveredAt = Date.now();
        return frame;
      },
      close: async () => {},
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
