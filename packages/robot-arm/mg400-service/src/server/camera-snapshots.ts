import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { PerspectiveTarget } from '@midscene/robotics-shared/camera/vision-types';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';

export type CameraSnapshotView = 'raw' | 'corrected';

interface SnapshotCamera {
  prepareCaptureExposure(): Promise<void>;
  rawFrame(): Promise<Buffer>;
  rectifiedFrame(jpeg: Buffer): Promise<Buffer>;
  getCorrection(): CameraCorrection | undefined;
  getRectifiedPreviewTarget(): PerspectiveTarget | undefined;
}

interface SnapshotImageManifest {
  file: string;
  width: number;
  height: number;
  bytes: number;
}

interface CameraSnapshotManifest {
  version: 1;
  id: string;
  capturedAt: string;
  cameraId: string;
  screenId: string;
  screenName: string;
  raw: SnapshotImageManifest;
  corrected: SnapshotImageManifest;
}

export interface CameraSnapshotRetention {
  /** Set to 0 to disable age-based cleanup. */
  retentionDays: number;
  /** Per camera and screen. Set to 0 to disable count-based cleanup. */
  maxRecordsPerPair: number;
  /** Total bytes for all snapshot records. Set to 0 to disable the size cap. */
  maxTotalBytes: number;
  /** Set to 0 to disable periodic cleanup after startup. */
  cleanupIntervalMs: number;
}

export interface CameraSnapshotCleanupResult {
  deletedRecords: number;
  bytesFreed: number;
  remainingRecords: number;
  remainingBytes: number;
  protectedLatestRecords: number;
}

export interface CameraSnapshotsOptions {
  retention?: Partial<CameraSnapshotRetention>;
  now?: () => Date;
}

interface SnapshotRecord {
  id: string;
  directory: string;
  capturedAtMs: number;
  cameraId: string;
  screenId: string;
  bytes: number;
}

export interface CameraSnapshotImage extends SnapshotImageManifest {
  path: string;
  url: string;
}

export interface CameraSnapshot
  extends Omit<CameraSnapshotManifest, 'version' | 'raw' | 'corrected'> {
  raw: CameraSnapshotImage;
  corrected: CameraSnapshotImage;
}

const SNAPSHOT_DIRECTORY_PATTERN = /^[a-zA-Z0-9_-]+$/;
const SNAPSHOT_FILE_PATTERN = /^[a-zA-Z0-9._-]+$/;
const LOCAL_SNAPSHOT_PATTERN =
  /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}__[a-zA-Z0-9]{8}$/;
const DEFAULT_RETENTION: CameraSnapshotRetention = {
  retentionDays: 15,
  maxRecordsPerPair: 500,
  maxTotalBytes: 2 * 1024 ** 3,
  cleanupIntervalMs: 24 * 60 * 60_000,
};

