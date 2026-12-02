import type { DeviceDefinition } from '@midscene/connect/server';
import {
  type ScreenSize,
  createEsp32Agent,
  resolveDevice,
} from './esp32agent.js';

type DeviceOptions = {
  device?: string;
  staleRetryMs?: number;
};

type Point = { x: number; y: number };
type ScrollOptions = {
  direction?: 'up' | 'down' | 'left' | 'right';
  scrollType?: string;
  distance?: number;
  locate?: { center: [number, number] };
};

const keyAliases = new Map(
  Object.entries({
    arrowdown: 'down',
    arrowleft: 'left',
    arrowright: 'right',
    arrowup: 'up',
    command: 'cmd',
    control: 'ctrl',
    del: 'delete',
    escape: 'esc',
    meta: 'cmd',
    option: 'alt',
    return: 'enter',
    spacebar: 'space',
    super: 'cmd',
    win: 'cmd',
  }),
);

function scrollPoints(
  { width, height }: ScreenSize,
  { direction = 'down', distance, locate }: ScrollOptions,
) {
  const horizontal = direction === 'left' || direction === 'right';
  const towardsEnd = direction === 'down' || direction === 'right';
  const extent = horizontal ? width : height;
  const start = towardsEnd ? 0.8 : 0.2;
  const sign = towardsEnd ? -1 : 1;
  // Keep scroll endpoints away from iOS status-bar and Home-indicator edges.
  const clamp = (value: number, size: number) => {
    const margin = Math.min(
      Math.round(size * 0.08),
      Math.floor((size - 1) / 4),
    );
    return Math.min(size - 1 - margin, Math.max(margin, Math.round(value)));
  };
  const [x, y] = locate?.center ?? [
    width * (horizontal ? start : 0.5),
    height * (horizontal ? 0.5 : start),
  ];
  const from = { x: clamp(x, width), y: clamp(y, height) };
  const travel = sign * (distance ?? extent * 0.6);
  const to = horizontal
    ? { ...from, x: clamp(from.x + travel, width) }
    : { ...from, y: clamp(from.y + travel, height) };
  return { from, to };
}

const pointArg = ({ x, y }: Point) => `${Math.round(x)},${Math.round(y)}`;

const esp32Device: DeviceDefinition<DeviceOptions> = {
  name: 'ESP32 Agent for iPhone',
  description:
    'Controls an iPhone via ESP32 Agent. Focus the text field before typing. ' +
    'Printable ASCII is sent as hardware keystrokes. For literal English, if Chinese candidates are visible, use the keyboard picker to select an English keyboard before typing. ' +
    'Check the resulting text. If letters became Chinese characters, switch to English before replacing the field; if English is unavailable, report the mismatch. ' +
    'Use singleAction for scroll. Swipe speed is fixed by the board; for fine wheel-picker adjustments, tap adjacent items directly.',
  pointerType: 'touch',
  options: {
    type: 'object',
    properties: {
      device: { type: 'string', description: 'ESP32 Agent board ID' },
      staleRetryMs: {
        type: 'integer',
        minimum: 0,
        maximum: 2_147_483_647,
        description:
          'Additional time in milliseconds to retry stale screenshots',
      },
    },
  },
  async connect({ device: configuredDevice, staleRetryMs = 10_000 }) {
    const { id: device } = await resolveDevice(configuredDevice);
    const client = createEsp32Agent(device, staleRetryMs);
    await client.checkInstalled();
    let screenSize: ScreenSize | undefined;
    async function capture() {
      const { image, width, height } = await client.screenshot();
      screenSize = { width, height };
      return { image, size: screenSize };
    }
    async function size() {
      return screenSize ?? (await capture()).size;
    }

    const swipe = (from: Point, to: Point) =>
      client.io('swipe', [`${pointArg(from)},${pointArg(to)}`]);
    const keyboardPress = (key: string) => {
      const combo =
        key === ' '
          ? 'space'
          : key
              .toLowerCase()
              .split('+')
              .map((part) => {
                const token = part.trim();
                return keyAliases.get(token) ?? token;
              })
              .join('+');
      return client.io('keys', [combo]);
    };
    const clearInput = async () => {
      await keyboardPress('cmd+a');
      await keyboardPress('backspace');
    };

    return {
      screenshot: async () => (await capture()).image,
      size,
      actions: {
        tap: (point: Point) => client.io('tap', [pointArg(point)]),
        doubleClick: (point: Point) =>
          client.io('tap', [pointArg(point)], ['--count', '2']),
        longPress: (point: Point, opts?: { duration?: number }) => {
          const duration = opts?.duration;
          return client.io(
            'longpress',
            [pointArg(point)],
            duration !== undefined && duration > 0
              ? ['--duration', String(Math.round(duration))]
              : [],
          );
        },
        swipe: async (from: Point, to: Point, opts?: { repeat?: number }) => {
          for (let repeat = opts?.repeat ?? 1; repeat > 0; repeat -= 1) {
            await swipe(from, to);
          }
        },
        async scroll(options: ScrollOptions) {
          if (options.scrollType && options.scrollType !== 'singleAction') {
            throw new Error(
              'ESP32 Agent supports one scroll gesture at a time. Use singleAction.',
            );
          }
          if (options.distance !== undefined && options.distance <= 0) {
            throw new Error('Scroll distance must be positive.');
          }
          const { from, to } = scrollPoints(await size(), options);
          if (from.x !== to.x || from.y !== to.y) await swipe(from, to);
        },
        homeButton: () => client.io('button', ['HOME']),
        keyboardPress,
        clearInput,
        async typeText(
          text: string,
          opts?: {
            replace?: boolean;
            focusOnly?: boolean;
            autoDismissKeyboard?: boolean;
          },
        ) {
          // Even though esp32agent can type Chinese as pinyin, HID candidate selection on iOS is
          // non-deterministic; keep input strictly printable ASCII (matching ios-airlink).
          if (/[^\x20-\x7e]/.test(text)) {
            throw new Error('ESP32 Agent only supports printable ASCII text.');
          }
          if (opts?.focusOnly) return;
          if (!text) {
            if (opts?.replace) await clearInput();
            return;
          }
          if (opts?.replace) await keyboardPress('cmd+a');
          await client.io('text', [text]);
        },
      },
    };
  },
};

export default esp32Device;
