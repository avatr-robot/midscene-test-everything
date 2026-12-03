import type {
  CalibrationBatchCommand,
  CalibrationBatchPlan,
  CalibrationBatchSamplingMode,
  CalibrationBatchState,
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
  calibrationBatchPlan(cameraId: string, firstScreenId?: string) {
    return this.request<CalibrationBatchPlan>('plan', {
      cameraId,
      ...(firstScreenId ? { firstScreenId } : {}),
    });
  }
  screens(signal?: AbortSignal) {
    return this.request<WorkstationScreenState[]>('screens', {}, signal);
  }
  /**
   * One real model call before the batch starts. It owns a longer timeout and
   * skips the shared screen-request slot so a slow model cannot stall polling.
   */
  checkReferenceModel(referenceModel: VlmModelSettings) {
    return priorityMarkerRequest<{ ok: true }>(
      '/api/calibration-batch',
      {
        action: 'check-model',
        cameraId: this.cameraId,
        referenceModel,
      },
      60_000,
    );
  }
  startCalibrationBatch(input: {
    cameraId: string;
    planVersion: string;
    firstScreenId?: string;
    auto: true;
    horizontalConfirmed: true;
    compliantSetupConfirmed?: true;
    samplingMode?: CalibrationBatchSamplingMode;
    acceptance?: 'manual';
    drawLogo?: boolean;
    referenceModel?: VlmModelSettings;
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
