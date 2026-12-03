#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
const [command] = args;
const log = process.env.MIDSCENE_TEST_ESP32_LOG;
const scenario = process.env.MIDSCENE_TEST_ESP32_SCENARIO;
if (!log) throw new Error('Missing test command log');
appendFileSync(log, `${JSON.stringify(args)}\n`);

let data: Record<string, unknown> = {};
if (command === 'devices') {
  const board = {
    id: '0123456789ab',
    name: 'Test iPhone',
    platform: 'ios',
    state: 'online',
    paired: true,
  };
  const devices = [{ ...board, id: '000000001111', paired: false }];
  if (scenario === 'single')
    devices.push({ ...board, platform: 'android', id: '000000003333' });
  if (scenario !== 'empty') devices.push(board);
  if (scenario === 'multiple') devices.push({ ...board, id: '000000002222' });
  data = { devices };
}
if (command === 'screenshot') {
  const screenshots = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(([name]) => name === 'screenshot').length;
  const stale = scenario === 'recover' ? screenshots === 2 : true;
  if (scenario === 'timeout' && screenshots === 2) await setTimeout(8_000);

  writeFileSync(
    args[args.indexOf('--output') + 1],
    stale
      ? Buffer.from('old frame')
      : Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC',
          'base64',
        ),
  );
  data = { width: 100, height: 200, ...(stale && { stale: true }) };
}

console.log(JSON.stringify({ status: 'ok', data }));
