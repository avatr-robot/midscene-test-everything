import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type CartesianPose, semanticJson } from '@midscene/arm-kit';
import { cameraProbeImage } from '@midscene/arm-kit/internal/calibration-server/camera-stereo-observation';
import type { StereoCameraSample } from '@midscene/arm-kit/internal/calibration/camera-stereo';
import type { CameraSession } from '@midscene/arm-kit/internal/camera/session';
import {
  contactPoint,
  distance,
  quaternionDistance,
} from '@midscene/arm-kit/internal/domain';
import { atomicJson } from '@midscene/arm-kit/internal/storage/layout';
import type { CameraFrame } from '@midscene/robotics-vision/camera/types';
import { getDebug } from '@midscene/shared/logger';
import { markerProbeTipReader } from './reference-observation.js';
import type { ViewpointModelConfig } from './viewpoint-classifier.js';

export type BoundaryMotionPhase = 'lift' | 'transfer' | 'parking';
export type BoundaryAttempt = { deviceId: string; attemptId: string };

type Tip = StereoCameraSample['tip'];
type SidePoint = StereoCameraSample['side'];
type EvidenceArchive = { auditFile: string; batchId: string };
type SelectionIssue = 'reference-overlap' | 'duplicate-pose';
type CaptureIssue =
  | 'duplicate-pose'
  | 'coverage-redundant'
  | 'frame-unavailable'
  | 'frames-incompatible'
  | 'pose-unconfirmed';
type ReadIssue = 'tip-unconfirmed' | 'vision-error' | 'model-timeout';

interface MotionObservation {
  phase: BoundaryMotionPhase;
  attempt?: BoundaryAttempt;
  context: string;
  frameKey: string;
  frames: [CameraFrame, CameraFrame];
  pose: CartesianPose;
  offsetMm: Tip;
  tip: Tip;
}

interface ReadResult {
  observation: MotionObservation;
  estimatedSide?: SidePoint;
  witness?: StereoCameraSample;
  issue?: ReadIssue;
}

export interface BoundarySideSelection {
  /** This tentative projection is used only to decide which frames to read. */
  project(tip: Tip): SidePoint | undefined;
  referencePixels?: readonly SidePoint[];
  targetX?: number;
}

type Candidate = Pick<ReadResult, 'observation' | 'estimatedSide'>;

export interface BoundaryMotionDiagnostics {
  captured: Partial<Record<BoundaryMotionPhase, number>>;
  captureRejected: Partial<Record<CaptureIssue, number>>;
  compatible: number;
  selectionRejected: Partial<Record<SelectionIssue, number>>;
  selected: Partial<Record<BoundaryMotionPhase, number>>;
  selectedCoverage?: ReturnType<typeof coverage>;
  requested: number;
  accepted: Partial<Record<BoundaryMotionPhase, number>>;
  acceptedCoverage?: ReturnType<typeof coverage>;
  sideImageCoverage?: {
    targetX?: number;
    projectedCandidates: number;
    reference?: ReturnType<typeof sideImageCoverage>;
    estimatedSelected?: ReturnType<typeof sideImageCoverage>;
    observedAccepted?: ReturnType<typeof sideImageCoverage>;
  };
  rejected: Partial<Record<ReadIssue, number>>;
  skipped?: 'no-model-read' | 'no-compatible-pairs' | 'no-independent-pairs';
  timedOut?: true;
}

const CAPTURE_LIMIT: Record<BoundaryMotionPhase, number> = {
  lift: 6,
  transfer: 2,
  parking: 1,
};
const MAX_MODEL_READS = 4;
const FRAME_WAIT_MS = 450;
const MAX_FRAME_SKEW_MS = 300;
const MODEL_WAIT_MS = 10_000;
const HEIGHT_BAND_MM = 8;
const INDEPENDENT_SEPARATION_MM = 8;
const SIDE_SELECTION_BIN = 20;
const writeTrace = getDebug('robot-arm:web-calibration');

function separation(a: Tip, b: Tip) {
  // A different height gives the camera fit an independent constraint.
  return Math.hypot(a.x - b.x, a.y - b.y, 2 * (a.z - b.z));
}

