#!/usr/bin/env node
import { serveDevice } from '@midscene/connect/server';
import chalk, { chalkStderr } from 'chalk';
import { Command } from 'commander';
import esp32Device from './device.js';
import { getBoardIdentity, resolveDevice } from './esp32agent.js';

async function main() {
  const values = new Command()
    .name('ios-esp32')
    .description('Connect an iPhone to Midscene through an ESP32 board')
    .option(
      '--device <id>',
      'Board ID (also ESP32AGENT_DEVICE); omit to discover boards',
    )
    .option('--host <host>', 'Listen address', '127.0.0.1')
    .option('--port <port>', 'Listen port', Number, 5820)
    .option(
      '--token <token>',
      'Bearer token for API access (generated automatically on non-loopback hosts)',
    )
    .option(
      '--stale-retry-ms <ms>',
      'Additional screenshot retry time in milliseconds',
      Number,
      10_000,
    )
    .allowExcessArguments(false)
    .parse()
    .opts<{
      device?: string;
      host: string;
      port: number;
      token?: string;
      staleRetryMs: number;
    }>();

  if (values.token !== undefined && !values.token.trim()) {
    throw new Error('Token must not be empty.');
  }

  const board = await resolveDevice(values.device);

  const served = await serveDevice(esp32Device, {
    host: values.host,
    port: values.port,
    token: values.token,
    options: { device: board.id, staleRetryMs: values.staleRetryMs },
  });

  const { url, token } = served;

  const stop = () => {
    served.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const interactive = process.stdout.isTTY;
  const row = (label: string, value: string) =>
    `  ${chalk.dim(label.padEnd(9))}${value}`;

  if (interactive) {
    console.log(
      `\n  ${chalk.bold('Midscene Connect')}\n  ${chalk.bold.cyan(url)}\n`,
    );
    console.log(row('Docs', chalk.underline(`${url}/api/docs/`)));
    console.log(
      row(
        'Token',
        token ? chalk.yellow(token) : chalk.dim('Not required on localhost'),
      ),
    );
  } else {
    console.log(`Connect URL: ${url}`);
    console.log(`API docs: ${url}/api/docs/`);
    console.log(`Connect token: ${token ?? 'not required (loopback)'}`);
  }

  const info = board.name
    ? board
    : await getBoardIdentity(board.id).catch(() => undefined);
  const id = info?.id || board.id;
  const identity = [interactive ? chalk.green(id) : id, info?.name]
    .filter(Boolean)
    .join(interactive ? chalk.dim(' · ') : ' · ');
  console.log(
    interactive ? `\n${row('Device', identity)}\n` : `Device: ${identity}`,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    message.replace(/`[^`\n]+`/g, (command) => chalkStderr.cyan(command)),
  );
  process.exitCode = 1;
});
