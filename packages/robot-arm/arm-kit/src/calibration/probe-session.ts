import { setTimeout as delay } from 'node:timers/promises';
import {
  type CalibrationProbeProgress,
  type CalibrationProbeProjectionDiagnostic,
  type CalibrationProbeSupplementProgress,
  PROBE_START_EDGE_MARGIN,
} from '../assisted-contracts.js';
import type {
  CameraCorrection,
  CartesianPose,
  ScreenMotionSettings,
  ScreenPoint,
  ToolProfile,
  WebPoint,
} from '../contracts.js';
import { RobotArmError, isRobotArmError } from '../contracts.js';
import { assertPose, contactPoint } from '../domain.js';
import {
  MIN_PROBE_FOOTPRINT_MM2,
  MIN_PROBE_SAMPLES,
  type ProbeCameraRole,
  type ProbeObservation,
  fitProbeCamera,
  insideEnvelope,
  probeFootprintMm2,
  probeOverheadRefinementCandidates,
  probePattern,
} from './camera-envelope.js';
import {
  type ProbeDerivation,
  deriveProbeEnvelopeFromProbe,
  probeProjectionGuidance,
  projectProbeScreens,
} from './probe-derivation.js';

export type ProbeClearance = 'clear' | 'too-low' | 'unknown';

/** One model reading while probing: where the tip is, and whether it is low. */
export interface ProbeReading {
  overheadTip?: WebPoint;
  sideTip?: WebPoint;
  clearance?: ProbeClearance;
  checkObservation?: () => void;
  /** Receives only the accepted, clearance-checked stop, including intermediate waypoints. */
  onSample?: (sample: ProbeObservation) => void;
  refineOverheadTip?: (hint: WebPoint) => Promise<WebPoint | undefined>;
}

/** The motion primitives a probe needs; the workflow host satisfies this. */
export interface ProbeHost {
  read(): Promise<CartesianPose>;
  preflight(
    poses: readonly CartesianPose[],
    motion: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>,
  ): Promise<void>;
  /** Returns a measured stationary pose when the host provides one. */
  move(
    pose: CartesianPose,
    options: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>,
  ): Promise<CartesianPose | undefined>;
  check(): void;
}

export interface ProbeSessionOptions {
  /** The pattern must stay inside this box around the start, millimetres. */
  boxMm?: number;
  /** Diameter of the pentagon pattern, millimetres. */
  patternMm?: number;
  /** Wait after a move before the model looks, milliseconds. */
  settleMs?: number;
  /** Patterns to try before giving up; later patterns are rotated. */
  attempts?: number;
}

/** The pattern never shrinks below this; the fit needs a real baseline. */
const MIN_PATTERN_MM = 30;
const POSITION_TOLERANCE_MM = 0.5;
const FIRST_PROBE_STEP_MM = 10;
const MAX_INWARD_SEARCH_STEPS = 3;
const INWARD_SEARCH_STEP_MM = 4;
const INWARD_SEARCH_MIN_GAIN = 2;
const MAX_PROBE_STEP_MM = 24;
const MIN_PROBE_STEP_MM = 2;
// Use frame margin to space the next checks while camera projection is unknown.
const FRAME_MARGIN_PER_STEP_MM = 12;
// Allow for error in extrapolating image motion from the last two stops.
const FRAME_PREDICTION_PAD = 8;
// Reserve the outer 4% of each camera edge throughout the probe.
const MIN_PROBE_FRAME_MARGIN = 40;
const SUPPLEMENT_SPACING_MM = 4;
const MAX_SUPPLEMENTAL_SAMPLES = 6;
const MAX_VIEW_RECOVERY_SAMPLES = 4;
const MAX_OVERHEAD_REREADS = 5;
const MAX_DIRECTION_REREADS = 2;

export const PROBE_BOX_MM = 24;
const DEFAULT_OPTIONS: Required<ProbeSessionOptions> = {
  boxMm: PROBE_BOX_MM,
  patternMm: 40,
  settleMs: 150,
  attempts: 2,
};

export interface ProbeSessionResult {
  derivation: ProbeDerivation;
  observations: readonly ProbeObservation[];
  /** The current observations verified a previously fitted camera model. */
  reused?: true;
  orientation: CartesianPose['orientation'];
  /** Probe plane height, i.e. the tip height the pattern ran at. */
  planeZmm: number;
  /** Measured poses after each move, for the audit trail. */
  poses: CartesianPose[];
  attempts: number;
  /** Candidate preflights rejected by workspace, reach or boundary checks. */
  rejectedPreflights: number;
  supplementalSamples: number;
  viewRecoverySamples: number;
  projectionSupplementalSamples: number;
  viewLimited: number;
  inwardSearch?: {
    moves: number;
    initialMarginPct: number;
    bestMarginPct: number;
  };
  overheadRereads: {
    tip: ProbeObservation['tip'];
    errorPx?: number;
    directionChangeDeg?: number;
    screenSpreadMm?: number;
  }[];
}

function offset(pose: CartesianPose, dx: number, dy: number): CartesianPose {
  return {
    ...pose,
    positionMm: {
      x: pose.positionMm.x + dx,
      y: pose.positionMm.y + dy,
      z: pose.positionMm.z,
    },
  };
}

function mergeObservations(
  current: readonly ProbeObservation[],
  previous: readonly ProbeObservation[],
) {
  const merged: ProbeObservation[] = [];
  for (const observation of [...current, ...previous]) {
    const { x, y } = observation.tip;
    if (
      !merged.some(
        ({ tip }) => Math.hypot(tip.x - x, tip.y - y) <= POSITION_TOLERANCE_MM,
      )
    )
      merged.push(observation);
  }
  return merged;
}

/**
 * Measure at the operator's starting height after verifying travel clearance.
 * Every target stays inside a fixed box around the reported starting pose.
 */