function motionFrameKey(overhead?: CameraFrame, side?: CameraFrame) {
  const overheadSize = overhead && cameraProbeImage(overhead);
  const sideSize = side && cameraProbeImage(side);
  if (overheadSize && sideSize) return semanticJson({ overheadSize, sideSize });
}

function coverage(points: readonly Tip[]) {
  const heights = points.map(({ z }) => z).sort((a, b) => a - b);
  let heightBands = 0;
  let lastBand = Number.NEGATIVE_INFINITY;
  for (const z of heights) {
    if (z - lastBand < HEIGHT_BAND_MM) continue;
    heightBands++;
    lastBand = z;
  }
  const [meanX, meanY] = (['x', 'y'] as const).map(
    (axis) =>
      points.reduce((sum, point) => sum + point[axis], 0) / points.length,
  );
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const { x, y } of points) {
    const dx = x - meanX;
    const dy = y - meanY;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  const xyMinorSpreadMm = Math.sqrt(
    Math.max(0, (xx + yy - Math.hypot(xx - yy, 2 * xy)) / (2 * points.length)),
  );
  const xySpreadMm = Math.sqrt((xx + yy) / points.length);
  return { heightBands, xyMinorSpreadMm, xySpreadMm };
}

function compareCoverage(
  a: ReturnType<typeof coverage>,
  b: ReturnType<typeof coverage>,
) {
  // Compare millimetres at integer precision to avoid swapping nearly identical poses.
  return (
    a.heightBands - b.heightBands ||
    Math.round(a.xyMinorSpreadMm) - Math.round(b.xyMinorSpreadMm) ||
    Math.round(a.xySpreadMm) - Math.round(b.xySpreadMm)
  );
}

function visibleSidePoint(point?: SidePoint): point is SidePoint {
  return Boolean(
    point && [point.x, point.y].every((value) => value >= 0 && value <= 1000),
  );
}

function sideImageCoverage(points: readonly SidePoint[], targetX?: number) {
  if (!points.length) return;
  const xs = points.map(({ x }) => x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  return {
    count: points.length,
    minX,
    maxX,
    ...(targetX !== undefined && {
      nearestTargetX: Math.min(...xs.map((x) => Math.abs(x - targetX))),
    }),
  };
}

/** At most nine retained pairs compete for the four optional reads. */
function selectModelReads(
  available: readonly Candidate[],
  anchors: readonly Tip[],
  knownSide: readonly SidePoint[],
  targetX?: number,
) {
  if (available.length <= MAX_MODEL_READS) return available;
  const baseline = sideImageCoverage(knownSide, targetX);
  let best = available.slice(0, MAX_MODEL_READS);
  const score = (group: readonly Candidate[]) => {
    const spatial = coverage([
      ...anchors,
      ...group.map(({ observation }) => observation.tip),
    ]);
    const image = sideImageCoverage(
      [
        ...knownSide,
        ...group
          .map(({ estimatedSide }) => estimatedSide)
          .filter(visibleSidePoint),
      ],
      targetX,
    );
    // Use coarse differences because the camera model is still being verified.
    const knownGap = baseline?.nearestTargetX ?? 1000;
    const targetGain = knownGap - (image?.nearestTargetX ?? knownGap);
    const knownSpan = baseline ? baseline.maxX - baseline.minX : 0;
    const imageSpanGain =
      (image ? image.maxX - image.minX : knownSpan) - knownSpan;
    return {
      spatial,
      targetGain: Math.floor(targetGain / SIDE_SELECTION_BIN),
      imageSpanGain: Math.floor(imageSpanGain / SIDE_SELECTION_BIN),
    };
  };
  let bestCoverage = score(best);
  const visit = (from: number, group: Candidate[]) => {
    if (group.length === MAX_MODEL_READS) {
      const candidateCoverage = score(group);
      const improvement =
        candidateCoverage.spatial.heightBands -
          bestCoverage.spatial.heightBands ||
        candidateCoverage.targetGain - bestCoverage.targetGain ||
        candidateCoverage.imageSpanGain - bestCoverage.imageSpanGain ||
        compareCoverage(candidateCoverage.spatial, bestCoverage.spatial);
      if (improvement > 0) {
        best = [...group];
        bestCoverage = candidateCoverage;
      }
      return;
    }
    for (
      let i = from;
      i <= available.length - (MAX_MODEL_READS - group.length);
      i++
    ) {
      group.push(available[i]);
      visit(i + 1, group);
      group.pop();
    }
  };
  visit(0, []);
  return best;
}

async function archiveObservations(
  archive: EvidenceArchive,
  context: string,
  frameKey: string,
  diagnostics: BoundaryMotionDiagnostics,
  results: readonly ReadResult[],
) {
  const { auditFile, batchId } = archive;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(batchId)) return;
  try {
    const directory = join(dirname(auditFile), 'boundary-motion', batchId);
    await mkdir(directory, { recursive: true });
    const observations = await Promise.all(
      results.map(
        async ({ observation, estimatedSide, witness, issue }, index) => {
          const {
            frames: [overhead, side],
            phase,
            attempt,
            pose,
            offsetMm,
            tip,
          } = observation;
          const files = witness
            ? {
                overhead: `${index + 1}-overhead.jpg`,
                side: `${index + 1}-side.jpg`,
              }
            : undefined;
          if (files)
            await Promise.all([
              writeFile(join(directory, files.overhead), overhead.jpeg),
              writeFile(join(directory, files.side), side.jpeg),
            ]);
          const describe = ({ id, capturedAt, capture }: CameraFrame) => ({
            id,
            capturedAt,
            capture,
          });
          return {
            phase,
            attempt,
            pose,
            offsetMm,
            tip,
            estimatedSide,
            files,
            witness,
            issue,
            overhead: describe(overhead),
            side: describe(side),
          };
        },
      ),
    );
    await atomicJson(join(directory, 'observations.json'), {
      batchId,
      context,
      frameKey,
      diagnostics,
      observations,
    });
  } catch (error) {
    writeTrace(
      `[boundary-motion] batch=${batchId} could not save evidence: ${String(error)}`,
    );
  }
}

