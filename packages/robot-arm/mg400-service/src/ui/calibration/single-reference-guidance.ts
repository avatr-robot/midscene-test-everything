import type {
  CalibrationReferenceGuidance,
  SingleReferenceProgress,
} from '@midscene/robotics-shared/assisted-contracts';

/**
 * The batch page reads its model observation from the batch guidance, which is
 * polled with the batch state. The single-screen search reports the same facts
 * through a transient progress snapshot, so adapt it to the guidance shape the
 * shared running-status, preview and legend components already understand.
 */
export function singleReferenceGuidance(
  progress: SingleReferenceProgress | undefined,
  screenId: string,
): CalibrationReferenceGuidance | undefined {
  if (!progress || progress.screenId !== screenId) return undefined;
  return {
    screenId,
    phase: progress.phase,
    visionRequest: progress.visionRequest,
    ...(progress.modelSummary && { modelSummary: progress.modelSummary }),
    ...(progress.observation && { observation: progress.observation }),
    ...(progress.overheadTip !== undefined && {
      overheadTip: progress.overheadTip,
    }),
  };
}