export async function runCameraProbe(input: {
  host: ProbeHost;
  tool: Pick<ToolProfile, 'offsetMm'>;
  motion: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>;
  correction: CameraCorrection;
  additionalCorrections?: readonly CameraCorrection[];
  cameraIds: { overhead: string; side?: string };
  /** A saved screen centre, used only to aim the first probe leg inward. */
  preferredCenter?: ScreenPoint;
  reuse?: (
    observations: readonly ProbeObservation[],
  ) => ProbeDerivation | undefined;
  observe: (pose: CartesianPose) => Promise<ProbeReading>;
  onProbeProjection?: (
    diagnostic?: CalibrationProbeProjectionDiagnostic,
  ) => void;
  onProbeProgress?: (progress: CalibrationProbeProgress) => void;
  onProbeSupplement?: (progress: CalibrationProbeSupplementProgress) => void;
  signal: AbortSignal;
  options?: ProbeSessionOptions;
}): Promise<ProbeSessionResult> {
  const options = { ...DEFAULT_OPTIONS, ...input.options };
  const check = () => {
    input.signal.throwIfAborted();
    input.host.check();
  };
  const tip = (pose: CartesianPose) => contactPoint(pose, input.tool.offsetMm);
  const sideRequired = Boolean(input.cameraIds.side);
  const viewSamples: ProbeObservation[] = [];
  const overheadRereads = new WeakMap<
    ProbeObservation,
    () => Promise<WebPoint | undefined>
  >();
  let checkLatestObservation: ProbeReading['checkObservation'];
  const read = async (pose: CartesianPose): Promise<ProbeReading> => {
    check();
    const reading = await input.observe(pose);
    check();
    return reading;
  };
  const sample = async (pose: CartesianPose) => {
    const first = await read(pose);
    const reading =
      first.clearance !== 'too-low' &&
      (first.clearance !== 'clear' ||
        !imageTip(first.overheadTip) ||
        (sideRequired && !imageTip(first.sideTip)))
        ? await read(pose)
        : first;
    assertClearance(reading.clearance);
    const overhead = requireTip(reading.overheadTip, 'overhead');
    const side = sideRequired ? requireTip(reading.sideTip, 'side') : undefined;
    const sample = { tip: tip(pose), overhead, side };
    for (const role of ['overhead', 'side'] as const) {
      const point = sample[role];
      if (point && frameMargin(point) <= MIN_PROBE_FRAME_MARGIN)
        throw probeViewLimit(role);
    }
    const duplicate = viewSamples.findIndex(
      (s) => pointDistanceMm(s.tip, sample.tip) <= POSITION_TOLERANCE_MM,
    );
    if (duplicate === -1) viewSamples.push(sample);
    else viewSamples[duplicate] = sample;
    reading.onSample?.(sample);
    const refine = reading.refineOverheadTip;
    if (refine) overheadRereads.set(sample, () => refine(overhead));
    checkLatestObservation = reading.checkObservation;
    return sample;
  };

  const poses: CartesianPose[] = [];
  let progress: CalibrationProbeProgress | undefined;
  const reportProgress = (
    stage: CalibrationProbeProgress['stage'] = progress?.stage ?? 'short-probe',
  ) => {
    const moves = poses.length;
    if (
      !input.onProbeProgress ||
      (progress?.stage === stage && progress.moves === moves)
    )
      return;
    progress = { stage, moves };
    input.onProbeProgress(progress);
  };
  check();
  reportProgress();
  const start = await input.host.read();
  const startTip = tip(start);
  const planeZmm = startTip.z;
  const initialSample = await sample(start);
  const initialMargin = probeFrameMargin(initialSample);
  const nearFrameEdge = initialMargin < PROBE_START_EDGE_MARGIN;
  const preferred = input.preferredCenter;
  const heading =
    nearFrameEdge &&
    preferred &&
    Math.hypot(preferred.x - startTip.x, preferred.y - startTip.y) >
      FIRST_PROBE_STEP_MM
      ? Math.atan2(preferred.y - startTip.y, preferred.x - startTip.x)
      : 0;
  let currentSample = initialSample;
  let previousStop: ProbeObservation | undefined;
  let current = start;
  // Cropped rereads and motion preflight can outlive the original observation.
  // Recapture at this stop, then recompute the waypoint from the fresh reading.
  const refreshExpiredObservation = async () => {
    try {
      checkLatestObservation?.();
      return false;
    } catch (error) {
      if (
        !isRobotArmError(error) ||
        error.details?.referenceObservationExpired !== true
      )
        throw error;
      currentSample = await sample(current);
      return true;
    }
  };
  let unreachable = 0;
  let rejectedPreflights = 0;
  let supplementalSamples = 0;
  let viewRecoverySamples = 0;
  let directionRereads = 0;
  const overheadRereadLog: ProbeSessionResult['overheadRereads'] = [];
  const revisedObservations = new WeakMap<ProbeObservation, ProbeObservation>();
  let viewLimited = 0;
  let inwardSearch: ProbeSessionResult['inwardSearch'];
  let lastLimitedView: ProbeCameraRole | undefined;
  const skipView = (role: ProbeCameraRole) => {
    lastLimitedView = role;
    viewLimited++;
    return undefined;
  };
  const probeStats = () => ({
    rejectedPreflights,
    supplementalSamples,
    viewRecoverySamples,
    projectionSupplementalSamples: supplementalSamples - viewRecoverySamples,
    viewLimited,
    inwardSearch,
    overheadRereads: overheadRereadLog,
  });
  let reason = 'no observations';
  // Allow for controller readback error at the edge of the fixed box.
  const targetLimit = Math.max(0, options.boxMm - POSITION_TOLERANCE_MM);
  const withinBox = (pose: CartesianPose, limit: number) => {
    const point = tip(pose);
    return (
      Math.abs(point.x - startTip.x) <= limit &&
      Math.abs(point.y - startTip.y) <= limit &&
      Math.abs(point.z - planeZmm) <= POSITION_TOLERANCE_MM
    );
  };
  const reachable = async (
    target: CartesianPose,
    recordFailure = true,
  ): Promise<boolean> => {
    check();
    if (!withinBox(target, targetLimit))
      throw new RobotArmError(
        'PROBE_INCOMPLETE',
        'The camera probe target is outside its starting area.',
        409,
        { probeReason: 'outside-probe-box' },
      );
    try {
      await input.host.preflight([target], input.motion);
    } catch (error) {
      if (
        !isRobotArmError(error) ||
        ![
          'UNREACHABLE_TARGET',
          'OUT_OF_RANGE',
          'CAMERA_BOUNDARY_EXCEEDED',
        ].includes(error.code)
      )
        throw error;
      rejectedPreflights += 1;
      if (recordFailure) unreachable += 1;
      return false;
    }
    return true;
  };
  const planTravelWaypoint = (
    target: CartesianPose,
    distance: number,
    maxStep: number,
    unknownMm: number,
  ) => {
    const step = probeTravelStepMm(
      probeFrameMargin(currentSample),
      maxStep,
      distance,
      unknownMm,
    );
    if (distance <= step) return { waypoint: target, travelMm: distance };
    if (step <= POSITION_TOLERANCE_MM) return;
    const from = current.positionMm;
    const to = target.positionMm;
    const fraction = step / distance;
    return {
      waypoint: {
        ...target,
        positionMm: {
          x: from.x + (to.x - from.x) * fraction,
          y: from.y + (to.y - from.y) * fraction,
          z: to.z,
        },
      },
      travelMm: distance * fraction,
    };
  };
  const waypointViewLimit = (
    waypoint: ScreenPoint,
    motion: ReturnType<typeof projectedProbeMotion>,
    travelMm: number,
  ) => {
    const next = motion?.(waypoint);
    const reserve = (next?.unknownMm ?? travelMm) * FRAME_MARGIN_PER_STEP_MM;
    return (
      limitedProbeView(currentSample, next ?? currentSample, reserve) ??
      (previousStop &&
        recentProbeViewLimit(previousStop, currentSample, waypoint))
    );
  };
  const closestCameraView = () =>
    currentSample.side &&
    frameMargin(currentSample.side) < frameMargin(currentSample.overhead)
      ? 'side'
      : 'overhead';
  const travel = async (
    target: CartesianPose,
    onWaypoint?: (observation: ProbeObservation) => boolean,
    mode: 'probe' | 'return-to-envelope' = 'probe',
  ): Promise<ProbeObservation | undefined> => {
    if (!(await reachable(target))) return;
    const to = target.positionMm;
    const maxStep = poses.length ? MAX_PROBE_STEP_MM : FIRST_PROBE_STEP_MM;
    let refreshedAtStop = false;
    // Recompute how far to go from each stopped reading. A visible tip can
    // start at any image position, and near an edge we recheck more often.
    for (;;) {
      const from = current.positionMm;
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      // An already measured pose does not add a separate probe sample.
      if (
        mode === 'probe' &&
        Math.hypot(distance, to.z - from.z) <= POSITION_TOLERANCE_MM
      )
        return;
      const motion = projectedProbeMotion(currentSample, viewSamples);
      const destination = motion?.(tip(target));
      if (destination) {
        const blocked = limitedProbeView(currentSample, destination);
        if (blocked) return skipView(blocked);
      }
      const plan = planTravelWaypoint(
        target,
        distance,
        maxStep,
        destination?.unknownMm ?? distance,
      );
      if (!plan) return skipView(closestCameraView());
      const { waypoint, travelMm } = plan;
      const atTarget = waypoint === target;
      if (!atTarget && !(await reachable(waypoint))) return;
      const blocked = waypointViewLimit(tip(waypoint), motion, travelMm);
      if (blocked) return skipView(blocked);
      check();
      if (refreshedAtStop) checkLatestObservation?.();
      else if (await refreshExpiredObservation()) {
        refreshedAtStop = true;
        continue;
      }
      const arrived = await input.host.move(waypoint, input.motion);
      await delay(options.settleMs, undefined, { signal: input.signal });
      current = arrived ? arrived : await input.host.read();
      assertPose(current);
      if (!withinBox(current, options.boxMm))
        throw new RobotArmError(
          'PROBE_INCOMPLETE',
          'The measured probe position left its starting area or height.',
          409,
          { probeReason: 'outside-probe-box' },
        );
      poses.push(current);
      if (
        pointDistanceMm(tip(current), currentSample.tip) > POSITION_TOLERANCE_MM
      )
        previousStop = currentSample;
      currentSample = await sample(current);
      reportProgress();
      refreshedAtStop = false;
      lastLimitedView = undefined;
      if (atTarget) return currentSample;
      const actual = current.positionMm;
      if (
        distance - Math.hypot(to.x - actual.x, to.y - actual.y) <=
        POSITION_TOLERANCE_MM
      )
        throw new RobotArmError(
          'PROBE_INCOMPLETE',
          'The robot did not advance toward the camera probe target. Retry the probe.',
          409,
          { probeReason: 'probe-motion-stalled' },
        );
      if (onWaypoint?.(currentSample)) return;
    }
  };
  const inwardSamples: ProbeObservation[] = [];
  let inwardCenter = start;
  if (nearFrameEdge) {
    inwardSearch = {
      moves: 0,
      initialMarginPct: initialMargin / 10,
      bestMarginPct: initialMargin / 10,
    };
    const directions = [
      heading,
      heading + Math.PI,
      heading + Math.PI / 2,
      heading - Math.PI / 2,
    ];
    while (
      inwardSearch.moves < MAX_INWARD_SEARCH_STEPS &&
      probeFrameMargin(currentSample) < PROBE_START_EDGE_MARGIN
    ) {
      const margin = probeFrameMargin(currentSample);
      const motion = projectedProbeMotion(currentSample, viewSamples);
      const recentMotion =
        previousStop && projectedProbeMotion(currentSample, [previousStop]);
      const candidates = directions.flatMap((angle) => {
        const dx = Math.cos(angle) * INWARD_SEARCH_STEP_MM;
        const dy = Math.sin(angle) * INWARD_SEARCH_STEP_MM;
        const short = offset(current, dx, dy);
        const recent = recentMotion?.(tip(short));
        // A measured move on this axis is more useful than a diagonal estimate.
        const directionMotion =
          recent && recent.crossSpanMm <= POSITION_TOLERANCE_MM
            ? recentMotion
            : motion;
        const prediction = directionMotion?.(tip(short));
        const gain = (prediction?.margin ?? margin) - margin;
        const measured =
          prediction !== undefined &&
          prediction.unknownMm <= POSITION_TOLERANCE_MM;
        if (
          prediction &&
          (measured || prediction.crossSpanMm <= POSITION_TOLERANCE_MM) &&
          gain < INWARD_SEARCH_MIN_GAIN
        )
          return [];

        // Use a longer step only along a measured direction that opens the view.
        const extended = offset(current, dx * 2, dy * 2);
        const extendedPrediction = measured && directionMotion?.(tip(extended));
        const targets =
          extendedPrediction &&
          extendedPrediction.margin > margin + gain &&
          withinBox(extended, targetLimit) &&
          !limitedProbeView(currentSample, extendedPrediction)
            ? [extended, short]
            : [short];
        if (prediction && limitedProbeView(currentSample, prediction))
          return [];
        return targets
          .filter((pose) => {
            const point = tip(pose);
            return (
              withinBox(pose, targetLimit) &&
              viewSamples.every(
                (sample) =>
                  pointDistanceMm(sample.tip, point) > POSITION_TOLERANCE_MM,
              )
            );
          })
          .map((pose) => ({ pose, gain, measured }));
      });
      candidates.sort(
        (a, b) => Number(b.measured) - Number(a.measured) || b.gain - a.gain,
      );

      let observed: ProbeObservation | undefined;
      for (const { pose } of candidates) {
        observed =
          (await travel(pose, (waypoint) => {
            observed = waypoint;
            return true;
          })) ?? observed;
        if (observed) break;
      }
      if (!observed) break;
      inwardSamples.push(observed);
      inwardSearch.moves++;
      const observedMargin = probeFrameMargin(observed);
      if (observedMargin / 10 > inwardSearch.bestMarginPct) {
        inwardSearch.bestMarginPct = observedMargin / 10;
        if (observedMargin >= initialMargin + INWARD_SEARCH_MIN_GAIN)
          inwardCenter = current;
      }
    }
  }
  let span = Math.min(options.patternMm, 2 * targetLimit);
  const preflightPattern = async (
    center: CartesianPose,
    diameter: number,
    rotation: number,
  ) => {
    const targets: CartesianPose[] = [];
    for (const { dx, dy } of probePattern(diameter, rotation)) {
      const target = offset(center, dx, dy);
      if (await reachable(target, false)) targets.push(target);
    }
    return targets;
  };
  const selectPattern = async (rotation: number) => {
    const diameter = Math.min(span, MIN_PATTERN_MM);
    const inset = targetLimit - diameter / 2 - POSITION_TOLERANCE_MM;
    if (inwardCenter !== start && inset > 0) {
      // Bias the pattern toward the best measured position inside the same box.
      const dx = inwardCenter.positionMm.x - start.positionMm.x;
      const dy = inwardCenter.positionMm.y - start.positionMm.y;
      const limit = (shift: number) => Math.min(inset, Math.max(-inset, shift));
      const biased = await preflightPattern(
        offset(start, limit(dx), limit(dy)),
        diameter,
        rotation + Math.atan2(dy, dx) - heading,
      );
      if (biased.length >= 3) return biased;
    }
    const centered = await preflightPattern(start, span, rotation);
    if (!centered.length || centered.length === 5) return centered;

    // Bias the smaller pentagon toward the part of the box the controller
    // already accepts. Keep its full radius inside the original starting box.
    const dx = centered.reduce(
      (sum, { positionMm }) => sum + positionMm.x - start.positionMm.x,
      0,
    );
    const dy = centered.reduce(
      (sum, { positionMm }) => sum + positionMm.y - start.positionMm.y,
      0,
    );
    const length = Math.hypot(dx, dy);
    if (inset <= 0 || length < POSITION_TOLERANCE_MM) return centered;
    const shifted = await preflightPattern(
      offset(start, (dx * inset) / length, (dy * inset) / length),
      diameter,
      rotation + Math.PI / 4,
    );
    return shifted.length > centered.length ? shifted : centered;
  };
  let previousObservations: readonly ProbeObservation[] = [];
  let guidance: ReturnType<typeof probeProjectionGuidance>;
  let guidanceSampleCount = 0;
  let guidanceObservations: readonly ProbeObservation[] = [];
  let supplementalTargets: CartesianPose[] | undefined;
  const runPattern = async (
    targets: readonly CartesianPose[],
    attempts: number,
  ): Promise<ProbeSessionResult | undefined> => {
    const viewLimitsBeforePattern = viewLimited;
    const observations: ProbeObservation[] = [initialSample];
    const intermediate: ProbeObservation[] =
      attempts === 1 ? [...inwardSamples] : [];
    const fitInput = {
      correction: input.correction,
      additionalCorrections: input.additionalCorrections,
      cameraIds: input.cameraIds,
      probeZmm: planeZmm,
    };
    const fitSamples = (samples: readonly ProbeObservation[]) => {
      if (samples.length < MIN_PROBE_SAMPLES) return;
      const revised = samples.map(
        (sample) => revisedObservations.get(sample) ?? sample,
      );
      const candidateSets = revised.some((sample, i) => sample !== samples[i])
        ? [samples, revised]
        : [samples];
      for (const observations of candidateSets) {
        const derivation = deriveProbeEnvelopeFromProbe({
          ...fitInput,
          observations,
        });
        if (derivation) return { derivation, observations };
      }
      if (samples.length >= guidanceSampleCount) {
        for (const observations of [...candidateSets].reverse()) {
          const next = probeProjectionGuidance({
            ...fitInput,
            observations,
            requireSide: sideRequired,
          });
          if (next) {
            const previous = guidance?.diagnostic;
            const diagnostic = next.diagnostic;
            guidance = next;
            guidanceSampleCount = samples.length;
            guidanceObservations = [...observations];
            if (
              !previous ||
              previous.screenIndex !== diagnostic.screenIndex ||
              previous.cornerIndex !== diagnostic.cornerIndex ||
              previous.spreadMm !== diagnostic.spreadMm
            )
              input.onProbeProjection?.(diagnostic);
            break;
          }
        }
      }
    };
    const mergeWithPrevious = () =>
      mergeObservations(
        [...observations.slice(1), ...intermediate, initialSample],
        previousObservations,
      );
    const fit = () => {
      const direct = fitSamples(observations);
      if (direct) return direct;
      if (intermediate.length || previousObservations.length)
        return fitSamples(mergeWithPrevious());
    };
    const refineOverhead = async () => {
      if (overheadRereadLog.length >= MAX_OVERHEAD_REREADS) return;
      const samples = mergeWithPrevious();
      if (!samples.some((sample) => overheadRereads.has(sample))) return;
      if (
        sideRequired &&
        !fitProbeCamera({ role: 'side', observations: samples })
      )
        return;

      let fitted: ReturnType<typeof fit>;
      let read = false;
      while (overheadRereadLog.length < MAX_OVERHEAD_REREADS) {
        const refinement = probeOverheadRefinementCandidates(
          samples.map((sample) => revisedObservations.get(sample) ?? sample),
        );
        const ranked = [
          ...refinement.filter(
            ({ directionChangeDeg }) => directionChangeDeg !== undefined,
          ),
          ...(guidance?.rereadCandidates ?? []),
          ...refinement.filter(
            ({ directionChangeDeg }) => directionChangeDeg === undefined,
          ),
        ];
        const selected = new Set<ProbeObservation>();
        let directionRemaining = MAX_DIRECTION_REREADS - directionRereads;
        const remaining = Math.min(
          2,
          MAX_OVERHEAD_REREADS - overheadRereadLog.length,
        );
        const candidates = ranked.filter((candidate) => {
          const { observation } = candidate;
          if (
            selected.size >= remaining ||
            selected.has(observation) ||
            !overheadRereads.has(observation)
          )
            return false;
          if (
            'directionChangeDeg' in candidate &&
            candidate.directionChangeDeg !== undefined
          ) {
            if (directionRemaining <= 0) return false;
            directionRemaining--;
          }
          selected.add(observation);
          return true;
        });
        if (!candidates.length) break;
        check();
        read = true;
        await Promise.all(
          candidates.map(async (candidate) => {
            const { observation, ...metrics } = candidate;
            const refine = overheadRereads.get(observation);
            if (!refine) return;
            overheadRereads.delete(observation);
            if (
              'directionChangeDeg' in metrics &&
              metrics.directionChangeDeg !== undefined
            )
              directionRereads++;
            overheadRereadLog.push({ tip: observation.tip, ...metrics });
            const overhead = imageTip(await refine());
            if (overhead)
              revisedObservations.set(observation, {
                ...observation,
                overhead,
              });
          }),
        );
        check();
        fitted = fit();
        if (fitted) break;
      }

      if (read) await refreshExpiredObservation();
      return fitted;
    };
    const result = (
      fitted: Pick<
        ProbeSessionResult,
        'derivation' | 'observations' | 'reused'
      >,
    ) => ({
      ...fitted,
      planeZmm,
      orientation: start.orientation,
      poses,
      attempts,
      ...probeStats(),
    });
    const fitAtCurrent = () => {
      if (input.reuse) {
        const samples = mergeObservations(observations, intermediate);
        const derivation =
          samples.length > 1 ? input.reuse(samples) : undefined;
        if (
          derivation &&
          derivation.boundaries.length === (sideRequired ? 2 : 1) &&
          (!sideRequired || derivation.side) &&
          insideEnvelope(currentSample.tip, derivation.boundaries)
        )
          return { derivation, observations: samples, reused: true as const };
      }
      const fitted = fit();
      if (
        fitted &&
        (!sideRequired || fitted.derivation.side) &&
        insideEnvelope(currentSample.tip, fitted.derivation.boundaries)
      )
        return fitted;
    };
    const projectionGainAtStop = (
      points: readonly ScreenPoint[],
      target: ScreenPoint,
      currentUncertainty: number,
      waypoint: ScreenPoint,
    ) =>
      points.every(
        (point) => pointDistanceMm(point, waypoint) > POSITION_TOLERANCE_MM,
      )
        ? projectionImprovementPerStop(
            currentUncertainty,
            projectionLeverage([...points, waypoint], target),
            1,
          )
        : 0;
    const prioritizeTargets = (
      candidates: CartesianPose[],
      seekInterior = false,
    ) => {
      const currentMargin = probeFrameMargin(currentSample);
      if (!candidates.length) return candidates;
      const samples = mergeWithPrevious();
      const motion = projectedProbeMotion(currentSample, viewSamples);
      if (!motion) return candidates;
      const projection = guidance;
      const points = samples.map(({ tip }) => tip);
      const footprintMm2 = probeFootprintMm2(points);
      const needsCoverage = footprintMm2 < MIN_PROBE_FOOTPRINT_MM2;
      const maxStep = poses.length ? MAX_PROBE_STEP_MM : FIRST_PROBE_STEP_MM;
      const currentUncertainty = projection
        ? projectionLeverage(points, projection.target)
        : Number.POSITIVE_INFINITY;
      const routeTarget =
        projection?.firstScreenCenter ?? input.preferredCenter;
      const routeUncertainty = routeTarget
        ? projectionLeverage(points, routeTarget)
        : Number.POSITIVE_INFINITY;
      let blockedView: ProbeCameraRole | undefined;
      const projected = candidates.flatMap((pose) => {
        const point = tip(pose);
        const prediction = motion(point);
        const blocked = limitedProbeView(currentSample, prediction);
        if (blocked) {
          blockedView ??= blocked;
          return [];
        }
        const { margin, crossSpanMm } = prediction;
        const newSpan = Math.min(
          crossSpanMm,
          ...samples.map((s) => pointDistanceMm(s.tip, point)),
        );
        const distance = pointDistanceMm(current.positionMm, pose.positionMm);
        const estimatedStep = probeTravelStepMm(
          Math.min(currentMargin, margin),
          maxStep,
          distance,
          prediction.unknownMm,
        );
        const stops =
          estimatedStep > 0
            ? Math.max(1, Math.ceil(distance / estimatedStep))
            : Number.POSITIVE_INFINITY;
        let nextCoverageGain = 0;
        let transverseProgress = 0;
        let nextProjectionGain = 0;
        let nextRouteGain = 0;
        if (
          (needsCoverage || projection || routeTarget) &&
          distance > POSITION_TOLERANCE_MM
        ) {
          const plan = planTravelWaypoint(
            pose,
            distance,
            maxStep,
            prediction.unknownMm,
          );
          if (plan) {
            const waypoint = tip(plan.waypoint);
            if (!waypointViewLimit(waypoint, motion, plan.travelMm)) {
              if (needsCoverage) {
                nextCoverageGain =
                  probeFootprintMm2([...points, waypoint]) - footprintMm2;
                if (prediction.unknownMm > POSITION_TOLERANCE_MM)
                  transverseProgress =
                    (prediction.crossSpanMm * plan.travelMm) / distance;
              }
              if (
                projection &&
                projection.frameMarginAt(waypoint, currentSample) >=
                  MIN_PROBE_FRAME_MARGIN
              )
                nextProjectionGain = projectionGainAtStop(
                  points,
                  projection.target,
                  currentUncertainty,
                  waypoint,
                );
              if (routeTarget)
                nextRouteGain = projectionGainAtStop(
                  points,
                  routeTarget,
                  routeUncertainty,
                  waypoint,
                );
            }
          }
        }
        const coverageGainPerStop =
          Math.max(0, probeFootprintMm2([...points, point]) - footprintMm2) /
          stops;
        const projectionGainPerStop =
          projection &&
          projection.frameMarginAt(point, currentSample) >=
            MIN_PROBE_FRAME_MARGIN
            ? projectionImprovementPerStop(
                currentUncertainty,
                projectionLeverage([...points, point], projection.target),
                stops,
              )
            : 0;
        return [
          {
            pose,
            margin,
            nextProjectionGain,
            nextRouteGain,
            projectionGainPerStop,
            nextCoverageGain,
            transverseProgress,
            coverageGainPerStop,
            spanPerStop: newSpan / stops,
            stops,
          },
        ];
      });
      if (!projected.length) {
        if (!blockedView || currentMargin >= PROBE_START_EDGE_MARGIN)
          return candidates;
        skipView(blockedView);
        return [];
      }
      // Grow the measured footprint at the next stop before ranking the full leg.
      // Once projection guidance is available, constrain its worst screen corner.
      const bestMargin = Math.max(...projected.map((p) => p.margin));
      const requiredMargin = Math.max(
        FRAME_PREDICTION_PAD,
        Math.min(PROBE_START_EDGE_MARGIN, bestMargin) - FRAME_PREDICTION_PAD,
      );
      const best = projected
        .filter((p) => p.margin >= requiredMargin)
        .sort(
          (a, b) =>
            (seekInterior ? b.margin - a.margin : 0) ||
            b.nextProjectionGain - a.nextProjectionGain ||
            b.nextRouteGain - a.nextRouteGain ||
            b.projectionGainPerStop - a.projectionGainPerStop ||
            b.nextCoverageGain - a.nextCoverageGain ||
            b.transverseProgress - a.transverseProgress ||
            b.coverageGainPerStop - a.coverageGainPerStop ||
            b.spanPerStop - a.spanPerStop ||
            a.stops - b.stops ||
            b.margin - a.margin,
        )[0];
      // Reconsider other targets from the next measured pose.
      return [best.pose, ...candidates.filter((pose) => pose !== best.pose)];
    };
    const initialFit = inwardSamples.length ? fitAtCurrent() : undefined;
    if (initialFit) return result(initialFit);
    let pending = prioritizeTargets([...targets]);
    // A newly observed direction may change the best target. Each interrupted
    // target gets one deferral, so reordering cannot bounce between waypoints.
    const deferred = new Set<CartesianPose>();
    while (pending.length) {
      const target = pending.shift()!;
      let early: ReturnType<typeof fitAtCurrent>;
      const observation = await travel(target, (waypoint) => {
        intermediate.push(waypoint);
        early = fitAtCurrent();
        if (early) return true;
        if (deferred.has(target)) return false;
        const ordered = prioritizeTargets([target, ...pending]);
        if (ordered[0] === target) return false;
        pending = ordered;
        deferred.add(target);
        return true;
      });
      if (observation) {
        observations.push(observation);
        early = fitAtCurrent();
        if (!early) pending = prioritizeTargets(pending);
      }
      if (early) return result(early);
    }
    let fitted = fit();
    if (!fitted && !guidance) fitted = await refineOverhead();
    let addedNearbyTargets = false;
    while (!fitted && supplementalSamples < MAX_SUPPLEMENTAL_SAMPLES) {
      if (probeFrameMargin(currentSample) < MIN_PROBE_FRAME_MARGIN) break;
      const canRecoverView =
        viewLimited > viewLimitsBeforePattern &&
        viewSamples.length > 1 &&
        viewRecoverySamples < MAX_VIEW_RECOVERY_SAMPLES;
      if (!guidance && !canRecoverView) {
        fitted = await refineOverhead();
        if (fitted || !guidance) break;
      }

      // Reuse the same budget and box when view limits exhaust the pattern
      // before there are enough samples for projection guidance.
      reportProgress('full-probe');
      if (!supplementalTargets) {
        const extent = Math.max(0, targetLimit - POSITION_TOLERANCE_MM);
        const offsets = [-extent, -extent / 2, 0, extent / 2, extent];
        supplementalTargets = offsets.flatMap((dx) =>
          offsets.map((dy) => offset(start, dx, dy)),
        );
      }
      if (viewLimited > viewLimitsBeforePattern && !addedNearbyTargets) {
        addedNearbyTargets = true;
        const step = SUPPLEMENT_SPACING_MM + POSITION_TOLERANCE_MM;
        const offsets = [-step, 0, step];
        for (const dx of offsets) {
          for (const dy of offsets) {
            if (!dx && !dy) continue;
            const nearby = offset(current, dx, dy);
            if (withinBox(nearby, targetLimit))
              supplementalTargets.push(nearby);
          }
        }
      }
      const points = mergeWithPrevious().map(({ tip }) => tip);
      const projection = guidance;
      const candidates = supplementalTargets.filter((pose) => {
        const point = tip(pose);
        return points.every(
          (p) => pointDistanceMm(p, point) >= SUPPLEMENT_SPACING_MM,
        );
      });
      const currentUncertainty = projection
        ? projectionLeverage(points, projection.target)
        : Number.POSITIVE_INFINITY;
      const motion = projection
        ? projectedProbeMotion(currentSample, viewSamples)
        : undefined;
      const maxStep = poses.length ? MAX_PROBE_STEP_MM : FIRST_PROBE_STEP_MM;
      let blockedSupplementView: ProbeCameraRole | undefined;
      const target = projection
        ? candidates
            .flatMap((pose) => {
              const point = tip(pose);
              const margin = projection.frameMarginAt(point, currentSample);
              if (!(margin >= MIN_PROBE_FRAME_MARGIN)) return [];
              const destination = motion?.(point);
              const blockedDestination =
                destination && limitedProbeView(currentSample, destination);
              if (blockedDestination) {
                blockedSupplementView ??= blockedDestination;
                return [];
              }
              const travelMm = pointDistanceMm(
                current.positionMm,
                pose.positionMm,
              );
              const plan = planTravelWaypoint(
                pose,
                travelMm,
                maxStep,
                destination?.unknownMm ?? travelMm,
              );
              if (!plan) {
                blockedSupplementView ??= closestCameraView();
                return [];
              }
              const waypoint = tip(plan.waypoint);
              const blockedWaypoint = waypointViewLimit(
                waypoint,
                motion,
                plan.travelMm,
              );
              if (blockedWaypoint) {
                blockedSupplementView ??= blockedWaypoint;
                return [];
              }
              // Only the first stop is sampled before this target is reconsidered.
              const gainAtNextStop = projectionGainAtStop(
                points,
                projection.target,
                currentUncertainty,
                waypoint,
              );
              const uncertainty = projectionLeverage(
                [...points, point],
                projection.target,
              );
              const step = probeStepMm(
                Math.min(probeFrameMargin(currentSample), margin),
                MAX_PROBE_STEP_MM,
              );
              const stops = Math.max(1, Math.ceil(travelMm / step));
              const gainPerStop = projectionImprovementPerStop(
                currentUncertainty,
                uncertainty,
                stops,
              );
              return [
                { pose, gainAtNextStop, uncertainty, travelMm, gainPerStop },
              ];
            })
            .sort(
              (a, b) =>
                b.gainAtNextStop - a.gainAtNextStop ||
                b.gainPerStop - a.gainPerStop ||
                a.uncertainty - b.uncertainty ||
                a.travelMm - b.travelMm,
            )[0]?.pose
        : prioritizeTargets(
            candidates,
            probeFrameMargin(currentSample) < PROBE_START_EDGE_MARGIN,
          )[0];
      if (!target) {
        if (blockedSupplementView && !addedNearbyTargets) {
          skipView(blockedSupplementView);
          continue;
        }
        if (!projection) {
          fitted = await refineOverhead();
          if (!fitted && guidance) continue;
        }
        break;
      }
      const collectSupplement = () => {
        supplementalSamples++;
        if (!projection) viewRecoverySamples++;
        fitted = fitAtCurrent();
      };
      let sampledWaypoint: ProbeObservation | undefined;
      const observation = await travel(target, (waypoint) => {
        sampledWaypoint = waypoint;
        intermediate.push(waypoint);
        collectSupplement();
        // Re-rank after each visual stop so newly available projection
        // guidance can steer the next move with the reserved budget.
        return true;
      });
      if (!sampledWaypoint)
        supplementalTargets = supplementalTargets.filter(
          (pose) => pose !== target,
        );
      if (observation) {
        observations.push(observation);
        collectSupplement();
      }
      fitted ??= fit();
      const supplement = sampledWaypoint ?? observation;
      if (supplement && input.onProbeSupplement) {
        const before = projection?.diagnostic;
        const revised = revisedObservations.get(supplement);
        const includesSupplement = (samples: readonly ProbeObservation[]) =>
          samples.some((sample) => sample === supplement || sample === revised);
        let after = includesSupplement(guidanceObservations)
          ? guidance?.diagnostic
          : undefined;
        if (
          before &&
          fitted &&
          !('reused' in fitted) &&
          includesSupplement(fitted.observations)
        ) {
          const corner = projectProbeScreens(
            [input.correction, ...(input.additionalCorrections ?? [])],
            fitted.derivation.overhead,
          )?.worstCorner;
          if (corner) {
            after = {
              screenIndex: corner.screenIndex,
              cornerIndex: corner.cornerIndex,
              spreadMm: Number.isFinite(corner.spreadMm)
                ? corner.spreadMm
                : null,
              limitMm: before.limitMm,
            };
          }
        }
        input.onProbeSupplement({
          remaining: MAX_SUPPLEMENTAL_SAMPLES - supplementalSamples,
          before,
          after,
        });
      }
    }
    if (!fitted) fitted = await refineOverhead();
    if (!fitted || (sideRequired && !fitted.derivation.side)) {
      previousObservations = mergeWithPrevious();
      reason =
        previousObservations.length < MIN_PROBE_SAMPLES
          ? `too few tip samples (${previousObservations.length})`
          : 'the probe readings could not be fitted to the required camera planes';
      return;
    }
    const { boundaries } = fitted.derivation;
    const allowed = (pose: CartesianPose) =>
      insideEnvelope(tip(pose), boundaries);
    if (!allowed(current)) {
      // A linear return to an allowed sampled pose cannot cross into another
      // forbidden half-plane that the current pose already clears.
      const destinations = [start, ...poses]
        .filter((pose) => allowed(pose) && withinBox(pose, targetLimit))
        .sort(
          (a, b) =>
            pointDistanceMm(currentSample.tip, tip(a)) -
            pointDistanceMm(currentSample.tip, tip(b)),
        );
      const limitedBeforeReturn = viewLimited;
      for (const destination of destinations) {
        await travel(
          destination,
          () =>
            insideEnvelope(tip(current), boundaries, -POSITION_TOLERANCE_MM),
          'return-to-envelope',
        );
        if (allowed(current)) break;
      }
      if (
        !allowed(current) &&
        viewLimited > limitedBeforeReturn &&
        lastLimitedView
      )
        throw probeViewLimit(lastLimitedView, probeStats());
      if (!allowed(current))
        throw new RobotArmError(
          'PROBE_INCOMPLETE',
          'The probe ended outside the measured camera-side envelope. Move the stylus over the screens and retry.',
          409,
          { probeReason: 'start-outside-envelope' },
        );
    }
    return result(fitted);
  };
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    if (attempt > 0) reportProgress('full-probe');
    const before = unreachable;
    const targets = await selectPattern(heading + (attempt * Math.PI) / 4);
    unreachable += 5 - targets.length;
    const result = await runPattern(targets, attempt + 1);
    if (result) {
      check();
      input.onProbeProjection?.(undefined);
      reportProgress('verified');
      return result;
    }
    // A pattern that ran into the reach limit gets smaller, not repeated.
    if (unreachable > before && span > MIN_PATTERN_MM)
      span = Math.max(MIN_PATTERN_MM, Math.round(span * 0.6));
  }
  const tooFewSamples = previousObservations.length < MIN_PROBE_SAMPLES;
  const recoveryExhausted = viewRecoverySamples >= MAX_VIEW_RECOVERY_SAMPLES;
  if (lastLimitedView && !guidance && !recoveryExhausted)
    throw probeViewLimit(lastLimitedView, probeStats());
  let probeReason = reason;
  let message =
    'The camera-side envelope could not be measured. Keep both cameras and the stylus in view and retry the probe.';
  if (guidance) {
    probeReason = 'screen-projection-unstable';
    message =
      'The probe could not determine a consistent camera-side envelope across the screen group.';
  } else if (recoveryExhausted) {
    probeReason = 'view-recovery-exhausted';
    message =
      'The probe exhausted its alternate samples without a stable camera-side fit. Move the stylus toward the center of both camera views before retrying.';
  } else if (tooFewSamples && unreachable > 0) {
    probeReason = 'unreachable-target';
    message =
      'The probe could not reach enough safe positions to measure both camera sides.';
  } else if (tooFewSamples && viewLimited > 0) {
    message =
      'The cameras could not see enough of the probe pattern. Move the stylus slightly toward the center of the camera views and retry.';
  }
  throw new RobotArmError('PROBE_INCOMPLETE', message, 409, {
    probeReason,
    samples: poses.length,
    unreachable,
    ...probeStats(),
    ...(lastLimitedView && { view: lastLimitedView }),
    screenProjectionSpreadMm: guidance?.diagnostic.spreadMm,
    probeProjection: guidance?.diagnostic,
  });
}

