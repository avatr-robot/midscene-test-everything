#!/usr/bin/env node
import {
  createConnectCommand,
  reportCliError,
  serveConnectCli,
} from '@midscene/robotics-shared/connect-cli';
import chalk from 'chalk';
import esp32Device from './device.js';
import { getBoardIdentity, resolveDevice } from './esp32agent.js';

async function main() {
  const values = createConnectCommand(
    'ios-esp32',
    'Connect an iPhone to Midscene through an ESP32 board',
  )
    .option(
      '--device <id>',
      'Board ID (also ESP32AGENT_DEVICE); omit to discover boards',
    )
    .option(
      '--stale-retry-ms <ms>',
      'Additional screenshot retry time in milliseconds',
      Number,
      10_000,
    )
    .parse()
    .opts<{
      device?: string;
      host: string;
      port: number;
      token?: string;
      staleRetryMs: number;
    }>();

  const board = await resolveDevice(values.device);

  await serveConnectCli(esp32Device, {
    host: values.host,
    port: values.port,
    token: values.token,
    options: { device: board.id, staleRetryMs: values.staleRetryMs },
  });

  const interactive = process.stdout.isTTY;
  const info = board.name
    ? board
    : await getBoardIdentity(board.id).catch(() => undefined);
  const id = info?.id || board.id;
  const identity = [interactive ? chalk.green(id) : id, info?.name]
    .filter(Boolean)
    .join(interactive ? chalk.dim(' · ') : ' · ');
  console.log(
    interactive
      ? `\n  ${chalk.dim('Device   ')}${identity}\n`
      : `Device: ${identity}`,
  );
}

main().catch(reportCliError);