export class BoundaryMotionObservations {
  private readonly samples: MotionObservation[] = [];
  private readonly captureRejected: BoundaryMotionDiagnostics['captureRejected'] =
    {};

  private rejectCapture(issue: CaptureIssue) {
    this.captureRejected[issue] = (this.captureRejected[issue] ?? 0) + 1;
    return false;
  }

  private placement(
    compatible: readonly MotionObservation[],
    phase: BoundaryMotionPhase,
    tip: Tip,
  ): { replaced?: MotionObservation; issue?: CaptureIssue } {
    if (
      compatible.some(
        (sample) => separation(sample.tip, tip) < INDEPENDENT_SEPARATION_MM,
      )
    )
      return { issue: 'duplicate-pose' };
    const samePhase = compatible.filter((sample) => sample.phase === phase);
    if (samePhase.length < CAPTURE_LIMIT[phase]) return {};
    let best = coverage(compatible.map((sample) => sample.tip));
    let replaced: MotionObservation | undefined;
    for (const sample of samePhase) {
      const points = compatible
        .filter((existing) => existing !== sample)
        .map((existing) => existing.tip);
      const next = coverage([...points, tip]);
      if (compareCoverage(next, best) > 0) {
        best = next;
        replaced = sample;
      }
    }
    return replaced ? { replaced } : { issue: 'coverage-redundant' };
  }

