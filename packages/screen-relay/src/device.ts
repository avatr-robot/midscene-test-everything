import { setTimeout as delay } from 'node:timers/promises';
import type {
  DeviceConnection,
  DeviceDefinition,
} from '@midscene/connect/server';
import { connect, createClient } from 'screen-relay';

type Point = { x: number; y: number };
type Scroll = {
  direction?: 'up' | 'down' | 'left' | 'right';
  scrollType?:
    | 'singleAction'
    | 'scrollToTop'
    | 'scrollToBottom'
    | 'scrollToLeft'
    | 'scrollToRight';
  distance?: number;
  locate?: { center: [number, number] };
};

const keyAliases: Record<string, string> = {
  command: 'Meta',
  option: 'Alt',
  del: 'Delete',
  spacebar: 'Space',
  ' ': 'Space',
};

function keyCombo(value: string) {
  const split = value.endsWith('++')
    ? value.length - 2
    : value.lastIndexOf('+');
  const alias = (part: string) => keyAliases[part.toLowerCase()] ?? part;
  if (split < 0 || value === '+') return alias(value);
  const modifiers = value
    .slice(0, split)
    .split('+')
    .map((part) => alias(part.trim()));
  const rawKey = value.slice(split + 1);
  const key = rawKey === ' ' ? rawKey : rawKey.trim();
  return [
    ...modifiers,
    /^[A-Z]$/.test(key) ? key.toLowerCase() : alias(key),
  ].join('+');
}

