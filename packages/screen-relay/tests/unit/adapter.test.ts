import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@rstest/core';
import device from '../../dist/device.js';
import { request, startCli } from '../cli-harness';

test('published CLI serves screenshots and scales clicks to the captured surface', async (t) => {
  const token = 'a'.repeat(64);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=',
    'base64',
  );
  let events: Buffer = Buffer.alloc(0);
  let buttons = true;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`)
      return res.writeHead(401).end();
    if (req.url === '/capabilities')
      return res.end(
        JSON.stringify({
          width: 800,
          height: 600,
          screenshot: 'png',
          max_input_batch: 64,
          input: { pointer: true, buttons },
        }),
      );
    if (req.url === '/screenshot.png') return res.end(png);
    if (req.url === '/input') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      events = Buffer.concat(chunks);
      return res.end(JSON.stringify({ applied: events.length / 16 }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const viewer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#token=${token}`;
  await expect(
    device.connect({ relayUrl: viewer.replace(token, 'b'.repeat(64)) }),
  ).rejects.toMatchObject({ reason: 'unauthorized' });
  const url = await startCli(t, ['--relay-url', viewer], {
    MIDSCENE_SCREEN_RELAY_URL: 'invalid',
  });
  const tap = (x: number, y: number) =>
    request(url, 'primitives/tap', { point: { x, y } });
  await tap(400, 150);
  expect(events.readUInt16BE(8)).toBe(32768);
  expect(events.readUInt16BE(10)).toBe(16384);
  const shot = await request(url, 'screenshot');
  expect(shot.image).toBe(`data:image/png;base64,${png.toString('base64')}`);
  await tap(1, 1);
  expect(events.readUInt16BE(8)).toBe(65535);
  const info = await request(url, 'info');
  expect(info.primitives).toContain('dragAndDrop');
  expect(info.primitives).not.toContain('keyboardPress');

  buttons = false;
  const readOnly = await startCli(t, ['--token', '  connect-test-token  '], {
    MIDSCENE_SCREEN_RELAY_URL: viewer,
  });
  const endpoint = `${readOnly}/api/info`;
  expect((await fetch(endpoint)).status).toBe(401);
  const infoResponse = await fetch(endpoint, {
    headers: { Authorization: 'Bearer connect-test-token' },
  });
  expect(infoResponse.status).toBe(200);
  expect((await infoResponse.json()).primitives).toEqual([]);
});

test('rejects malformed viewer URLs without disclosing credentials', async () => {
  await expect(
    device.connect({ relayUrl: 'invalid#token=private' }),
  ).rejects.toThrow('Expected an HTTP or HTTPS Viewer URL.');
});

const keyCodes = (buf: Buffer) => {
  const codes: number[] = [];
  for (let i = 0; i < buf.length; i += 16) {
    if (buf.readUInt8(i) === 1) codes.push(buf.readUInt16BE(i + 2));
  }
  return codes;
};

