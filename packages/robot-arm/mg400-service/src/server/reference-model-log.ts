import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isRobotArmError } from '@midscene/arm-kit';
import type { ReferenceObservation } from '@midscene/arm-kit/internal/calibration-server/host';
import type { ReferenceObservationDebug } from '@midscene/robotics-shared/assisted-contracts';
import { getDebug } from '@midscene/shared/logger';
import type { VisionTrace } from './viewpoint-classifier.js';

/**
 * Model round trips for reference positioning are the bulk of what the search
 * waits on, so they go to the calibration workflow's log file. The scope names
 * the attempt, which is the key on the `Reference positioning timing` line.
 */
const writeTrace = getDebug('robot-arm:web-calibration');

export function logReferenceModelTrace(scope: string, trace: VisionTrace) {
  const parts = [
    `[reference-model] ${scope}`,
    `model=${trace.model}`,
    `endpoint=${trace.endpoint}`,
    `duration=${trace.durationMs}ms`,
  ];
  if (trace.status !== undefined) parts.push(`status=${trace.status}`);
  if (trace.finishReason) parts.push(`finish=${trace.finishReason}`);
  if (trace.responseChars !== undefined)
    parts.push(`chars=${trace.responseChars}`);
  if (trace.error) {
    const error = trace.error.replace(/\s+/g, ' ').slice(0, 300);
    parts.push(`error=${error}`);
  }
  const line = parts.join(' ');
  writeTrace(line);
  // Keep the terminal echo the service had before the line also hit the file.
  if (trace.error) console.warn(line);
  else console.info(line);
}

/** Keep the source frames and result together without delaying robot motion. */
export async function logReferenceObservation<
  T extends { debug: ReferenceObservationDebug; detailFrame?: Buffer },
>(
  scope: { auditFile?: string; attemptId: string; screenId: string },
  observation: ReferenceObservation,
  inspection: Promise<T>,
): Promise<T> {
  const { auditFile, attemptId, screenId } = scope;
  const {
    overhead,
    side,
    clearanceCheck,
    clearanceLift,
    clearanceReference,
    landingCheck,
  } = observation;
  if (
    !auditFile ||
    !side ||
    (!clearanceCheck && !landingCheck) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(attemptId)
  )
    return inspection;

  const capturedAt = overhead.capturedAt;
  const category = landingCheck ? 'reference-landing' : 'reference-clearance';
  const save = async (
    reading: unknown,
    detailFrame?: Buffer,
    error?: string,
  ) => {
    try {
      const directory = join(dirname(auditFile), category, attemptId);
      const files = {
        overhead: `${capturedAt}-overhead.jpg`,
        side: `${capturedAt}-side.jpg`,
        detail: detailFrame ? `${capturedAt}-detail.jpg` : undefined,
      };
      await mkdir(directory, { recursive: true });
      await Promise.all([
        writeFile(join(directory, files.overhead), overhead.jpeg),
        writeFile(join(directory, files.side), side.jpeg),
        ...(detailFrame && files.detail
          ? [writeFile(join(directory, files.detail), detailFrame)]
          : []),
      ]);
      await writeFile(
        join(directory, `${capturedAt}.json`),
        JSON.stringify({
          attemptId,
          screenId,
          capturedAt,
          sideCapturedAt: side.capturedAt,
          clearanceCheck,
          clearanceLift: clearanceLift && {
            sideCapturedAt: clearanceLift.side.capturedAt,
            liftedMm: clearanceLift.liftedMm,
          },
          clearanceReference: clearanceReference && {
            capturedAt: clearanceReference.overhead.capturedAt,
            sideCapturedAt: clearanceReference.side.capturedAt,
            deltaZMm: clearanceReference.deltaZMm,
            operatorConfirmedHeight: clearanceReference.operatorConfirmedHeight,
          },
          landingCheck,
          files,
          reading,
          error,
        }),
      );
    } catch (error) {
      writeTrace(
        `[${category}] attempt=${attemptId} capturedAt=${capturedAt} could not save observation: ${String(error)}`,
      );
    }
  };
  try {
    const outcome = await inspection;
    if (outcome.debug.localTracking)
      writeTrace(
        `[reference-local] attempt=${attemptId} ${JSON.stringify(outcome.debug.localTracking)}`,
      );
    if (outcome.debug.entryTracking)
      writeTrace(
        `[reference-entry-local] attempt=${attemptId} capturedAt=${capturedAt} ${JSON.stringify(outcome.debug.entryTracking)}`,
      );
    void save(outcome.debug, outcome.detailFrame);
    return outcome;
  } catch (error) {
    if (landingCheck?.entryTracking)
      writeTrace(
        `[reference-entry-local] attempt=${attemptId} capturedAt=${capturedAt} ${JSON.stringify({ mode: 'shadow', result: 'fallback', reason: 'model-observation-failed' })}`,
      );
    void save(
      isRobotArmError(error) ? error.details?.referenceObservation : undefined,
      undefined,
      String(error),
    );
    throw error;
  }
}
