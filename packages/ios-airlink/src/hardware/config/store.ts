import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeviceConfig, IPhoneDeviceOptions } from '../types.js';

import { directory as configDirectory } from '../../settings.js';

export class DeviceSelectionRequired extends Error {
  constructor(readonly devices: DeviceConfig[]) {
    super('Multiple devices match. Select a device.');
  }
}

/** Only the device service writes this store. Writes are serialized and atomic. */
export class DeviceConfigStore {
  constructor(private directory = configDirectory) {}
  private devices: DeviceConfig[] = [];
  private pending: Promise<unknown> = Promise.resolve();
  async load() {
    try {
      const value = JSON.parse(
        await readFile(join(this.directory, 'devices.json'), 'utf8'),
      );
      if (
        value.version !== 1 ||
        !Array.isArray(value.devices) ||
        !value.devices.every(
          (d: DeviceConfig) =>
            typeof d.id === 'string' &&
            typeof d.name === 'string' &&
            ['usb', 'airplay', 'camera', 'simulator'].includes(
              d.screen?.source,
            ),
        )
      )
        throw new Error('Invalid device configuration');
      this.devices = value.devices;
      // Older versions could save several records for the same phone/source.
      // The last occurrence is the most recently saved record.
      const unique = this.devices.filter(
        (device, index, devices) =>
          !device.bluetoothPeerId ||
          !devices
            .slice(index + 1)
            .some(
              (other) =>
                other.bluetoothPeerId === device.bluetoothPeerId &&
                other.screen.source === device.screen.source,
            ),
      );
      if (unique.length !== this.devices.length) {
        this.devices = unique;
        await this.save(unique[unique.length - 1]);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  list() {
    return structuredClone(this.devices);
  }
  resolve(options: IPhoneDeviceOptions): DeviceConfig {
    // A selected Bluetooth phone and source identify the saved configuration.
    const physicalSelection =
      !options.id &&
      (options.bluetoothPeerId || (!options.name && options.screen));
    const matches = this.devices.filter((d) =>
      physicalSelection
        ? options.bluetoothPeerId
          ? d.bluetoothPeerId === options.bluetoothPeerId &&
            (!options.screen || d.screen.source === options.screen.source)
          : options.screen?.source === 'usb' &&
              d.screen.source === 'usb' &&
              Boolean(options.screen.deviceId)
            ? d.screen.deviceId === options.screen.deviceId
            : options.screen?.source === 'camera' && options.screen.cameraId
              ? (d.camera?.cameraId ??
                  (d.screen.source === 'camera'
                    ? d.screen.cameraId
                    : undefined)) === options.screen.cameraId
              : options.screen?.source === 'simulator' &&
                  d.screen.source === 'simulator' &&
                  Boolean(options.screen.udid)
                ? d.screen.udid === options.screen.udid
                : false
        : options.id
          ? d.id === options.id
          : options.name
            ? d.name === options.name &&
              (!options.screen || d.screen.source === options.screen.source)
            : true,
    );
    // An explicit phone/source never needs an intermediate profile picker.
    if (
      physicalSelection &&
      options.bluetoothPeerId &&
      options.screen &&
      matches.length > 1
    )
      matches.splice(0, matches.length - 1);
    if (matches.length > 1)
      throw new DeviceSelectionRequired(structuredClone(matches));
    if (options.id && matches.length === 0)
      throw new Error('Saved device ID not found');
    const found = matches[0];
    if (!found)
      return structuredClone({
        id: randomUUID(),
        name: options.name ?? 'iPhone',
        screen: options.screen ?? { source: 'usb' },
        bluetoothPeerId: options.bluetoothPeerId,
      });
    if (
      options.screen &&
      options.screen.source !== found.screen.source &&
      found.bluetoothPeerId
    )
      return this.resolve({
        ...options,
        id: undefined,
        name: undefined,
        bluetoothPeerId: options.bluetoothPeerId ?? found.bluetoothPeerId,
      });
    const config = structuredClone(found);
    if (options.screen) {
      const next = options.screen;
      const changed =
        next.source !== found.screen.source ||
        (next.source === 'usb' &&
          next.deviceId !== undefined &&
          (found.screen.source !== 'usb' ||
            next.deviceId !== found.screen.deviceId)) ||
        (next.source === 'camera' &&
          next.cameraId !== undefined &&
          next.cameraId !== found.camera?.cameraId) ||
        (next.source === 'simulator' &&
          next.udid !== undefined &&
          (found.screen.source !== 'simulator' ||
            next.udid !== found.screen.udid));
      config.screen =
        next.source === found.screen.source
          ? { ...found.screen, ...next }
          : structuredClone(next);
      // A new capture binding must be confirmed against the Bluetooth phone.
      // Keep the system pairing; only repeat the local identity confirmation.
      if (changed) {
        config.bluetoothPeerId = undefined;
        config.pointerMotion = undefined;
        if (next.source === 'camera') config.camera = undefined;
      }
    }
    if (options.bluetoothPeerId)
      config.bluetoothPeerId = options.bluetoothPeerId;
    if (options.reuseConfiguration === false) {
      config.camera = undefined;
      config.pointerMotion = undefined;
    }
    return config;
  }
  async save(config: DeviceConfig) {
    const operation = this.pending.then(async () => {
      const next = this.devices
        .filter(
          (d) =>
            d.id !== config.id &&
            !(
              config.bluetoothPeerId &&
              d.bluetoothPeerId === config.bluetoothPeerId &&
              d.screen.source === config.screen.source
            ) &&
            !(
              config.screen.source === 'simulator' &&
              config.screen.udid &&
              d.screen.source === 'simulator' &&
              d.screen.udid === config.screen.udid
            ),
        )
        .concat(structuredClone(config));
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const target = join(this.directory, 'devices.json');
      const temporary = `${target}.${randomUUID()}.tmp`;
      await writeFile(
        temporary,
        JSON.stringify({ version: 1, devices: next }, null, 2),
        { mode: 0o600 },
      );
      await rename(temporary, target);
      this.devices = next;
    });
    this.pending = operation.catch(() => undefined);
    await operation;
  }
}
