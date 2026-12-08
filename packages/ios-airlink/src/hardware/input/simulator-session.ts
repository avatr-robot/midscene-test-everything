import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeHelper } from '../native/compiler.js';
import type { ScreenSession } from '../screen/source.js';
import type { InputAction, Point } from '../types.js';

export interface DeviceInputSession {
  verify?(screen: ScreenSession, signal?: AbortSignal): Promise<void>;
  execute(
    action: InputAction,
    screen: ScreenSession,
    signal?: AbortSignal,
  ): Promise<void>;
  releaseAll(): Promise<void>;
  cancel(): void;
  close(): Promise<void>;
}

const MODIFIER_USAGE: Record<number, number> = {
  1: 0xe0, // Left Control
  2: 0xe1, // Left Shift
  4: 0xe2, // Left Alt / Option
  8: 0xe3, // Left GUI / Command
};

const SPECIAL_KEY_CODES: Record<string, number> = {
  Enter: 40,
  Return: 40,
  Escape: 41,
  Backspace: 42,
  Tab: 43,
  Space: 44,
  ArrowRight: 79,
  ArrowLeft: 80,
  ArrowDown: 81,
  ArrowUp: 82,
};

const MODIFIER_MASKS: Record<string, number> = {
  control: 1,
  ctrl: 1,
  shift: 2,
  alt: 4,
  option: 4,
  meta: 8,
  cmd: 8,
  command: 8,
};

const INDIGO_EDGE_NONE = 0;
const INDIGO_EDGE_LEFT = 2;
const MOVE_INTERVAL_MS = 20;

export interface SimulatorHIDTransport {
  send(command: Record<string, unknown>, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

class NativeSimulatorHIDTransport implements SimulatorHIDTransport {
  private pending = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private stderr = '';
  private closed = false;

  private constructor(private child: ChildProcessWithoutNullStreams) {}

  static async open(
    udid: string,
    resolveHelper = () => nativeHelper('simulator-hid'),
  ): Promise<NativeSimulatorHIDTransport> {
    const helper = await resolveHelper();
    const child = spawn(helper, [udid], { stdio: 'pipe' });
    const transport = new NativeSimulatorHIDTransport(child);
    await transport.waitUntilReady();
    return transport;
  }

  private waitUntilReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.child.kill();
        reject(new Error('iOS 模拟器输入服务启动超时。'));
      }, 30_000);

      this.child.stderr.on('data', (chunk: Buffer) => {
        this.stderr = `${this.stderr}${chunk}`.slice(-4096);
      });

      createInterface({ input: this.child.stdout }).on('line', (line) => {
        try {
          const message = JSON.parse(line) as {
            ready?: boolean;
            id?: string;
            ok?: boolean;
            error?: string;
          };
          if (message.ready) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve();
            }
            return;
          }
          if (!message.id) return;
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(message.error));
          else pending.resolve();
        } catch {
          this.failAll(new Error('Invalid response from simulator HID helper'));
        }
      });

      this.child.once('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
        this.failAll(error);
      });

      this.child.once('close', () => {
        const error = new Error(
          this.stderr.trim() || 'iOS 模拟器输入服务已退出。',
        );
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
        this.failAll(error);
      });
    });
  }

  private failAll(error: Error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  send(command: Record<string, unknown>, timeoutMs = 10_000): Promise<void> {
    if (this.closed || this.child.exitCode !== null)
      return Promise.reject(new Error('Simulator HID transport closed'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Simulator HID command timed out'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('Simulator HID transport closed'));
    try {
      this.child.stdin.end();
    } catch {}
    if (this.child.exitCode === null) {
      this.child.kill();
    }
  }
}

function pasteboardCopy(udid: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/xcrun', ['simctl', 'pbcopy', udid], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk}`.slice(-2048);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `simctl pbcopy exited (${code})`));
    });
    child.stdin.end(text, 'utf8');
  });
}