for (const backend of ['x11', 'windows']) {
  test(`${backend} restores clipboard text after successful and rejected paste`, async (t) => {
    let clipboard = '';
    let rejectPaste = false;
    let rejectRead = false;
    let rejectRestore = false;
    const keys: number[][] = [];
    const pasted: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === '/capabilities')
        return res.end(
          JSON.stringify({
            backend,
            screenshot: 'png',
            clipboard: true,
            ime: backend === 'windows',
            input: { keyboard: true },
            max_input_batch: 64,
          }),
        );
      if (req.url === '/clipboard' && req.method === 'GET')
        return rejectRead
          ? res.writeHead(503).end()
          : res.end(JSON.stringify({ text: clipboard }));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (req.url === '/clipboard') {
        if (rejectRestore && body.toString() === 'prior selection')
          return res
            .writeHead(503)
            .end(JSON.stringify({ error: 'clipboard_unavailable' }));
        clipboard = body.toString();
        return res.end(JSON.stringify({ length: body.length }));
      }
      if (req.url === '/input') {
        keys.push(keyCodes(body));
        if (rejectPaste)
          return res
            .writeHead(409)
            .end(JSON.stringify({ error: 'control_taken' }));
        pasted.push(clipboard);
        return res.end(JSON.stringify({ applied: body.length / 16 }));
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = await startCli(t, [], {
      MIDSCENE_SCREEN_RELAY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
    const type = (text = '北京天气') =>
      request(url, 'primitives/typeText', { text });
    await type();
    const sample = backend === 'windows' ? 'readme-video.md' : 'café';
    await type(sample);
    expect(pasted).toEqual(['北京天气', sample]);
    expect(clipboard).toBe('');
    clipboard = 'prior selection';
    if (backend === 'windows') {
      const value =
        'https://github.com/web-infra-dev/midscene-test-everything/tree/docs/readme-video';
      const replace = () =>
        request(url, 'primitives/typeText', { text: value, replace: true });
      await replace();
      expect(keys.slice(-2)).toEqual([
        [224, 4, 42],
        [224, 25],
      ]);
      expect(pasted.at(-1)).toBe(value);
      expect(clipboard).toBe('prior selection');
      rejectRead = true;
      const count = keys.length;
      await expect(replace()).rejects.toThrow(/ACTION_FAILED/);
      expect(keys).toHaveLength(count);
      expect(clipboard).toBe('prior selection');
      rejectRead = false;
    }
    rejectPaste = true;
    await expect(type()).rejects.toThrow(/ACTION_FAILED/);
    expect(clipboard).toBe('prior selection');

    rejectRestore = true;
    await expect(type()).rejects.toThrow(/Another controller holds control/);

    clipboard = 'prior selection';
    rejectPaste = false;
    await expect(type()).rejects.toThrow(
      /could not reach the desktop clipboard/,
    );
  });
}

test('translates key combos and scroll parameters for screen-relay', async (t) => {
  const inputs: Buffer[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/capabilities')
      return res.end(
        JSON.stringify({
          backend: 'x11',
          width: 1000,
          height: 500,
          screenshot: 'png',
          max_input_batch: 64,
          input: { keyboard: true, wheel: true },
        }),
      );
    if (req.url === '/input') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      inputs.push(body);
      return res.end(JSON.stringify({ applied: body.length / 16 }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = await startCli(t, [], {
    MIDSCENE_SCREEN_RELAY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  await request(url, 'primitives/keyboardPress', { key: 'Control + A' });
  await request(url, 'primitives/keyboardPress', { key: 'Command+V' });
  await request(url, 'primitives/keyboardPress', { key: 'Del' });
  await request(url, 'primitives/keyboardPress', { key: ' ' });
  await request(url, 'primitives/keyboardPress', { key: 'Spacebar' });
  // HID codes: ControlLeft=224, KeyA=4 (no ShiftLeft=225), MetaLeft=227, KeyV=25, Delete=76, Space=44
  expect(keyCodes(inputs[0])).toEqual([224, 4]);
  expect(keyCodes(inputs[1])).toEqual([227, 25]);
  expect(keyCodes(inputs[2])).toEqual([76]);
  expect(keyCodes(inputs[3])).toEqual([44]);
  expect(keyCodes(inputs[4])).toEqual([44]);

  await request(url, 'primitives/scroll', { scrollType: 'scrollToTop' });
  const scrollBatch = Buffer.concat(inputs.slice(5));
  let totalDelta = 0;
  for (let i = 0; i < scrollBatch.length; i += 16) {
    if (scrollBatch.readUInt8(i) === 6)
      totalDelta += scrollBatch.readInt32BE(i + 4);
  }
  expect(totalDelta).toBe(-24 * 120);
});

test('coalesces concurrent screenshot requests to avoid engine busy errors', async (t) => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=',
    'base64',
  );
  let active = 0;
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/capabilities')
      return res.end(
        JSON.stringify({
          width: 1,
          height: 1,
          screenshot: 'png',
          max_input_batch: 64,
          input: {},
        }),
      );
    if (req.url === '/screenshot.png') {
      if (active > 0)
        return res.writeHead(503).end(JSON.stringify({ error: 'busy' }));
      active += 1;
      calls += 1;
      setTimeout(() => {
        active -= 1;
        res.end(png);
      }, 30);
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = await startCli(t, [], {
    MIDSCENE_SCREEN_RELAY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  const [first, second] = await Promise.all([
    request(url, 'screenshot'),
    request(url, 'screenshot'),
  ]);
  const expected = `data:image/png;base64,${png.toString('base64')}`;
  expect(first.image).toBe(expected);
  expect(second.image).toBe(expected);
  expect(calls).toBe(1);
});