function imageTip(point: WebPoint | undefined): WebPoint | undefined {
  if (
    point &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.x <= 1000 &&
    point.y >= 0 &&
    point.y <= 1000
  )
    return point;
}

function assertClearance(clearance: ProbeReading['clearance']) {
  if (clearance !== 'clear')
    throw new RobotArmError(
      'PROBE_INCOMPLETE',
      clearance === 'too-low'
        ? 'The stylus is too low for the camera probe. Raise it above the screens, then retry.'
        : 'The cameras could not confirm travel clearance for the probe. Check that the stylus is above the screens, then retry.',
      409,
      { probeReason: 'clearance-unconfirmed', clearance },
    );
}

function requireTip(point: WebPoint | undefined, view: ProbeCameraRole) {
  const tip = imageTip(point);
  if (!tip)
    throw new RobotArmError(
      'PROBE_INCOMPLETE',
      view === 'overhead'
        ? 'The overhead camera could not locate the tip. Check the probe start in both views before retrying.'
        : 'The eye-level camera could not locate the tip. Check the probe start in both views before retrying.',
      409,
      { probeReason: 'tip-not-visible', view },
    );
  return tip;
}

function frameMargin({ x, y }: WebPoint) {
  return Math.min(x, 1000 - x, y, 1000 - y);
}

