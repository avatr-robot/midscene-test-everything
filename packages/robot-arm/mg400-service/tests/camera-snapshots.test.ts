import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { afterEach, expect, it } from '@rstest/core';
import {
  CameraSnapshots,
  snapshotDirectoryName,
} from '../src/server/camera-snapshots';

const directories: string[] = [];

async function writeSnapshot(
  cameraDirectory: string,
  {
    id,
    capturedAt,
    cameraId = 'camera-a',
    screenId = 'screen-a',
    bytes = 160,
  }: {
    id: string;
    capturedAt: string;
    cameraId?: string;
    screenId?: string;
    bytes?: number;
  },
) {
  const root = join(cameraDirectory, 'snapshots');
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(directory, 'raw.jpg'), Buffer.alloc(bytes, 1)),
    writeFile(join(directory, 'corrected.jpg'), Buffer.alloc(bytes, 2)),
    writeFile(
      join(directory, 'snapshot.json'),
      JSON.stringify({
        version: 1,
        id,
        capturedAt,
        cameraId,
        screenId,
        screenName: 'Screen',
        raw: {
          file: 'raw.jpg',
          width: 200,
          height: 100,
          bytes,
        },
        corrected: {
          file: 'corrected.jpg',
          width: 180,
          height: 320,
          bytes,
        },
      }),
    ),
  ]);
  return directory;
}

async function writeLatest(
  cameraDirectory: string,
  cameraId: string,
  screenId: string,
  id: string,
) {
  const root = join(cameraDirectory, 'snapshots', 'latest');
  await mkdir(root, { recursive: true });
  const key = createHash('sha256')
    .update(`${cameraId}\0${screenId}`)
    .digest('hex');
  await writeFile(join(root, `${key}.json`), JSON.stringify({ id }));
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it('stores one raw frame and one selected-screen correction separately', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'camera-snapshots-'));
  directories.push(directory);
  const captured = new Date(2026, 10, 30, 10, 10, 38, 7);
  const correction: CameraCorrection = {
    points: {
      topLeft: { x: 10, y: 10 },
      topRight: { x: 190, y: 10 },
      bottomLeft: { x: 10, y: 90 },
      bottomRight: { x: 190, y: 90 },
    },
    sourceWidth: 200,
    sourceHeight: 100,
    rotation: 0,
  };
  const raw = Buffer.from('raw-jpeg');
  const corrected = Buffer.from('corrected-jpeg');
  const snapshots = new CameraSnapshots(directory, { now: () => captured });
  const calls: string[] = [];

  const snapshot = await snapshots.capture({
    camera: {
      prepareCaptureExposure: async () => {
        calls.push('exposure');
      },
      rawFrame: async () => {
        calls.push('raw');
        return raw;
      },
      rectifiedFrame: async (source) => {
        calls.push('corrected');
        expect(source).toBe(raw);
        return corrected;
      },
      getCorrection: () => correction,
      getRectifiedPreviewTarget: () => ({
        width: 180,
        height: 320,
        rotation: 0,
      }),
    },
    cameraId: 'camera-a',
    screenId: 'screen-a',
    screenName: 'Bench screen',
  });

  expect(calls).toEqual(['exposure', 'raw', 'corrected']);
  expect(snapshot.raw).toMatchObject({
    width: 200,
    height: 100,
    bytes: raw.length,
  });
  expect(snapshot.corrected).toMatchObject({
    width: 180,
    height: 320,
    bytes: corrected.length,
  });
  expect(snapshot.raw.path).not.toBe(snapshot.corrected.path);
  expect(await readFile(snapshot.raw.path)).toEqual(raw);
  expect(await readFile(snapshot.corrected.path)).toEqual(corrected);
  expect(await snapshots.latest('camera-a', 'screen-a')).toEqual(snapshot);
  expect(await snapshots.image(snapshot.id, 'raw')).toEqual(raw);
  expect(await snapshots.image(snapshot.id, 'corrected')).toEqual(corrected);
  expect(snapshot.id).toMatch(/^2026-11-30_10-10-38-007__[a-zA-Z0-9]{8}$/);
  expect(snapshot.capturedAt).toBe(captured.toISOString());
});

it('refuses a snapshot when the selected screen has no correction', async () => {
  const snapshots = new CameraSnapshots(join(tmpdir(), 'unused-snapshots'));
  await expect(
    snapshots.capture({
      camera: {
        prepareCaptureExposure: async () => {},
        rawFrame: async () => Buffer.from('raw'),
        rectifiedFrame: async () => Buffer.from('corrected'),
        getCorrection: () => undefined,
        getRectifiedPreviewTarget: () => undefined,
      },
      cameraId: 'camera-a',
      screenId: 'screen-a',
      screenName: 'Bench screen',
    }),
  ).rejects.toMatchObject({ status: 409 });
});

