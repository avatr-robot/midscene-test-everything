import type {
  CalibrationBatchCommand,
  CalibrationBatchPlan,
  CalibrationBatchSamplingMode,
  CalibrationBatchState,
  CalibrationProbeStartCheck,
  WorkstationScreenState,
} from '@midscene/robotics-shared/assisted-contracts';
import type { VlmModelSettings } from '../components/robot-arm/vlm-model-settings';
import { markerRequest, priorityMarkerRequest } from './marker-client';
export class BatchClient {
  constructor(readonly cameraId: string) {}
  private async request<T>(
    action: string,
    input: object = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return markerRequest<T>(
      '/api/calibration-batch',
      {
        action,
        cameraId: this.cameraId,
        ...input,
      },
      signal,
    );
  }
  calibrationBatch(signal?: AbortSignal) {
    return this.request<CalibrationBatchState | null>('read', {}, signal);
  }
  calibrationBatchPlan(
    cameraId: string,
    firstScreenId?: string,
    signal?: AbortSignal,
    postponeBoundary = true,
  ) {
    return this.request<CalibrationBatchPlan>(
      'plan',
      {
        cameraId,
        ...(firstScreenId ? { firstScreenId } : {}),
        postponeBoundary,
      },
      signal,
    );
  }
  screens(signal?: AbortSignal) {
    return this.request<WorkstationScreenState[]>('screens', {}, signal);
  }
  checkProbeStart(
    sideCameraId: string,
    referenceModel: VlmModelSettings | undefined,
    signal: AbortSignal,
    screenId?: string,
  ) {
    return priorityMarkerRequest<CalibrationProbeStartCheck>(
      '/api/calibration-batch',
      {
        action: 'check-probe-start',
        cameraId: this.cameraId,
        sideCameraId,
        screenId,
        referenceModel,
      },
      50_000,
      signal,
    );
  }
  /**
   * One real model call before the batch starts. It owns a longer timeout and
   * skips the shared screen-request slot so a slow model cannot stall polling.
   */
  checkReferenceModel(
    referenceModel: VlmModelSettings,
    referenceBackupModel?: VlmModelSettings,
    signal?: AbortSignal,
  ) {
    return priorityMarkerRequest<
      | {
          ok: true;
          backupReady?: boolean;
          usingBackup?: boolean;
          backupError?: string;
        }
      | { ok: false; primaryError: string; backupError: string }
    >(
      '/api/calibration-batch',
      {
        action: 'check-model',
        cameraId: this.cameraId,
        referenceModel,
        referenceBackupModel,
      },
      60_000,
      signal,
    );
  }
  startCalibrationBatch(input: {
    cameraId: string;
    planVersion: string;
    firstScreenId?: string;
    postponeBoundary?: boolean;
    routeClearConfirmed?: true;
    auto?: true;
    horizontalConfirmed: true;
    compliantSetupConfirmed?: true;
    samplingMode?: CalibrationBatchSamplingMode;
    acceptance?: 'manual';
    drawLogo?: boolean;
    referenceModel?: VlmModelSettings;
    referenceBackupModel?: VlmModelSettings;
    startWithBackup?: boolean;
  }) {
    return this.request<CalibrationBatchState>('start', input);
  }
  calibrationBatchCommand(
    id: string,
    command: CalibrationBatchCommand,
    referenceModel?: VlmModelSettings,
  ) {
    // A stop or retry must be sent even when a polling request holds the slot.
    return priorityMarkerRequest<CalibrationBatchState>(
      '/api/calibration-batch',
      {
        action: 'command',
        cameraId: this.cameraId,
        id,
        command: command.action,
        revision: command.revision,
        referenceModel,
        ...(command.assertedClearance ? { assertedClearance: true } : {}),
      },
    );
  }
  clearCalibrationBatches() {
    return this.request<void>('clear');
  }
  deleteCalibration(calibrationProfileId: string) {
    return this.request<void>('delete-calibration', { calibrationProfileId });
  }
}