const device: DeviceDefinition<{ relayUrl?: string }> = {
  name: 'Screen Relay',
  description:
    'Controls a local, remote, or virtual desktop via screen-relay with mouse and keyboard input.',
  pointerType: 'mouse',
  options: {
    type: 'object',
    properties: {
      relayUrl: {
        type: 'string',
        description:
          'Remote screen-relay Viewer URL, including #token=... if present',
      },
    },
  },
  async connect({ relayUrl = process.env.MIDSCENE_SCREEN_RELAY_URL }) {
    if (!relayUrl)
      throw new Error('Provide --relay-url or set MIDSCENE_SCREEN_RELAY_URL.');
    if (
      !URL.canParse(relayUrl) ||
      !/^https?:$/i.test(new URL(relayUrl).protocol)
    ) {
      throw new Error('Expected an HTTP or HTTPS Viewer URL.');
    }
    const viewer = new URL(relayUrl);
    const options = {
      url: viewer.origin,
      token:
        new URLSearchParams(viewer.hash.slice(1)).get('token') ?? undefined,
    };
    const relay = createClient(options);
    const caps = await relay.capabilities();
    if (!caps.screenshot)
      throw new Error('This desktop does not provide screenshots.');
    let { width, height } = caps;
    let pendingScreenshot: Promise<Buffer> | undefined;
    async function captureScreenshot() {
      const png = Buffer.from(await relay.screenshot());
      // Use the surface shown to Connect, including after a desktop resize.
      if (png.length < 24 || png.toString('ascii', 12, 16) !== 'IHDR')
        throw new Error('Invalid relay screenshot.');
      width = png.readUInt32BE(16);
      height = png.readUInt32BE(20);
      return png;
    }
    function screenshot() {
      if (!pendingScreenshot) {
        pendingScreenshot = captureScreenshot().finally(() => {
          pendingScreenshot = undefined;
        });
      }
      return pendingScreenshot;
    }
    async function normalized(point: Point) {
      if (!width || !height) await screenshot();
      if (!width || !height) throw new Error('Invalid relay surface size.');
      return {
        x: Math.max(0, Math.min(1, point.x / width)),
        y: Math.max(0, Math.min(1, point.y / height)),
      };
    }
    async function click(
      point: Point,
      button: 'left' | 'middle' | 'right' = 'left',
    ) {
      const { x, y } = await normalized(point);
      await relay.click(x, y, { button });
    }
    async function drag(from: Point, to: Point, duration = 180) {
      const start = await normalized(from);
      const end = await normalized(to);
      const session = await connect(options);
      let current = start;
      let failed = false;
      try {
        await session.input({ type: 'pointerMove', ...start });
        await session.input({ type: 'buttonDown', button: 1, ...start });
        try {
          for (let i = 1; i <= 12; i++) {
            current = {
              x: start.x + ((end.x - start.x) * i) / 12,
              y: start.y + ((end.y - start.y) * i) / 12,
            };
            await session.input({ type: 'pointerMove', ...current });
            await delay(duration / 12);
          }
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          await session
            .input({ type: 'buttonUp', button: 1, ...current })
            .catch((error) => {
              if (!failed) throw error;
            });
        }
      } finally {
        session.close();
      }
    }
    const actions: NonNullable<DeviceConnection['actions']> = {};
    if (caps.input.pointer && caps.input.buttons) {
      actions.tap = (p: Point) => click(p);
      actions.doubleClick = async (p: Point) => {
        await click(p);
        await delay(80);
        await click(p);
      };
      actions.rightClick = (p: Point) => click(p, 'right');
      actions.middleClick = (p: Point) => click(p, 'middle');
      actions.hover = async (p: Point) => {
        const { x, y } = await normalized(p);
        await relay.move(x, y);
      };
      actions.dragAndDrop = drag;
      actions.swipe = async (
        from: Point,
        to: Point,
        opts?: { duration?: number; repeat?: number },
      ) => {
        for (let i = 0; i < (opts?.repeat ?? 1); i++)
          await drag(from, to, opts?.duration);
      };
    }
    if (caps.input.keyboard) {
      const modifier = /mac|darwin/i.test(caps.backend) ? 'Meta' : 'Control';
      const clear = async () => {
        await relay.key(`${modifier}+a`, 'Backspace');
      };
      actions.clearInput = clear;
      actions.keyboardPress = async (key: string) => {
        await relay.key(keyCombo(key));
      };
      actions.typeText = async (
        text: string,
        opts?: { replace?: boolean; focusOnly?: boolean },
      ) => {
        if (opts?.focusOnly) return;
        const windows = caps.backend === 'windows';
        const paste = async (replace = false) => {
          const previous = await relay.clipboard();
          await relay.setClipboard(text);
          let failed = false;
          try {
            if (replace) await clear();
            await relay.key(`${modifier}+v`);
            // The key acknowledgement can precede the application's clipboard read.
            await delay(200);
          } catch (error) {
            failed = true;
            throw error;
          } finally {
            await relay.setClipboard(previous).catch((error) => {
              if (!failed) throw error;
            });
          }
        };
        // Windows translates even ASCII into layout keys, which the IME can consume.
        if (
          text &&
          caps.clipboard &&
          (windows || (!caps.ime && /[\u0080-\u{10ffff}]/u.test(text)))
        ) {
          return paste(opts?.replace);
        }
        if (opts?.replace) await clear();
        if (!text) return;
        try {
          await relay.type(text);
        } catch (error) {
          if (
            !caps.clipboard ||
            !(error instanceof Error) ||
            !('reason' in error) ||
            error.reason !== 'unsupported_input' ||
            ('applied' in error && error.applied !== 0)
          )
            throw error;
          await paste();
        }
      };
    }
    if (caps.input.wheel) {
      actions.scroll = async ({
        direction = 'down',
        distance = 480,
        scrollType = 'singleAction',
        locate,
      }: Scroll) => {
        const { x, y } = locate
          ? await normalized({ x: locate.center[0], y: locate.center[1] })
          : { x: 0.5, y: 0.5 };
        const edges = {
          scrollToTop: 'up',
          scrollToBottom: 'down',
          scrollToLeft: 'left',
          scrollToRight: 'right',
        } as const;
        const edge = scrollType !== 'singleAction';
        const way = edge ? edges[scrollType] : direction;
        // Browsers can coalesce a large burst and cap it at one viewport.
        const batches = edge ? 12 : 1;
        const steps = edge ? 2 : Math.max(1, Math.round(distance / 120));
        for (let i = 0; i < batches; i++) {
          if (i > 0) await delay(80);
          await relay.scroll(x, y, {
            dx: way === 'left' ? -steps : way === 'right' ? steps : 0,
            dy: way === 'up' ? -steps : way === 'down' ? steps : 0,
          });
        }
      };
    }
    return { screenshot, actions };
  },
};
export default device;
