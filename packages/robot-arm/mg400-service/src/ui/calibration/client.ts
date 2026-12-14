import type { DebugLogoDrawingStatus } from '@midscene/robotics-shared/assisted-contracts';
import type {
  AssistedCalibrationAction,
  AssistedCalibrationInput,
  AssistedCalibrationSetup,
  AssistedCalibrationState,
  AssistedMappingInput,
  CalibrationCommand,
  CalibrationPhoneStatus,
  CalibrationSnapshot,
} from '@midscene/robotics-shared/contracts';
import type { VlmModelSettings } from '../components/robot-arm/vlm-model-settings';
/** Status and setup calls fail fast so a stalled page can be retried. */
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
/**
 * Motion commands hold the request open until the robot finishes. A reference
 * search pays its cost in model rounds and routinely needs minutes, and a full
 * screen pass runs longer still. Abandoning the request client-side also
 * aborts the motion server-side, so these calls get a budget that only a real
 * hang can exhaust.
 */
const MOTION_REQUEST_TIMEOUT_MS = 15 * 60_000;
export const CALIBRATION_TIMEOUT_MESSAGE =
  'The calibration request timed out. Check the connection and retry.';
function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}
export interface CalibrationClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  /** Present for an embedded Device queue lease. */
  attemptId?: string;
  fetch?: typeof globalThis.fetch;
}
export class CalibrationRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
  get requiresCameraCheck() {
    return (
      this.code === 'MAPPING_REQUIRED' ||
      this.code === 'VISION_BINDING_CHANGED' ||
      this.code === 'CALIBRATION_MISMATCH'
    );
  }
}
export class CalibrationClient {
  private readonly baseUrl: string;
  constructor(private readonly options: CalibrationClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
  }
  private async request<T>(
    path: string,
    body?: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    let response: Response;
    try {
      response = await (this.options.fetch ?? globalThis.fetch)(
        `${this.baseUrl}${path}`,
        {
          method: body === undefined ? 'GET' : 'POST',
          headers:
            body === undefined
              ? undefined
              : {
                  'Content-Type': 'application/json',
                  ...(this.options.attemptId
                    ? { 'X-Calibration-Attempt': this.options.attemptId }
                    : {}),
                },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? timeoutMs),
        },
      );
    } catch (error) {
      // The only signal on these requests is the deadline, so a timeout here is
      // the request budget expiring, not an operator cancel.
      if (isTimeoutError(error))
        throw new CalibrationRequestError(CALIBRATION_TIMEOUT_MESSAGE);
      throw error;
    }
    const data = await response.json();
    if (!response.ok)
      throw new CalibrationRequestError(
        data.error?.message ??
          data.error ??
          `Calibration request failed (${response.status})`,
        data.code,
      );
    return data as T;
  }
  subscribeCalibration(
    update: (snapshot: CalibrationSnapshot) => void,
    disconnected: () => void,
  ) {
    const source = new EventSource(
      `${this.baseUrl}/assisted-calibration/events`,
    );
    source.onmessage = (event) => update(JSON.parse(event.data));
    source.onerror = disconnected;
    return () => source.close();
  }
  debugLogoStatus() {
    return this.request<DebugLogoDrawingStatus | null>('/debug-logo');
  }
  startDebugLogo() {
    return this.request<DebugLogoDrawingStatus>('/debug-logo', {
      confirmed: true,
    });
  }
  async calibrationPhoneStatus(): Promise<CalibrationPhoneStatus> {
    return this.request('/assisted-calibration/phone');
  }
  async assistedCalibration(): Promise<AssistedCalibrationState | null> {
    return (
      await this.request<{
        session: AssistedCalibrationState | null;
      }>('/assisted-calibration')
    ).session;
  }
  async assistedCalibrationSetup(): Promise<AssistedCalibrationSetup> {
    return (
      await this.request<{
        setup: AssistedCalibrationSetup;
      }>('/assisted-calibration/setup')
    ).setup;
  }
  async prepareAssistedCalibration(
    input: AssistedCalibrationInput,
  ): Promise<AssistedCalibrationSetup> {
    return (
      await this.request<{
        setup: AssistedCalibrationSetup;
      }>('/assisted-calibration/setup', input)
    ).setup;
  }
  async mapAssistedCalibration(
    output?: AssistedMappingInput,
  ): Promise<AssistedCalibrationSetup> {
    return (
      await this.request<{
        setup: AssistedCalibrationSetup;
      }>(
        '/assisted-calibration/setup/mapping',
        output ?? {},
        MOTION_REQUEST_TIMEOUT_MS,
      )
    ).setup;
  }
  async releaseCalibrationImaging(): Promise<AssistedCalibrationSetup> {
    return (
      await this.request<{
        setup: AssistedCalibrationSetup;
      }>('/assisted-calibration/setup/imaging/release', {})
    ).setup;
  }
  async createAssistedCalibration(): Promise<AssistedCalibrationState> {
    return (
      await this.request<{
        session: AssistedCalibrationState;
      }>('/assisted-calibration', {})
    ).session;
  }
  async locateCalibrationReference(
    sessionId: string,
    model: VlmModelSettings,
    bootstrap = false,
  ): Promise<AssistedCalibrationState> {
    return (
      await this.request<{ session: AssistedCalibrationState }>(
        '/reference/locate',
        {
          sessionId,
          model,
          confirmed: true,
          ...(bootstrap ? { bootstrap: true } : {}),
        },
        MOTION_REQUEST_TIMEOUT_MS,
      )
    ).session;
  }
  async assistedCalibrationCommand(
    id: string,
    action: AssistedCalibrationAction,
    confirmed = false,
    attemptId?: string,
    drawLogo?: boolean,
  ): Promise<AssistedCalibrationState> {
    return (
      await this.request<{
        session: AssistedCalibrationState;
      }>(
        `/assisted-calibration/${encodeURIComponent(id)}/commands`,
        {
          action,
          confirmed,
          attemptId,
          drawLogo,
        },
        MOTION_REQUEST_TIMEOUT_MS,
      )
    ).session;
  }
  async assistedCalibrationSafety(
    id: string,
    command: CalibrationCommand,
  ): Promise<AssistedCalibrationState> {
    return (
      await this.request<{
        session: AssistedCalibrationState;
      }>(
        `/assisted-calibration/${encodeURIComponent(id)}/safety`,
        command,
        MOTION_REQUEST_TIMEOUT_MS,
      )
    ).session;
  }
}
export function createCalibrationClient(options: CalibrationClientOptions) {
  return new CalibrationClient(options);
}
