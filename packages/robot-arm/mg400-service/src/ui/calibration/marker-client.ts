import type {
  LanAddress,
  MarkerCalibrationAddTargetResult,
  MarkerCalibrationCreateResult,
  MarkerCalibrationDetectionResponse,
  MarkerCalibrationSession,
  ScreenDeviceSummary,
  TargetDisplayCreateInput,
  TargetDisplaySession,
} from '@midscene/robotics-shared/marker-contracts';
import { t } from './i18n';
export type {
  ScreenDeviceSummary,
  TargetDisplaySession,
  LanAddress,
} from '@midscene/robotics-shared/marker-contracts';
export class RobotVisionApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
/**
 * Screen and marker calls share at most two browser connections. A stuck
 * display/status query otherwise stacks with its own polling until all six
 * per-origin connections are gone and the arm/camera requests time out.
 */
const MAX_SCREEN_REQUESTS = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/**
 * The service captures up to three focus/exposure attempts before it answers.
 * Abandoning the request earlier loses a result the camera already produced.
 */
const MARKER_DETECTION_TIMEOUT_MS = 120_000;
const MARKER_APPLY_TIMEOUT_MS = 60_000;
const STATUS_POLL_TIMEOUT_MS = 15_000;
/**
 * Background polls share the screen transport with long capture requests.
 * Their timeout is transport pressure, not a calibration failure, so callers
 * keep the previous state instead of showing "signal timed out" to the user.
 */
export function isTransientMarkerRequestError(error: unknown) {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}
let activeScreenRequests = 0;
const screenRequestWaiters: Array<{
  resolve(): void;
  reject(reason: unknown): void;
  signal?: AbortSignal;
  abort?: () => void;
}> = [];

async function withScreenRequestSlot<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (activeScreenRequests >= MAX_SCREEN_REQUESTS)
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        abort: undefined as (() => void) | undefined,
      };
      waiter.abort = () => {
        const index = screenRequestWaiters.indexOf(waiter);
        if (index >= 0) screenRequestWaiters.splice(index, 1);
        signal?.removeEventListener('abort', waiter.abort!);
        reject(signal?.reason ?? new Error('Screen request cancelled'));
      };
      signal?.addEventListener('abort', waiter.abort, { once: true });
      screenRequestWaiters.push(waiter);
    });
  activeScreenRequests += 1;
  try {
    signal?.throwIfAborted();
    return await work();
  } finally {
    activeScreenRequests -= 1;
    const next = screenRequestWaiters.shift();
    if (next) {
      next.signal?.removeEventListener('abort', next.abort!);
      next.resolve();
    }
  }
}

async function performMarkerRequest<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const response = await fetch(path, {
    signal,
    method: body === undefined ? 'GET' : 'POST',
    headers:
      body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok)
    throw new RobotVisionApiError(
      t(value.error?.message ?? value.error ?? 'Screen request failed'),
      value.code,
      value.details,
    );
  return value;
}

export function markerRequest<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  // Start the timeout before waiting for a request slot so one stuck screen
  // request cannot queue the rest of the calibration UI indefinitely.
  const timeout = AbortSignal.timeout(
    options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return withScreenRequestSlot(
    () => performMarkerRequest(path, body, requestSignal),
    requestSignal,
  );
}