it('removes expired snapshots but keeps the latest record for each screen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'camera-snapshots-'));
  directories.push(directory);
  const now = new Date('2026-11-30T12:00:00.000Z');
  const latest = snapshotDirectoryName(
    new Date('2026-11-01T08:00:00.000Z'),
    'latest01',
  );
  const expired = snapshotDirectoryName(
    new Date('2026-11-02T08:00:00.000Z'),
    'expired1',
  );
  const current = snapshotDirectoryName(
    new Date('2026-11-29T08:00:00.000Z'),
    'current1',
  );
  await writeSnapshot(directory, {
    id: latest,
    capturedAt: '2026-11-01T08:00:00.000Z',
  });
  await writeSnapshot(directory, {
    id: expired,
    capturedAt: '2026-11-02T08:00:00.000Z',
    screenId: 'screen-b',
  });
  await writeSnapshot(directory, {
    id: current,
    capturedAt: '2026-11-29T08:00:00.000Z',
  });
  await writeLatest(directory, 'camera-a', 'screen-a', latest);
  const snapshots = new CameraSnapshots(directory, {
    now: () => now,
    retention: {
      retentionDays: 15,
      maxRecordsPerPair: 500,
      maxTotalBytes: 0,
      cleanupIntervalMs: 0,
    },
  });

  const result = await snapshots.prune(now);

  expect(result.deletedRecords).toBe(1);
  expect(result.protectedLatestRecords).toBe(1);
  expect(
    await readdir(join(directory, 'snapshots')).then((names) =>
      names.filter((name) => name !== 'latest').sort(),
    ),
  ).toEqual([latest, current].sort());
});

it('caps each camera and screen pair while retaining its newest records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'camera-snapshots-'));
  directories.push(directory);
  const now = new Date('2026-11-30T12:00:00.000Z');
  const records = [0, 1, 2].map((index) => ({
    id: snapshotDirectoryName(
      new Date(`2026-11-${28 + index}T08:00:00.000Z`),
      `record0${index}`,
    ),
    capturedAt: `2026-11-${28 + index}T08:00:00.000Z`,
  }));
  for (const record of records)
    await writeSnapshot(directory, { ...record, bytes: 32 });
  await writeLatest(directory, 'camera-a', 'screen-a', records[2]!.id);
  const snapshots = new CameraSnapshots(directory, {
    now: () => now,
    retention: {
      retentionDays: 0,
      maxRecordsPerPair: 2,
      maxTotalBytes: 0,
      cleanupIntervalMs: 0,
    },
  });

  await snapshots.prune(now);

  const remaining = await readdir(join(directory, 'snapshots'));
  expect(remaining).not.toContain(records[0]!.id);
  expect(remaining).toEqual(
    expect.arrayContaining([records[1]!.id, records[2]!.id, 'latest']),
  );
});

it('enforces the total snapshot storage cap from oldest to newest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'camera-snapshots-'));
  directories.push(directory);
  const now = new Date('2026-11-30T12:00:00.000Z');
  const records = [0, 1, 2].map((index) => ({
    id: snapshotDirectoryName(
      new Date(`2026-11-${28 + index}T08:00:00.000Z`),
      `global0${index}`,
    ),
    capturedAt: `2026-11-${28 + index}T08:00:00.000Z`,
  }));
  for (const record of records)
    await writeSnapshot(directory, { ...record, bytes: 600 });
  await writeLatest(directory, 'camera-a', 'screen-a', records[2]!.id);
  const snapshots = new CameraSnapshots(directory, {
    now: () => now,
    retention: {
      retentionDays: 0,
      maxRecordsPerPair: 0,
      maxTotalBytes: 1_800,
      cleanupIntervalMs: 0,
    },
  });

  const result = await snapshots.prune(now);

  expect(result.remainingBytes).toBeLessThanOrEqual(1_800);
  expect(result.deletedRecords).toBeGreaterThan(0);
  expect(await readdir(join(directory, 'snapshots'))).toContain(records[2]!.id);
});

it('migrates legacy folder names and updates the latest pointer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'camera-snapshots-'));
  directories.push(directory);
  const capturedAt = '2026-11-30T02:10:38.007Z';
  const oldId = '20261130021038007-ab7d562e-caab-4dd2-9e65-d4e55d4c1c3c';
  await writeSnapshot(directory, { id: oldId, capturedAt });
  await writeLatest(directory, 'camera-a', 'screen-a', oldId);
  const snapshots = new CameraSnapshots(directory, {
    now: () => new Date('2026-11-30T03:00:00.000Z'),
    retention: { cleanupIntervalMs: 0 },
  });

  await snapshots.start();
  snapshots.close();

  const expected = snapshotDirectoryName(new Date(capturedAt), 'ab7d562e');
  const versions = await readdir(join(directory, 'snapshots'));
  expect(versions).toContain(expected);
  expect(versions).not.toContain(oldId);
  expect((await snapshots.latest('camera-a', 'screen-a'))?.id).toBe(expected);
});
