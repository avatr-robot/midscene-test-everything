import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from '@rstest/core';
import sharp from 'sharp';
import { IPhoneRuntime } from '../../dist/hardware/runtime/runtime.js';
import { listSimulators } from '../../dist/hardware/screen/simulator.js';

const simulatorDir = dirname(fileURLToPath(import.meta.url));

test.skipIf(!process.env.AIRLINK_SIMULATOR_UDID)(
  'AirLink taps a visible control on a booted iOS simulator',
  async () => {
    const udid = process.env.AIRLINK_SIMULATOR_UDID!;
    assert.ok((await listSimulators()).some((device) => device.id === udid));

    const dir = mkdtempSync(join(tmpdir(), 'airlink-tap-'));
    const bundle = 'org.midscene.airlink.tap-test';
    const simctl = (op: string, arg: string) =>
      execFileSync('xcrun', ['simctl', op, udid, arg]);
    let installed = false;
    const runtime = new IPhoneRuntime();

    try {
      const app = join(dir, 'TapTarget.app');
      mkdirSync(app);
      copyFileSync(join(simulatorDir, 'Info.plist'), join(app, 'Info.plist'));
      const sdk = execFileSync(
        'xcrun',
        ['--sdk', 'iphonesimulator', '--show-sdk-path'],
        { encoding: 'utf8' },
      ).trim();
      execFileSync('xcrun', [
        '--sdk',
        'iphonesimulator',
        'swiftc',
        '-parse-as-library',
        '-sdk',
        sdk,
        '-target',
        `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios16.0-simulator`,
        join(simulatorDir, 'TapTarget.swift'),
        '-o',
        join(app, 'TapTarget'),
      ]);
      execFileSync('codesign', ['--force', '--sign', '-', app]);
      simctl('install', app);
      installed = true;
      simctl('launch', bundle);

      const session = await runtime.open({
        id: udid,
        name: 'Tap target',
        screen: { source: 'simulator', udid },
      });

      // The fixture puts its button off-center to catch swapped or inverted axes.
      async function waitForTarget(color: 'red' | 'green') {
        const deadline = Date.now() + 30000;
        do {
          const frame = await session.screenshot();
          const x = Math.floor(frame.width * 0.3);
          const y = Math.floor(frame.height * 0.65);
          const [r, g, b] = await sharp(frame.jpeg)
            .extract({ left: x, top: y, width: 1, height: 1 })
            .raw()
            .toBuffer();
          if (
            color === 'red'
              ? r > g + 80 && r > b + 80
              : g > r + 60 && g > b + 60
          )
            return { x, y };
          await delay(250);
        } while (Date.now() < deadline);
        assert.fail(
          `Expected ${color} at the tap target in the AirLink screenshot`,
        );
      }

      const point = await waitForTarget('red');
      await session.execute({ type: 'tap', point });
      await waitForTarget('green');
    } finally {
      await runtime.close().catch(() => {});
      if (installed) {
        try {
          simctl('uninstall', bundle);
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