  async capture(options: {
    phase: BoundaryMotionPhase;
    attempt?: BoundaryAttempt;
    pose: CartesianPose;
    offsetMm: Tip;
    overhead: CameraSession;
    side: CameraSession;
    context: string;
    current(): boolean;
    readStationaryPose(): Promise<CartesianPose | undefined>;
    signal: AbortSignal;
  }): Promise<boolean> {
    const {
      phase,
      attempt,
      pose,
      offsetMm,
      overhead,
      side,
      context,
      current,
      signal,
    } = options;
    const tip = contactPoint(pose, offsetMm);
    if (signal.aborted || !current()) return false;
    const previewKey = motionFrameKey(
      overhead.stream.currentFrame,
      side.stream.currentFrame,
    );
    const prospective = this.placement(
      this.samples.filter(
        (sample) =>
          sample.context === context &&
          (!previewKey || sample.frameKey === previewKey),
      ),
      phase,
      tip,
    );
    if (prospective.issue) return this.rejectCapture(prospective.issue);

    // The caller keeps the arm stopped while this pair is captured.
    const after = Date.now();
    const frames = await Promise.all([
      overhead.stream.getFrame({ fresh: true, timeoutMs: FRAME_WAIT_MS }),
      side.stream.getFrame({ fresh: true, timeoutMs: FRAME_WAIT_MS }),
    ]).catch(() => undefined);
    if (!frames) return this.rejectCapture('frame-unavailable');
    const [overheadFrame, sideFrame] = frames;
    if (signal.aborted || !current()) return false;
    if (
      overheadFrame.capture?.deviceId !== overhead.camera.id ||
      sideFrame.capture?.deviceId !== side.camera.id ||
      Math.min(overheadFrame.capturedAt, sideFrame.capturedAt) < after ||
      Math.abs(overheadFrame.capturedAt - sideFrame.capturedAt) >
        MAX_FRAME_SKEW_MS
    )
      return this.rejectCapture('frames-incompatible');
    const frameKey = motionFrameKey(overheadFrame, sideFrame);
    if (!frameKey) return this.rejectCapture('frames-incompatible');
    const actual = await options.readStationaryPose();
    if (signal.aborted || !current()) return false;
    if (
      !actual ||
      distance(actual.positionMm, pose.positionMm) > 0.2 ||
      quaternionDistance(actual.orientation, pose.orientation) > 0.01
    )
      return this.rejectCapture('pose-unconfirmed');
    const compatible = this.samples.filter(
      (sample) => sample.context === context && sample.frameKey === frameKey,
    );
    const observedTip = contactPoint(actual, offsetMm);
    const placement = this.placement(compatible, phase, observedTip);
    if (placement.issue) return this.rejectCapture(placement.issue);
    // Recheck after capture and readback, since another callback may have filled a slot.
    for (let index = this.samples.length - 1; index >= 0; index--) {
      const sample = this.samples[index];
      if (sample === placement.replaced || !compatible.includes(sample))
        this.samples.splice(index, 1);
    }
    this.samples.push({
      phase,
      attempt,
      context,
      frames,
      frameKey,
      pose: actual,
      offsetMm,
      tip: observedTip,
    });
    return true;
  }

  discardAttempt(attemptId: string) {
    for (let index = this.samples.length - 1; index >= 0; index--)
      if (this.samples[index].attempt?.attemptId === attemptId)
        this.samples.splice(index, 1);
  }

