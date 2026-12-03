#!/usr/bin/env node
import {
  createConnectCommand,
  reportCliError,
  serveConnectCli,
} from '@midscene/robotics-shared/connect-cli';
import device from './device.js';

async function main() {
  const values = createConnectCommand(
    'midscene-screen-relay',
    'Start a local Midscene Connect API to control a remote desktop via screen-relay.',
  )
    .option(
      '--relay-url <url>',
      'Remote Viewer URL, including #token=... if present (also MIDSCENE_SCREEN_RELAY_URL)',
    )
    .parse()
    .opts<{ relayUrl?: string; host: string; port: number; token?: string }>();

  await serveConnectCli(device, {
    host: values.host,
    port: values.port,
    token: values.token,
    options: values.relayUrl === undefined ? {} : { relayUrl: values.relayUrl },
  });
}

main().catch(reportCliError);