function environmentNumber(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function defaultRetention(): CameraSnapshotRetention {
  return {
    retentionDays: environmentNumber(
      'MIDSCENE_CAMERA_SNAPSHOT_RETENTION_DAYS',
      DEFAULT_RETENTION.retentionDays,
    ),
    maxRecordsPerPair: Math.floor(
      environmentNumber(
        'MIDSCENE_CAMERA_SNAPSHOT_MAX_RECORDS_PER_PAIR',
        DEFAULT_RETENTION.maxRecordsPerPair,
      ),
    ),
    maxTotalBytes: Math.floor(
      environmentNumber(
        'MIDSCENE_CAMERA_SNAPSHOT_MAX_TOTAL_BYTES',
        DEFAULT_RETENTION.maxTotalBytes,
      ),
    ),
    cleanupIntervalMs:
      environmentNumber(
        'MIDSCENE_CAMERA_SNAPSHOT_CLEANUP_INTERVAL_HOURS',
        DEFAULT_RETENTION.cleanupIntervalMs / 3_600_000,
      ) * 3_600_000,
  };
}

function pad(value: number, length = 2) {
  return String(value).padStart(length, '0');
}

/** Windows-safe local time followed by a short collision-resistant suffix. */
export function snapshotDirectoryName(
  capturedAt: Date,
  token: string = randomUUID(),
) {
  const suffix =
    token.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || randomUUID().slice(0, 8);
  return `${capturedAt.getFullYear()}-${pad(capturedAt.getMonth() + 1)}-${pad(
    capturedAt.getDate(),
  )}_${pad(capturedAt.getHours())}-${pad(capturedAt.getMinutes())}-${pad(
    capturedAt.getSeconds(),
  )}-${pad(capturedAt.getMilliseconds(), 3)}__${suffix}`;
}

/** Persist one raw frame and its selected-screen correction as separate files. */
export class CameraSnapshots {
  private readonly root: string;
  private readonly latestRoot: string;
  private readonly retention: CameraSnapshotRetention;
  private readonly now: () => Date;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private pruning?: Promise<CameraSnapshotCleanupResult>;
  private started = false;

  constructor(
    cameraDataDirectory: string,
    options: CameraSnapshotsOptions = {},
  ) {
    this.root = join(cameraDataDirectory, 'snapshots');
    this.latestRoot = join(this.root, 'latest');
    this.retention = {
      ...defaultRetention(),
      ...options.retention,
    };
    this.now = options.now ?? (() => new Date());
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await this.migrateLegacyDirectories();
      await this.repairLatestPointers();
      await this.runCleanup();
      if (this.retention.cleanupIntervalMs <= 0) return;
      this.cleanupTimer = setInterval(() => {
        void this.runCleanup().catch((error) => {
          console.warn(
            `[camera-snapshots] automatic cleanup failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }, this.retention.cleanupIntervalMs);
      this.cleanupTimer.unref?.();
    } catch (error) {
      this.started = false;
      throw error;
    }
  }

  close() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
    this.started = false;
  }

  async capture({
    camera,
    cameraId,
    screenId,
    screenName,
  }: {
    camera: SnapshotCamera;
    cameraId: string;
    screenId: string;
    screenName: string;
  }): Promise<CameraSnapshot> {
    const correction = camera.getCorrection();
    const target = camera.getRectifiedPreviewTarget();
    if (!correction || !target)
      throw Object.assign(
        new Error(
          'Save perspective correction for this screen before taking a photo',
        ),
        { status: 409 },
      );

    // Camera imaging measures exposure from the selected screen's perspective
    // correction, which is the area inside the green preview outline.
    await camera.prepareCaptureExposure();
    const raw = await camera.rawFrame();
    const corrected = await camera.rectifiedFrame(raw);
    const captured = this.now();
    const capturedAt = captured.toISOString();
    const id = snapshotDirectoryName(captured);
    const directory = join(this.root, id);
    const rawFile = join(directory, 'raw.jpg');
    const correctedFile = join(directory, 'corrected.jpg');
    const manifestFile = join(directory, 'snapshot.json');
    const manifest: CameraSnapshotManifest = {
      version: 1,
      id,
      capturedAt,
      cameraId,
      screenId,
      screenName,
      raw: {
        file: 'raw.jpg',
        width: correction.sourceWidth,
        height: correction.sourceHeight,
        bytes: raw.length,
      },
      corrected: {
        file: 'corrected.jpg',
        width: target.width,
        height: target.height,
        bytes: corrected.length,
      },
    };

    try {
      await mkdir(directory, { recursive: true });
      await Promise.all([
        writeFile(rawFile, raw, { mode: 0o600 }),
        writeFile(correctedFile, corrected, { mode: 0o600 }),
      ]);
      await writeFile(manifestFile, JSON.stringify(manifest, null, 2), {
        mode: 0o600,
      });
      await this.writeLatestPointer(cameraId, screenId, id);
      return this.materialize(manifest);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  prune(now = this.now()): Promise<CameraSnapshotCleanupResult> {
    if (this.pruning) return this.pruning;
    const run = this.pruneUnlocked(now).finally(() => {
      if (this.pruning === run) this.pruning = undefined;
    });
    this.pruning = run;
    return run;
  }

  async latest(
    cameraId: string,
    screenId: string,
  ): Promise<CameraSnapshot | undefined> {
    try {
      const pointer = JSON.parse(
        await readFile(this.latestFile(cameraId, screenId), 'utf8'),
      ) as { id?: unknown };
      if (typeof pointer.id !== 'string') return;
      return this.readManifest(pointer.id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  async image(id: string, view: CameraSnapshotView): Promise<Buffer> {
    const manifest = await this.readManifest(id);
    return readFile(manifest[view].path);
  }

  private async readManifest(id: string): Promise<CameraSnapshot> {
    if (!SNAPSHOT_DIRECTORY_PATTERN.test(id))
      throw Object.assign(new Error('Invalid camera snapshot id'), {
        status: 400,
      });
    const manifest = JSON.parse(
      await readFile(join(this.root, id, 'snapshot.json'), 'utf8'),
    ) as CameraSnapshotManifest;
    if (manifest.version !== 1 || manifest.id !== id)
      throw new Error('Camera snapshot manifest is incompatible');
    return this.materialize(manifest);
  }

  private materialize(manifest: CameraSnapshotManifest): CameraSnapshot {
    const directory = join(this.root, manifest.id);
    const image = (
      value: SnapshotImageManifest,
      view: CameraSnapshotView,
    ): CameraSnapshotImage => ({
      ...value,
      path: join(directory, value.file),
      url: `/api/cameras/snapshots/${encodeURIComponent(manifest.id)}/${view}`,
    });
    return {
      id: manifest.id,
      capturedAt: manifest.capturedAt,
      cameraId: manifest.cameraId,
      screenId: manifest.screenId,
      screenName: manifest.screenName,
      raw: image(manifest.raw, 'raw'),
      corrected: image(manifest.corrected, 'corrected'),
    };
  }

  private latestFile(cameraId: string, screenId: string) {
    return join(
      this.latestRoot,
      `${createHash('sha256').update(`${cameraId}\0${screenId}`).digest('hex')}.json`,
    );
  }

  private async writeLatestPointer(
    cameraId: string,
    screenId: string,
    id: string,
  ) {
    const file = this.latestFile(cameraId, screenId);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await mkdir(this.latestRoot, { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify({ id }), { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async migrateLegacyDirectories() {
    await mkdir(this.root, { recursive: true });
    for (const directoryName of await this.snapshotDirectories()) {
      const directory = join(this.root, directoryName);
      const manifest = await this.readManifestFile(directory);
      if (!manifest) continue;
      const captured = new Date(manifest.capturedAt);
      if (!Number.isFinite(captured.getTime())) continue;
      if (
        LOCAL_SNAPSHOT_PATTERN.test(directoryName) &&
        manifest.id === directoryName
      )
        continue;
      const suffix = manifest.id.includes('__')
        ? manifest.id.split('__')[1]!
        : (manifest.id.split('-')[1] ?? manifest.id);
      const id = snapshotDirectoryName(captured, suffix);
      const target = join(this.root, id);
      if (target !== directory) {
        if (await this.exists(target)) continue;
        await rename(directory, target);
      }
      const nextManifest = { ...manifest, id };
      await this.writeManifest(target, nextManifest);
      await this.updateLatestPointerIfMatches(
        manifest.cameraId,
        manifest.screenId,
        manifest.id,
        id,
      );
    }
  }

  private async pruneUnlocked(now: Date): Promise<CameraSnapshotCleanupResult> {
    const records = (
      await Promise.all(
        (
          await this.snapshotDirectories()
        ).map((name) => this.readSnapshotRecord(name)),
      )
    ).filter((record): record is SnapshotRecord => Boolean(record));
    const active = new Map(records.map((record) => [record.id, record]));
    const protectedIds = await this.latestSnapshotIds();
    let deletedRecords = 0;
    let bytesFreed = 0;
    const remove = async (record: SnapshotRecord) => {
      if (protectedIds.has(record.id) || !active.has(record.id)) return false;
      await rm(record.directory, { recursive: true, force: true });
      active.delete(record.id);
      deletedRecords++;
      bytesFreed += record.bytes;
      return true;
    };

    if (this.retention.retentionDays > 0) {
      const cutoff =
        now.getTime() - this.retention.retentionDays * 24 * 60 * 60_000;
      for (const record of [...records].sort(
        (left, right) => left.capturedAtMs - right.capturedAtMs,
      ))
        if (record.capturedAtMs < cutoff) await remove(record);
    }

    if (this.retention.maxRecordsPerPair > 0) {
      const pairs = new Map<string, SnapshotRecord[]>();
      for (const record of active.values()) {
        const key = `${record.cameraId}\u0000${record.screenId}`;
        const group = pairs.get(key) ?? [];
        group.push(record);
        pairs.set(key, group);
      }
      for (const group of pairs.values()) {
        group.sort((left, right) => right.capturedAtMs - left.capturedAtMs);
        for (const record of group.slice(this.retention.maxRecordsPerPair))
          await remove(record);
      }
    }

    if (this.retention.maxTotalBytes > 0) {
      let remainingBytes = [...active.values()].reduce(
        (sum, record) => sum + record.bytes,
        0,
      );
      for (const record of [...active.values()].sort(
        (left, right) => left.capturedAtMs - right.capturedAtMs,
      )) {
        if (remainingBytes <= this.retention.maxTotalBytes) break;
        if (await remove(record))
          remainingBytes = [...active.values()].reduce(
            (sum, item) => sum + item.bytes,
            0,
          );
      }
    }

    return {
      deletedRecords,
      bytesFreed,
      remainingRecords: active.size,
      remainingBytes: [...active.values()].reduce(
        (sum, record) => sum + record.bytes,
        0,
      ),
      protectedLatestRecords: records.filter((record) =>
        protectedIds.has(record.id),
      ).length,
    };
  }

  private async snapshotDirectories() {
    try {
      return (await readdir(this.root, { withFileTypes: true }))
        .filter(
          (entry) =>
            entry.isDirectory() &&
            entry.name !== 'latest' &&
            SNAPSHOT_DIRECTORY_PATTERN.test(entry.name),
        )
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private async readSnapshotRecord(
    directoryName: string,
  ): Promise<SnapshotRecord | undefined> {
    const directory = join(this.root, directoryName);
    try {
      const manifest = await this.readManifestFile(directory);
      if (!manifest || manifest.id !== directoryName) return;
      const capturedAtMs = Date.parse(manifest.capturedAt);
      if (!Number.isFinite(capturedAtMs)) return;
      const bytes = await this.recordBytes(
        directory,
        manifest.raw.file,
        manifest.corrected.file,
      );
      return {
        id: directoryName,
        directory,
        capturedAtMs,
        cameraId: manifest.cameraId,
        screenId: manifest.screenId,
        bytes,
      };
    } catch {
      return;
    }
  }

  private async readManifestFile(
    directory: string,
  ): Promise<CameraSnapshotManifest | undefined> {
    try {
      const manifest = JSON.parse(
        await readFile(join(directory, 'snapshot.json'), 'utf8'),
      ) as Partial<CameraSnapshotManifest>;
      if (
        manifest.version !== 1 ||
        typeof manifest.id !== 'string' ||
        typeof manifest.capturedAt !== 'string' ||
        typeof manifest.cameraId !== 'string' ||
        typeof manifest.screenId !== 'string' ||
        typeof manifest.screenName !== 'string' ||
        !manifest.raw ||
        typeof manifest.raw.file !== 'string' ||
        !SNAPSHOT_FILE_PATTERN.test(manifest.raw.file) ||
        !manifest.corrected ||
        typeof manifest.corrected.file !== 'string' ||
        !SNAPSHOT_FILE_PATTERN.test(manifest.corrected.file)
      )
        return;
      return manifest as CameraSnapshotManifest;
    } catch {
      return;
    }
  }

  private async recordBytes(directory: string, ...files: readonly string[]) {
    const sizes = await Promise.all(
      ['snapshot.json', ...files].map(
        async (file) => (await stat(join(directory, file))).size,
      ),
    );
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  private async latestSnapshotIds() {
    try {
      const entries = await readdir(this.latestRoot, { withFileTypes: true });
      const ids = await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
          .map(async (entry) => {
            try {
              const pointer = JSON.parse(
                await readFile(join(this.latestRoot, entry.name), 'utf8'),
              ) as { id?: unknown };
              return typeof pointer.id === 'string' ? pointer.id : undefined;
            } catch {
              return undefined;
            }
          }),
      );
      return new Set(ids.filter((id): id is string => Boolean(id)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
      throw error;
    }
  }

  private async repairLatestPointers() {
    const newest = new Map<string, SnapshotRecord>();
    for (const name of await this.snapshotDirectories()) {
      const record = await this.readSnapshotRecord(name);
      if (!record) continue;
      const key = `${record.cameraId}\u0000${record.screenId}`;
      const current = newest.get(key);
      if (!current || record.capturedAtMs > current.capturedAtMs)
        newest.set(key, record);
    }
    for (const record of newest.values())
      await this.writeLatestPointer(
        record.cameraId,
        record.screenId,
        record.id,
      );
  }

  private async writeManifest(
    directory: string,
    manifest: CameraSnapshotManifest,
  ) {
    const file = join(directory, 'snapshot.json');
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(manifest, null, 2), {
      mode: 0o600,
    });
    await rename(temporary, file);
  }

  private async updateLatestPointerIfMatches(
    cameraId: string,
    screenId: string,
    previousId: string,
    id: string,
  ) {
    try {
      const pointer = JSON.parse(
        await readFile(this.latestFile(cameraId, screenId), 'utf8'),
      ) as { id?: unknown };
      if (pointer.id === previousId)
        await this.writeLatestPointer(cameraId, screenId, id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async exists(path: string) {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async runCleanup() {
    const result = await this.prune();
    if (result.deletedRecords > 0)
      console.info(
        `[camera-snapshots] removed ${result.deletedRecords} records (${result.bytesFreed} bytes); ${result.remainingRecords} remain`,
      );
    return result;
  }
}