export function priorityMarkerRequest<T>(
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return performMarkerRequest(
    path,
    body,
    signal ? AbortSignal.any([signal, timeout]) : timeout,
  );
}
/** Local transport for the original marker-calibration UI. */
export class RobotVisionClient {
  constructor(readonly cameraId: string) {}
  private request<T>(
    action: string,
    body: unknown,
    options?: { timeoutMs?: number },
  ) {
    return markerRequest<T>(
      '/api/marker-calibrations',
      {
        cameraId: this.cameraId,
        action,
        ...(body as object),
      },
      undefined,
      options,
    );
  }
  createMarkerCalibration(
    _streamId: string,
    names?: string[],
    screenId?: string,
    screenIds?: string[],
  ) {
    return this.request<MarkerCalibrationCreateResult>('create', {
      names,
      screenIds: screenIds ?? (screenId ? [screenId] : undefined),
    });
  }
  markerCalibrationStatus(id: string, token: string) {
    // The service answers status from its snapshot while detection runs, so a
    // poll must not queue behind the capture request that holds the slot.
    return priorityMarkerRequest<MarkerCalibrationSession>(
      '/api/marker-calibrations',
      { cameraId: this.cameraId, action: 'status', id, token },
      STATUS_POLL_TIMEOUT_MS,
    );
  }
  cancelMarkerCalibration(id: string, token: string) {
    return this.request<void>('cancel', { id, token });
  }
  addMarkerCalibrationTarget(id: string, token: string, name: string) {
    return this.request<MarkerCalibrationAddTargetResult>('add', {
      id,
      token,
      name,
    });
  }
  detectMarkerCalibration(
    id: string,
    token: string,
    targetIds?: string[],
    options?: { temporal?: boolean },
  ) {
    return this.request<MarkerCalibrationDetectionResponse>(
      'detect',
      {
        id,
        token,
        targetIds,
        ...options,
      },
      { timeoutMs: MARKER_DETECTION_TIMEOUT_MS },
    );
  }
  applyMarkerCalibration(id: string, token: string, allowMismatch = false) {
    return this.request<{
      screenIds: string[];
      mappingErrors: Record<string, string>;
    }>(
      'apply',
      { id, token, allowMismatch },
      { timeoutMs: MARKER_APPLY_TIMEOUT_MS },
    );
  }
}
export function screenDeviceUrl(publicUrl: string, address?: string) {
  const url = new URL(publicUrl);
  if (address) url.hostname = address;
  return url.href;
}
/** An offline phone or a slow connection must not hold up the screen picker. */
export function identifyScreen(cameraId: string, targetId: string) {
  void markerRequest(
    '/api/screen-pages',
    { action: 'identify', cameraId, targetId },
    AbortSignal.timeout(1600),
  ).catch(() => {});
}
export class ScreenCalibClient {
  constructor(readonly cameraId?: string) {}
  private request<T>(action: string, body: unknown = {}) {
    return markerRequest<T>('/api/screen-pages', {
      cameraId: this.cameraId,
      action,
      ...(body as object),
    });
  }
  installationConnection() {
    return this.listScreenDevices();
  }
  listScreenDevices() {
    return this.request<{
      devices: ScreenDeviceSummary[];
      addresses: LanAddress[];
      publicUrl: string;
      publicUrlConfigured?: boolean;
      pairing?: { path: string; code: string };
    }>('list');
  }
  listTargetDisplays() {
    return this.request<TargetDisplaySession[]>('displays');
  }
  createTargetDisplay(input: TargetDisplayCreateInput) {
    return this.request<TargetDisplaySession>('create-display', input);
  }
  closeTargetDisplay(id: string) {
    return this.request<void>('close-display', { id });
  }
  assignScreenDevice(
    id: string,
    input: {
      role: 'markers' | 'mapping';
      targetDisplayId?: string;
      cameraId?: string;
    },
  ) {
    return this.request<{ device: ScreenDeviceSummary }>('assign', {
      id,
      ...input,
    });
  }
  assignScreenDeviceCamera(id: string, cameraId: string) {
    return this.request<{ device: ScreenDeviceSummary }>('assign-camera', {
      id,
      cameraId,
    });
  }
  releaseScreenDevice(id: string) {
    return this.request<void>('release', { id });
  }
  restoreScreenDeviceHome(id: string) {
    return this.request<void>('release', { id, keepBinding: true });
  }
  /** Drops and re-opens the page transport so a suspended page reports again. */
  wakeScreenDevice(id: string) {
    return this.request<void>('wake', { id });
  }
  /** Forgets an offline page record whose browser identity is gone. */
  forgetScreenDevice(id: string) {
    return this.request<void>('forget', { id });
  }
  deleteScreen(cameraId: string, id: string) {
    return this.request<void>('delete-screen', { cameraId, id });
  }
  deleteScreenPage(cameraId: string, id: string) {
    return this.request<void>('delete-screen-page', { cameraId, id });
  }
  discardAddedScreen(cameraId: string, id: string) {
    return this.request<void>('discard-added-screen', {
      cameraId,
      id,
    });
  }
  deletePerspective(cameraId: string, id: string) {
    return this.request<void>('delete-perspective', { cameraId, id });
  }
  clearCameraPerspectives(
    cameraId: string,
    screenIds?: string[],
    resetInstallationTeaching = false,
  ) {
    return priorityMarkerRequest<void>('/api/screen-pages', {
      cameraId,
      action: 'clear-perspectives',
      screenIds,
      ...(resetInstallationTeaching ? { resetInstallationTeaching } : {}),
    });
  }
  renameScreen(cameraId: string, id: string, name: string) {
    return this.request<void>('rename-screen', { cameraId, id, name });
  }
  renameScreenDevice(id: string, name: string) {
    return this.request<void>('rename', { id, name });
  }
  createScreenBindLink(input: {
    visionSessionId: string;
    targets: { id: string; token: string }[];
    language: string;
  }) {
    return this.request<{ path: string; expiresAt: number }>(
      'bind-link',
      input,
    );
  }
}