  async read(options: {
    context: string;
    frameKey: string;
    isAccepted(attempt: BoundaryAttempt): boolean;
    anchors: readonly StereoCameraSample[];
    sideSelection?: BoundarySideSelection;
    model?: ViewpointModelConfig;
    archive?: EvidenceArchive;
    signal: AbortSignal;
  }): Promise<{
    witnesses: StereoCameraSample[];
    diagnostics: BoundaryMotionDiagnostics;
  }> {
    const {
      context,
      frameKey,
      isAccepted,
      anchors,
      sideSelection,
      model,
      archive,
      signal,
    } = options;
    const available = this.samples.filter(
      (sample) =>
        sample.context === context &&
        sample.frameKey === frameKey &&
        (!sample.attempt || isAccepted(sample.attempt)),
    );
    const diagnostics: BoundaryMotionDiagnostics = {
      captured: {},
      captureRejected: { ...this.captureRejected },
      compatible: available.length,
      selectionRejected: {},
      selected: {},
      requested: 0,
      accepted: {},
      rejected: {},
    };
    for (const { phase } of this.samples)
      diagnostics.captured[phase] = (diagnostics.captured[phase] ?? 0) + 1;
    const known = anchors.map(({ tip }) => tip);
    const independent: Candidate[] = [];
    for (const observation of available) {
      const { tip } = observation;
      const issue: SelectionIssue | undefined = known.some(
        (point) => separation(point, tip) < INDEPENDENT_SEPARATION_MM,
      )
        ? 'reference-overlap'
        : independent.some(
              ({ observation }) =>
                separation(observation.tip, tip) < INDEPENDENT_SEPARATION_MM,
            )
          ? 'duplicate-pose'
          : undefined;
      if (issue) {
        diagnostics.selectionRejected[issue] =
          (diagnostics.selectionRejected[issue] ?? 0) + 1;
        continue;
      }
      const estimate = model ? sideSelection?.project(tip) : undefined;
      independent.push({
        observation,
        estimatedSide: visibleSidePoint(estimate) ? estimate : undefined,
      });
    }
    if (!model || !independent.length) {
      diagnostics.skipped = !available.length
        ? 'no-compatible-pairs'
        : !model
          ? 'no-model-read'
          : 'no-independent-pairs';
      if (archive)
        void archiveObservations(archive, context, frameKey, diagnostics, []);
      return { witnesses: [], diagnostics };
    }

    const targetX = sideSelection?.targetX;
    const knownSide = [
      ...anchors.map(({ side }) => side),
      ...(sideSelection?.referencePixels ?? []),
    ].filter(visibleSidePoint);
    const selected = selectModelReads(independent, known, knownSide, targetX);
    diagnostics.sideImageCoverage = {
      targetX,
      projectedCandidates: independent.filter(
        ({ estimatedSide }) => estimatedSide,
      ).length,
      reference: sideImageCoverage(knownSide, targetX),
      estimatedSelected: sideImageCoverage(
        [
          ...knownSide,
          ...selected
            .map(({ estimatedSide }) => estimatedSide)
            .filter(visibleSidePoint),
        ],
        targetX,
      ),
    };
    for (const {
      observation: { phase },
    } of selected)
      diagnostics.selected[phase] = (diagnostics.selected[phase] ?? 0) + 1;
    diagnostics.selectedCoverage = coverage([
      ...known,
      ...selected.map(({ observation }) => observation.tip),
    ]);
    const timeout = AbortSignal.timeout(MODEL_WAIT_MS);
    const watch = AbortSignal.any([signal, timeout]);
    const cancelled = new Promise<undefined>((resolve) => {
      if (watch.aborted) resolve(undefined);
      else
        watch.addEventListener('abort', () => resolve(undefined), {
          once: true,
        });
    });
    const readTips = markerProbeTipReader(model, () => diagnostics.requested++);
    const results = await Promise.all(
      selected.map(async (candidate): Promise<ReadResult> => {
        const { observation } = candidate;
        try {
          // Bound frame preparation as well as provider time.
          const result = await Promise.race([
            readTips(observation.frames, watch),
            cancelled,
          ]);
          if (!result || watch.aborted)
            return { ...candidate, issue: 'model-timeout' };
          if (!result.overheadTip || !result.sideTip)
            return { ...candidate, issue: 'tip-unconfirmed' };
          return {
            ...candidate,
            witness: {
              tip: observation.tip,
              overhead: result.overheadTip,
              side: result.sideTip,
            },
          };
        } catch {
          return {
            ...candidate,
            issue: timeout.aborted ? 'model-timeout' : 'vision-error',
          };
        }
      }),
    );
    if (timeout.aborted) diagnostics.timedOut = true;
    signal.throwIfAborted();
    const witnesses: StereoCameraSample[] = [];
    for (const { observation, witness, issue } of results) {
      if (issue)
        diagnostics.rejected[issue] = (diagnostics.rejected[issue] ?? 0) + 1;
      if (!witness) continue;
      const { phase } = observation;
      diagnostics.accepted[phase] = (diagnostics.accepted[phase] ?? 0) + 1;
      witnesses.push(witness);
    }
    const accepted = [...known, ...witnesses.map(({ tip }) => tip)];
    if (accepted.length) diagnostics.acceptedCoverage = coverage(accepted);
    diagnostics.sideImageCoverage.observedAccepted = sideImageCoverage(
      [...knownSide, ...witnesses.map(({ side }) => side)].filter(
        visibleSidePoint,
      ),
      targetX,
    );
    if (archive)
      void archiveObservations(
        archive,
        context,
        frameKey,
        diagnostics,
        results,
      );
    return { witnesses, diagnostics };
  }
}