function probeStepMm(margin: number, limit: number) {
  return Math.min(
    limit,
    Math.max(MIN_PROBE_STEP_MM, margin / FRAME_MARGIN_PER_STEP_MM),
  );
}

function probeTravelStepMm(
  margin: number,
  limit: number,
  distance: number,
  unknownMm: number,
) {
  const step = probeStepMm(margin, limit);
  if (unknownMm <= POSITION_TOLERANCE_MM) return step;
  // With only one measured axis, budget the unmeasured part of the next move.
  const availableMm =
    Math.max(0, margin - MIN_PROBE_FRAME_MARGIN - FRAME_PREDICTION_PAD) /
    FRAME_MARGIN_PER_STEP_MM;
  return Math.min(step, (availableMm * distance) / unknownMm);
}

function pointDistanceMm(a: ScreenPoint, b: ScreenPoint) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Estimated planar extrapolation variance, used only to rank probe targets. */
function projectionLeverage(
  points: readonly ScreenPoint[],
  corner: ScreenPoint,
) {
  const center = points.reduce(
    (mean, point) => ({
      x: mean.x + point.x / points.length,
      y: mean.y + point.y / points.length,
    }),
    { x: 0, y: 0 },
  );
  let xx = 0;
  let xy = 0;
  let yy = 0;
  for (const point of points) {
    const x = point.x - center.x;
    const y = point.y - center.y;
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  const determinant = xx * yy - xy * xy;
  if (!(determinant > 0)) return Number.POSITIVE_INFINITY;
  const x = corner.x - center.x;
  const y = corner.y - center.y;
  return (
    1 / points.length + (yy * x * x - 2 * xy * x * y + xx * y * y) / determinant
  );
}

function projectionImprovementPerStop(
  before: number,
  after: number,
  stops: number,
) {
  return Number.isFinite(before) ? Math.max(0, before - after) / stops : 0;
}

function probeFrameMargin({
  overhead,
  side,
}: Pick<ProbeObservation, 'overhead' | 'side'>) {
  return Math.min(
    overhead ? frameMargin(overhead) : Number.POSITIVE_INFINITY,
    side ? frameMargin(side) : Number.POSITIVE_INFINITY,
  );
}

/** Local image prediction for target ordering and step checks. Use a second axis only after
 * a measured stop is well clear of the longest baseline through the current tip. */
function projectedProbeMotion(
  current: ProbeObservation,
  samples: readonly ProbeObservation[],
) {
  const baseline = samples.reduce(
    (farthest, sample) =>
      pointDistanceMm(current.tip, sample.tip) >
      pointDistanceMm(current.tip, farthest.tip)
        ? sample
        : farthest,
    current,
  );
  const dx = baseline.tip.x - current.tip.x;
  const dy = baseline.tip.y - current.tip.y;
  const span = Math.hypot(dx, dy);
  if (span <= POSITION_TOLERANCE_MM) return;
  const along = (point: ScreenPoint) =>
    ((point.x - current.tip.x) * dx + (point.y - current.tip.y) * dy) /
    (span * span);
  const across = (point: ScreenPoint) =>
    ((point.y - current.tip.y) * dx - (point.x - current.tip.x) * dy) / span;
  let second: ProbeObservation | undefined;
  let secondSpan = 0;
  for (const sample of samples) {
    const width = across(sample.tip);
    if (
      Math.abs(width) >= FIRST_PROBE_STEP_MM &&
      Math.abs(width) > Math.abs(secondSpan)
    ) {
      second = sample;
      secondSpan = width;
    }
  }
  return (target: ScreenPoint) => {
    const width = across(target);
    const secondRatio = second ? width / secondSpan : 0;
    const firstRatio =
      along(target) - (second ? secondRatio * along(second.tip) : 0);
    const project = (role: ProbeCameraRole) => {
      const origin = current[role];
      const first = baseline[role];
      if (!origin || !first) return undefined;
      const other = second?.[role] ?? origin;
      return {
        x:
          origin.x +
          firstRatio * (first.x - origin.x) +
          secondRatio * (other.x - origin.x),
        y:
          origin.y +
          firstRatio * (first.y - origin.y) +
          secondRatio * (other.y - origin.y),
      };
    };
    const overhead = project('overhead');
    const side = project('side');
    return {
      overhead,
      side,
      margin: probeFrameMargin({ overhead, side }),
      crossSpanMm: Math.abs(width),
      // A sub-step baseline is useful for ordering but too short to lift the
      // conservative step budget, even along the measured direction.
      unknownMm:
        span < MIN_PROBE_STEP_MM
          ? pointDistanceMm(current.tip, target)
          : second
            ? 0
            : Math.abs(width),
    };
  };
}

// Check the latest measured image trend even when a new leg has just begun.
// Its slope only applies to steps approximately parallel to that measured leg.
function recentProbeViewLimit(
  previous: ProbeObservation,
  current: ProbeObservation,
  next: ScreenPoint,
) {
  const dx = current.tip.x - previous.tip.x;
  const dy = current.tip.y - previous.tip.y;
  const span = Math.hypot(dx, dy);
  const stepX = next.x - current.tip.x;
  const stepY = next.y - current.tip.y;
  const dot = dx * stepX + dy * stepY;
  if (
    span <= POSITION_TOLERANCE_MM ||
    Math.abs(dot) < Math.cos(Math.PI / 8) * span * Math.hypot(stepX, stepY)
  )
    return;
  const ratio = dot / (span * span);
  return limitedProbeView(current, {
    overhead: extrapolateTip(previous.overhead, current.overhead, ratio),
    side: extrapolateTip(previous.side, current.side, ratio),
  });
}

function extrapolateTip(
  previous: WebPoint | undefined,
  current: WebPoint | undefined,
  ratio: number,
): WebPoint | undefined {
  if (!previous || !current) return;
  return {
    x: current.x + (current.x - previous.x) * ratio,
    y: current.y + (current.y - previous.y) * ratio,
  };
}

function limitedProbeView(
  current: ProbeObservation,
  projected: Pick<ProbeObservation, 'overhead' | 'side'>,
  uncertainty = 0,
) {
  for (const role of ['overhead', 'side'] as const) {
    const from = current[role];
    if (!from) continue;
    const to = projected[role];
    if (
      !to ||
      !Number.isFinite(to.x) ||
      !Number.isFinite(to.y) ||
      frameMargin(to) + 1e-6 <
        MIN_PROBE_FRAME_MARGIN + FRAME_PREDICTION_PAD + uncertainty
    )
      return role;
    for (const axis of ['x', 'y'] as const) {
      if (
        (from[axis] < PROBE_START_EDGE_MARGIN &&
          to[axis] < from[axis] - 1e-6) ||
        (1000 - from[axis] < PROBE_START_EDGE_MARGIN &&
          to[axis] > from[axis] + 1e-6)
      )
        return role;
    }
  }
}

function probeViewLimit(
  view: ProbeCameraRole,
  stats?: Record<string, unknown>,
) {
  return new RobotArmError(
    'PROBE_INCOMPLETE',
    view === 'overhead'
      ? 'Probe stopped to keep the tip in the overhead view. Move the start farther inside that view and check it before retrying.'
      : 'Probe stopped to keep the tip in the eye-level view. Move the start farther inside that view and check it before retrying.',
    409,
    { probeReason: 'frame-margin-limited', view, ...stats },
  );
}