function asciiKey(char: string): { code: number; shift: boolean } | undefined {
  if (/^[a-zA-Z]$/.test(char))
    return {
      code: char.toLowerCase().charCodeAt(0) - 97 + 4,
      shift: char !== char.toLowerCase(),
    };
  if (/^[1-9]$/.test(char)) return { code: Number(char) + 29, shift: false };
  if (char === '0') return { code: 39, shift: false };
  const normal = '\n\u001b\b\t -=[]\\;\u0027`,./';
  const codes = [
    40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 51, 52, 53, 54, 55, 56,
  ];
  const index = normal.indexOf(char);
  if (index >= 0) return { code: codes[index], shift: false };
  const shifted: Record<string, number> = {
    '!': 30,
    '@': 31,
    '#': 32,
    $: 33,
    '%': 34,
    '^': 35,
    '&': 36,
    '*': 37,
    '(': 38,
    ')': 39,
    _: 45,
    '+': 46,
    '{': 47,
    '}': 48,
    '|': 49,
    ':': 51,
    '"': 52,
    '~': 53,
    '<': 54,
    '>': 55,
    '?': 56,
  };
  if (char in shifted) return { code: shifted[char], shift: true };
  return undefined;
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

async function runWithRelease(
  body: () => Promise<void>,
  release: () => Promise<void>,
) {
  let bodyError: unknown;
  let failed = false;
  try {
    await body();
  } catch (error) {
    failed = true;
    bodyError = error;
  }
  try {
    await release();
  } catch (releaseError) {
    if (!failed) throw releaseError;
  }
  if (failed) throw bodyError;
}

export class SimulatorInputSession implements DeviceInputSession {
  private lifetime = new AbortController();
  private activeTouch?: { x: number; y: number };

  constructor(
    readonly udid: string,
    private transport: SimulatorHIDTransport,
    private copyToPasteboard = pasteboardCopy,
  ) {}

  static async open(
    udid: string,
    signal?: AbortSignal,
  ): Promise<SimulatorInputSession> {
    signal?.throwIfAborted();
    const transport = await NativeSimulatorHIDTransport.open(udid);
    if (signal?.aborted) {
      await transport.close();
      signal.throwIfAborted();
    }
    return new SimulatorInputSession(udid, transport);
  }

  cancel() {
    this.lifetime.abort(new Error('Simulator input cancelled'));
  }

  async verify() {
    // Simulator coordinates map directly without pointer calibration.
  }

  private async touch(
    phase: 'down' | 'move' | 'up',
    x: number,
    y: number,
    edge = INDIGO_EDGE_NONE,
  ) {
    const nx = clamp01(x);
    const ny = clamp01(y);
    if (phase === 'up') this.activeTouch = undefined;
    else this.activeTouch = { x: nx, y: ny };
    await this.transport.send({ op: 'touch', phase, x: nx, y: ny, edge });
  }

  private async sendKey(
    code: number,
    modifiers = 0,
    signal = this.lifetime.signal,
  ) {
    signal.throwIfAborted();
    const heldModifiers: number[] = [];
    for (const [maskStr, usage] of Object.entries(MODIFIER_USAGE)) {
      if (modifiers & Number(maskStr)) heldModifiers.push(usage);
    }
    await runWithRelease(
      async () => {
        for (const usage of heldModifiers)
          await this.transport.send({ op: 'key', code: usage, down: true });
        await this.transport.send({ op: 'key', code, down: true });
        await delay(25, undefined, { signal });
      },
      async () => {
        let releaseError: unknown;
        try {
          await this.transport.send({ op: 'key', code, down: false });
        } catch (error) {
          releaseError = error;
        }
        for (const usage of [...heldModifiers].reverse()) {
          try {
            await this.transport.send({ op: 'key', code: usage, down: false });
          } catch (error) {
            releaseError ??= error;
          }
        }
        if (releaseError) throw releaseError;
      },
    );
  }

  private async sendKeyChord(chord: string, signal: AbortSignal) {
    if (typeof chord !== 'string' || !chord) throw new Error('Invalid key');
    if (chord === '+') {
      await this.sendKey(46, 2, signal);
      return;
    }
    const parts = chord.split('+');
    const key = parts.pop()!;
    let modifiers = 0;
    for (const part of parts) {
      const mask = MODIFIER_MASKS[part.toLowerCase()];
      if (!mask) throw new Error('Unsupported keyboard modifier');
      modifiers |= mask;
    }
    if (key in SPECIAL_KEY_CODES) {
      await this.sendKey(SPECIAL_KEY_CODES[key], modifiers, signal);
      return;
    }
    if (key.length === 1) {
      const value = asciiKey(parts.length ? key.toLowerCase() : key);
      if (value) {
        await this.sendKey(
          value.code,
          modifiers | (value.shift ? 2 : 0),
          signal,
        );
        return;
      }
    }
    throw new Error(`Unsupported key: ${chord}`);
  }

  private async swipeNormalized(
    points: { x: number; y: number }[],
    durationMs: number,
    signal: AbortSignal,
    options: { holdBeforeMoveMs?: number; edge?: number } = {},
  ) {
    const first = points[0];
    const last = points[points.length - 1];
    const edge = options.edge ?? INDIGO_EDGE_NONE;
    await runWithRelease(
      async () => {
        await this.touch('down', first.x, first.y, edge);
        if (options.holdBeforeMoveMs)
          await delay(options.holdBeforeMoveMs, undefined, { signal });
        const segments = points.length - 1;
        const lengths = Array.from({ length: segments }, (_, idx) =>
          Math.hypot(
            points[idx + 1].x - points[idx].x,
            points[idx + 1].y - points[idx].y,
          ),
        );
        const totalLength = lengths.reduce((sum, len) => sum + len, 0);
        const totalSteps = Math.max(
          segments,
          Math.max(2, Math.round(durationMs / MOVE_INTERVAL_MS)),
        );
        const startedAt = performance.now();
        const stepInterval = durationMs / totalSteps;
        let step = 0;
        let remainingSteps = totalSteps;
        let remainingLength = totalLength;
        for (let seg = 0; seg < segments; seg++) {
          const segmentsLeft = segments - seg;
          const segSteps =
            segmentsLeft === 1
              ? remainingSteps
              : remainingLength > 0
                ? Math.max(
                    1,
                    Math.min(
                      remainingSteps - (segmentsLeft - 1),
                      Math.round(
                        (remainingSteps * lengths[seg]) / remainingLength,
                      ),
                    ),
                  )
                : 1;
          remainingSteps -= segSteps;
          remainingLength -= lengths[seg];
          const a = points[seg];
          const b = points[seg + 1];
          for (let s = 1; s <= segSteps; s++) {
            signal.throwIfAborted();
            const waitMs =
              startedAt + ++step * stepInterval - performance.now();
            if (waitMs > 0) await delay(waitMs, undefined, { signal });
            const localT = s / segSteps;
            await this.touch(
              'move',
              a.x + (b.x - a.x) * localT,
              a.y + (b.y - a.y) * localT,
              edge,
            );
          }
        }
      },
      () => this.touch('up', last.x, last.y, edge),
    );
  }

  async execute(
    action: InputAction,
    screen: ScreenSession,
    cancellation?: AbortSignal,
  ) {
    const signal = cancellation
      ? AbortSignal.any([this.lifetime.signal, cancellation])
      : this.lifetime.signal;
    signal.throwIfAborted();
    if (!action || typeof action !== 'object')
      throw new Error('Invalid input action');

    if (action.type === 'home') {
      await runWithRelease(
        async () => {
          await this.transport.send({
            op: 'button',
            button: 'home',
            down: true,
          });
          await delay(60, undefined, { signal });
        },
        () =>
          this.transport.send({
            op: 'button',
            button: 'home',
            down: false,
          }),
      );
      return;
    }

    if (action.type === 'back') {
      await this.swipeNormalized(
        [
          { x: 0.01, y: 0.45 },
          { x: 0.65, y: 0.45 },
        ],
        400,
        signal,
        { edge: INDIGO_EDGE_LEFT },
      );
      return;
    }

    if (
      action.type === 'tap' ||
      action.type === 'doubleTap' ||
      action.type === 'longPress'
    ) {
      const pressCount = action.type === 'doubleTap' ? 2 : 1;
      const duration =
        action.type === 'longPress'
          ? (action.durationMs ?? 700)
          : action.type === 'doubleTap'
            ? 80
            : 50;
      if (!Number.isFinite(duration) || duration < 0 || duration > 5000)
        throw new Error('Long press duration must be between 0 and 5000 ms');
      const frame = await screen.getFrame();
      const p = action.point;
      if (
        !p ||
        ![p.x, p.y].every(Number.isFinite) ||
        p.x < 0 ||
        p.y < 0 ||
        p.x >= frame.width ||
        p.y >= frame.height
      )
        throw new Error('Tap outside screen');
      const nx = p.x / frame.width;
      const ny = p.y / frame.height;
      for (let i = 0; i < pressCount; i++) {
        if (i > 0) await delay(100, undefined, { signal });
        signal.throwIfAborted();
        await runWithRelease(
          async () => {
            await this.touch('down', nx, ny);
            await delay(duration, undefined, { signal });
          },
          () => this.touch('up', nx, ny),
        );
      }
      return;
    }

    if (action.type === 'key') {
      await this.sendKeyChord(action.key, signal);
      return;
    }

    if (action.type === 'clearInput') {
      await this.sendKey(4, 8, signal); // Cmd + A
      await this.sendKey(42, 0, signal); // Backspace
      return;
    }

    if (action.type === 'typeText') {
      if (typeof action.text !== 'string' || action.text.length > 10000)
        throw new Error('Invalid text');
      if (action.replace) {
        await this.sendKey(4, 8, signal);
        await this.sendKey(42, 0, signal);
      }
      if (!action.text) return;
      const asciiKeys = [...action.text].map(asciiKey);
      if (
        asciiKeys.every((entry): entry is NonNullable<typeof entry> =>
          Boolean(entry),
        )
      ) {
        for (const key of asciiKeys) {
          signal.throwIfAborted();
          await this.sendKey(key.code, key.shift ? 2 : 0, signal);
        }
        return;
      }
      await this.copyToPasteboard(this.udid, action.text);
      await delay(50, undefined, { signal });
      await this.sendKey(25, 8, signal); // Cmd + V
      return;
    }

    if (action.type === 'scroll') {
      const steps = action.steps ?? 4;
      if (!Number.isInteger(steps) || steps < 1 || steps > 24)
        throw new Error('Scroll steps must be between 1 and 24');
      const frame = await screen.getFrame();
      const center = action.point ?? {
        x: Math.floor(frame.width / 2),
        y: Math.floor(frame.height / 2),
      };
      const cx = clamp01(center.x / frame.width);
      const cy = clamp01(center.y / frame.height);
      const span = Math.min(0.6, 0.08 * steps);
      // Scroll down moves content up (finger swipes upward).
      const dy = action.direction === 'up' ? span : -span;
      await this.swipeNormalized(
        [
          { x: cx, y: clamp01(cy - dy / 2) },
          { x: cx, y: clamp01(cy + dy / 2) },
        ],
        Math.min(700, 180 + steps * 25),
        signal,
      );
      return;
    }

    if (
      action.type === 'swipe' ||
      action.type === 'dragAndDrop' ||
      action.type === 'swipePath'
    ) {
      const drawing = action.type === 'swipePath';
      const dragging = action.type === 'dragAndDrop';
      const frame = await screen.getFrame();
      const duration =
        action.type === 'swipePath'
          ? action.durationMs
          : (action.durationMs ?? (dragging ? 600 : 350));
      const maxDuration = drawing ? 15000 : 5000;
      if (
        !Number.isFinite(duration) ||
        duration < 100 ||
        duration > maxDuration
      )
        throw new Error(
          drawing
            ? 'Path duration must be between 100 and 15000 ms'
            : 'Swipe duration must be between 100 and 5000 ms',
        );
      const points: Point[] =
        action.type === 'swipePath' ? action.points : [action.from, action.to];
      if (!Array.isArray(points) || points.length < 2 || points.length > 2048)
        throw new Error('Expected 2 to 2048 points');
      for (const p of points) {
        if (
          !p ||
          ![p.x, p.y].every(Number.isFinite) ||
          p.x < 0 ||
          p.y < 0 ||
          p.x >= frame.width ||
          p.y >= frame.height
        )
          throw new Error('Swipe point outside screen');
      }
      const normalized = points.map((p) => ({
        x: p.x / frame.width,
        y: p.y / frame.height,
      }));
      await this.swipeNormalized(normalized, duration, signal, {
        holdBeforeMoveMs: dragging ? 200 : 0,
      });
      return;
    }

    throw new Error('Unknown input action');
  }

  async releaseAll() {
    if (this.activeTouch) {
      const { x, y } = this.activeTouch;
      await this.touch('up', x, y).catch(() => {});
    }
  }

  async close() {
    this.cancel();
    await this.releaseAll();
    await this.transport.close();
  }
}
