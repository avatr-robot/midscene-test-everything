import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { referenceEntrySegment } from '@midscene/arm-kit/internal/calibration/reference-entry-projection';
import type { ReferenceCameraWitness } from '@midscene/arm-kit/internal/calibration/workflow';
import type {
  ReferenceObservationDebug,
  WebPoint,
} from '@midscene/robotics-shared/assisted-contracts';
import { pointDistance } from '@midscene/robotics-shared/camera/vision-geometry';
import { jpegSize } from '@midscene/robotics-vision/camera/jpeg-size';
import { trackStylusSegment } from '@midscene/robotics-vision/camera/stylus-axis';

const AGREEMENT_DISTANCE = 3;
const MAX_REFINEMENT_DISTANCE = 25;

export type ReferenceBoundaryTipReview =
  | {
      status: 'confirmed' | 'refined';
      point: WebPoint;
      measured: WebPoint;
      difference: number;
    }
  | {
      status: 'unavailable' | 'unconfirmed';
      reason:
        | 'missing-archive-index'
        | 'unreadable-archive'
        | 'mismatched-archive'
        | 'missing-side-axis'
        | 'endpoint-unconfirmed'
        | 'endpoint-outside-search';
      measured?: WebPoint;
      difference?: number;
    };

interface ArchivedReferenceReading {
  attemptId?: string;
  capturedAt?: number;
  files?: { side?: string };
  reading?: ReferenceObservationDebug;
}

/** Re-read the exact full-frame side JPEG using the recorded tip/shaft only as a search hint. */
export async function reviewReferenceBoundaryTip(
  auditFile: string | undefined,
  witness: ReferenceCameraWitness,
  signal?: AbortSignal,
): Promise<ReferenceBoundaryTipReview> {
  signal?.throwIfAborted();
  const capture = witness.capture;
  if (
    !auditFile ||
    !capture ||
    !Number.isSafeInteger(capture.at) ||
    capture.at <= 0 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(capture.attemptId) ||
    (capture.category !== 'reference-landing' &&
      capture.category !== 'reference-clearance')
  )
    return { status: 'unavailable', reason: 'missing-archive-index' };

  const directory = join(
    dirname(auditFile),
    capture.category,
    capture.attemptId,
  );
  const file = `${capture.at}-side.jpg`;
  let archive: ArchivedReferenceReading | null;
  let jpeg: Buffer;
  let size: ReturnType<typeof jpegSize>;
  try {
    const [metadata, image] = await Promise.all([
      readFile(join(directory, `${capture.at}.json`), {
        encoding: 'utf8',
        signal,
      }),
      readFile(join(directory, file), { signal }),
    ]);
    archive = JSON.parse(metadata);
    jpeg = image;
    size = jpegSize(jpeg);
  } catch {
    signal?.throwIfAborted();
    return { status: 'unavailable', reason: 'unreadable-archive' };
  }
  if (
    archive?.attemptId !== capture.attemptId ||
    archive.capturedAt !== capture.at ||
    archive.files?.side !== file ||
    size.width !== witness.frames.sideSize.width ||
    size.height !== witness.frames.sideSize.height
  )
    return { status: 'unavailable', reason: 'mismatched-archive' };

  const axis = archive.reading?.landing?.side;
  if (
    !axis?.tip ||
    !axis.shaft ||
    ![axis.tip.x, axis.tip.y, axis.shaft.x, axis.shaft.y].every(Number.isFinite)
  )
    return { status: 'unavailable', reason: 'missing-side-axis' };
  const hint = { tip: axis.tip, shaft: axis.shaft };
  const segment = referenceEntrySegment(hint);
  if (!segment) return { status: 'unavailable', reason: 'missing-side-axis' };
  if (pointDistance(witness.sample.side, segment.tip) > 0.01)
    return { status: 'unavailable', reason: 'mismatched-archive' };

  const measured = await trackStylusSegment(
    jpeg,
    hint,
    pointDistance(segment.tip, segment.body),
  );
  signal?.throwIfAborted();
  if (!measured?.shaftSegment)
    return { status: 'unconfirmed', reason: 'endpoint-unconfirmed' };
  const difference = pointDistance(witness.sample.side, measured.tip);
  if (difference > MAX_REFINEMENT_DISTANCE)
    return {
      status: 'unconfirmed',
      reason: 'endpoint-outside-search',
      measured: measured.tip,
      difference,
    };
  const agrees = difference <= AGREEMENT_DISTANCE;
  return {
    status: agrees ? 'confirmed' : 'refined',
    point: agrees ? witness.sample.side : measured.tip,
    measured: measured.tip,
    difference,
  };
}
