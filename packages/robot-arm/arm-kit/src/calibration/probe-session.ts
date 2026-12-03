import { setTimeout as delay } from 'node:timers/promises';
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
  MIN_PROBE_SAMPLES,
  type ProbeObservation,
  fitProbeCamera,
  insideEnvelope,
  probeOverheadRefinementCandidates,
  probePattern,
} from './camera-envelope.js';
import {
  type ProbeDerivation,
  deriveProbeEnvelopeFromProbe,
  probeProjectionGuidance,
} from './probe-derivation.js';

export type ProbeClearance = 'clear' | 'too-low' | 'unknown';

/** One model reading while probing: where the tip is, and whether it is low. */
export interface ProbeReading {
  overheadTip?: WebPoint;
  sideTip?: WebPoint;
  clearance?: ProbeClearance;
  checkObservation?: () => void;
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
const MAX_PROBE_STEP_MM = 24;
const MIN_PROBE_STEP_MM = 2;
// Use frame margin to space the next checks while camera projection is unknown.
const FRAME_MARGIN_PER_STEP_MM = 12;
const EDGE_START_MARGIN = 100;
// Allow for error in extrapolating image motion from the last two stops.
const FRAME_PREDICTION_PAD = 8;
const SUPPLEMENT_FRAME_MARGIN = 40;
const SUPPLEMENT_SPACING_MM = 4;
const MAX_SUPPLEMENTAL_SAMPLES = 6;
const MAX_OVERHEAD_REREADS = 5;

const DEFAULT_OPTIONS: Required<ProbeSessionOptions> = {
  boxMm: 24,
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
  overheadRereads: { tip: ProbeObservation['tip']; errorPx: number }[];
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
    const refine = reading.refineOverheadTip;
    if (refine) overheadRereads.set(sample, () => refine(overhead));
    checkLatestObservation = reading.checkObservation;
    return sample;
  };

  check();
  const start = await input.host.read();
  const startTip = tip(start);
  const planeZmm = startTip.z;
  const initialSample = await sample(start);
  const nearFrameEdge =
    frameMargin(initialSample.overhead) < EDGE_START_MARGIN ||
    (initialSample.side && frameMargin(initialSample.side) < EDGE_START_MARGIN);
  const preferred = input.preferredCenter;
  const heading =
    nearFrameEdge &&
    preferred &&
    Math.hypot(preferred.x - startTip.x, preferred.y - startTip.y) >
      FIRST_PROBE_STEP_MM
      ? Math.atan2(preferred.y - startTip.y, preferred.x - startTip.x)
      : 0;
  let currentSample = initialSample;
  let current = start;
  const poses: CartesianPose[] = [];
  let unreachable = 0;
  let rejectedPreflights = 0;
  let supplementalSamples = 0;
  const overheadRereadLog: ProbeSessionResult['overheadRereads'] = [];
  const revisedObservations = new WeakMap<ProbeObservation, ProbeObservation>();
  let viewLimited = 0;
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
  const visit = async (target: CartesianPose): Promise<ProbeObservation> => {
    check();
    const arrived = await input.host.move(target, input.motion);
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
    currentSample = await sample(current);
    return currentSample;
  };
  const travel = async (
    target: CartesianPose,
    onWaypoint?: (observation: ProbeObservation) => boolean,
  ): Promise<ProbeObservation | undefined> => {
    if (!(await reachable(target))) return;
    const to = target.positionMm;
    const maxStep = poses.length ? MAX_PROBE_STEP_MM : FIRST_PROBE_STEP_MM;
    let previous: ProbeObservation | undefined;
    // Recompute how far to go from each stopped reading. A visible tip can
    // start at any image position, and near an edge we recheck more often.
    for (;;) {
      const from = current.positionMm;
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const margin = Math.min(
        frameMargin(currentSample.overhead),
        currentSample.side
          ? frameMargin(currentSample.side)
          : Number.POSITIVE_INFINITY,
      );
      const step = Math.min(
        maxStep,
        Math.max(MIN_PROBE_STEP_MM, margin / FRAME_MARGIN_PER_STEP_MM),
      );
      if (previous) {
        const movedMm = Math.hypot(
          currentSample.tip.x - previous.tip.x,
          currentSample.tip.y - previous.tip.y,
        );
        const ratio = Math.min(step, distance) / movedMm;
        if (
          movedMm > POSITION_TOLERANCE_MM &&
          (approachesFrameEdge(
            previous.overhead,
            currentSample.overhead,
            ratio,
          ) ||
            approachesFrameEdge(previous.side, currentSample.side, ratio))
        ) {
          viewLimited += 1;
          return;
        }
      }
      if (distance <= step) return visit(target);
      const fraction = step / distance;
      const waypoint = {
        ...target,
        positionMm: {
          x: from.x + (to.x - from.x) * fraction,
          y: from.y + (to.y - from.y) * fraction,
          z: target.positionMm.z,
        },
      };
      if (!(await reachable(waypoint))) return;
      previous = currentSample;
      const observation = await visit(waypoint);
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
      if (onWaypoint?.(observation)) return;
    }
  };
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
    const centered = await preflightPattern(start, span, rotation);
    if (!centered.length || centered.length === 5) return centered;

    // Bias the smaller pentagon toward the part of the box the controller
    // already accepts. Keep its full radius inside the original starting box.
    const diameter = Math.min(span, MIN_PATTERN_MM);
    const inset = targetLimit - diameter / 2 - POSITION_TOLERANCE_MM;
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
  let supplementalTargets: CartesianPose[] | undefined;
  const runPattern = async (
    targets: readonly CartesianPose[],
    attempts: number,
  ): Promise<ProbeSessionResult | undefined> => {
    const observations: ProbeObservation[] = [initialSample];
    const intermediate: ProbeObservation[] = [];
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
        for (const observations of candidateSets) {
          const next = probeProjectionGuidance({
            ...fitInput,
            observations,
            requireSide: sideRequired,
          });
          if (next) {
            guidance = next;
            guidanceSampleCount = samples.length;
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
      const current = [...observations, ...intermediate];
      const pattern = intermediate.length ? fitSamples(current) : undefined;
      if (pattern || !previousObservations.length) return pattern;
      // Every point was observed after the same clearance and box checks.
      // Keep the newer reading when another pattern revisits a position.
      return fitSamples(mergeWithPrevious());
    };
    const refineOverhead = async () => {
      const remaining = MAX_OVERHEAD_REREADS - overheadRereadLog.length;
      if (!remaining) return;
      const samples = mergeWithPrevious();
      if (!samples.some((sample) => overheadRereads.has(sample))) return;
      if (
        sideRequired &&
        !fitProbeCamera({ role: 'side', observations: samples })
      )
        return;

      const candidates = probeOverheadRefinementCandidates(samples)
        .filter(({ observation }) => overheadRereads.has(observation))
        .slice(0, remaining);
      if (!candidates.length) return;
      let fitted: ReturnType<typeof fit>;
      for (let i = 0; i < candidates.length; i += 2) {
        check();
        await Promise.all(
          candidates.slice(i, i + 2).map(async ({ observation, errorPx }) => {
            const refine = overheadRereads.get(observation);
            if (!refine) return;
            overheadRereads.delete(observation);
            overheadRereadLog.push({ tip: observation.tip, errorPx });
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

      // Pixel rereads of recorded stills cannot refresh the motion evidence.
      // Resume only with a current reading if the last live one has expired.
      try {
        checkLatestObservation?.();
      } catch (error) {
        if (
          !isRobotArmError(error) ||
          error.details?.referenceObservationExpired !== true
        )
          throw error;
        currentSample = await sample(current);
      }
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
      rejectedPreflights,
      supplementalSamples,
      overheadRereads: overheadRereadLog,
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
    const prioritizeTargets = (
      candidates: CartesianPose[],
      legStart: ProbeObservation,
    ) => {
      const currentMargin = probeFrameMargin(currentSample);
      if (candidates.length < 2 || currentMargin >= EDGE_START_MARGIN)
        return candidates;
      const motion = projectedProbeMotion(legStart, currentSample);
      if (!motion) return candidates;
      const [next, ...rest] = candidates;
      const planned = motion(tip(next));
      const projected = rest
        .map((pose) => ({ pose, ...motion(tip(pose)) }))
        .sort(
          (a, b) =>
            Number(b.margin >= FRAME_PREDICTION_PAD) -
              Number(a.margin >= FRAME_PREDICTION_PAD) ||
            b.crossSpanMm - a.crossSpanMm ||
            b.margin - a.margin,
        );
      // The last leg only predicts motion along one axis. Use it to choose
      // the next target; travel still checks each move against actual readings.
      if (planned.margin < FRAME_PREDICTION_PAD)
        return [...projected.map(({ pose }) => pose), next];
      const losesMargin =
        planned.margin + FRAME_PREDICTION_PAD <= currentMargin;
      const better = projected.find(
        ({ margin, crossSpanMm }) =>
          (margin >= planned.margin + FRAME_PREDICTION_PAD &&
            crossSpanMm >= planned.crossSpanMm) ||
          (losesMargin &&
            margin >= planned.margin &&
            crossSpanMm >= planned.crossSpanMm + MIN_PROBE_STEP_MM),
      );
      return better
        ? [better.pose, ...candidates.filter((pose) => pose !== better.pose)]
        : candidates;
    };
    let pending = [...targets];
    let redirected = false;
    while (pending.length) {
      const target = pending.shift()!;
      const legStart = currentSample;
      let early: ReturnType<typeof fitAtCurrent>;
      const observation = await travel(target, (waypoint) => {
        intermediate.push(waypoint);
        early = fitAtCurrent();
        if (early) return true;
        if (redirected) return false;
        const ordered = prioritizeTargets([target, ...pending], legStart);
        if (ordered[0] === target) return false;
        pending = ordered;
        redirected = true;
        return true;
      });
      if (observation) {
        observations.push(observation);
        early = fitAtCurrent();
        if (!early) pending = prioritizeTargets(pending, legStart);
      }
      if (early) return result(early);
    }
    let fitted = fit();
    if (!fitted && !guidance) fitted = await refineOverhead();
    while (
      !fitted &&
      guidance &&
      supplementalSamples < MAX_SUPPLEMENTAL_SAMPLES
    ) {
      const { target: corner, frameMarginAt } = guidance;
      if (probeFrameMargin(currentSample) < SUPPLEMENT_FRAME_MARGIN) break;

      // Keep the extra targets inside the original probe box. Try them only
      // when a valid local fit shows that the screen needs more coverage.
      if (!supplementalTargets) {
        const extent = Math.max(0, targetLimit - POSITION_TOLERANCE_MM);
        const offsets = [-extent, -extent / 2, 0, extent / 2, extent];
        supplementalTargets = offsets.flatMap((dx) =>
          offsets.map((dy) => offset(start, dx, dy)),
        );
      }
      const points = mergeWithPrevious().map(({ tip }) => tip);
      const candidate = supplementalTargets
        .map((pose) => ({ pose, point: tip(pose) }))
        .filter(
          ({ point }) =>
            points.every(
              (p) => pointDistanceMm(p, point) >= SUPPLEMENT_SPACING_MM,
            ) && frameMarginAt(point, currentSample) >= SUPPLEMENT_FRAME_MARGIN,
        )
        .map(({ pose, point }) => ({
          pose,
          uncertainty: projectionLeverage([...points, point], corner),
          travelMm: pointDistanceMm(currentSample.tip, point),
        }))
        .sort(
          (a, b) => a.uncertainty - b.uncertainty || a.travelMm - b.travelMm,
        )[0];
      if (!candidate) break;
      supplementalTargets = supplementalTargets.filter(
        (pose) => pose !== candidate.pose,
      );
      const observation = await travel(candidate.pose, (waypoint) => {
        intermediate.push(waypoint);
        supplementalSamples += 1;
        fitted = fitAtCurrent();
        return !!fitted || supplementalSamples >= MAX_SUPPLEMENTAL_SAMPLES;
      });
      if (observation) {
        observations.push(observation);
        supplementalSamples += 1;
        fitted = fitAtCurrent();
      }
      fitted ??= fit();
    }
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
      const destination = [start, ...poses].find(
        (pose) => allowed(pose) && withinBox(pose, targetLimit),
      );
      if (!destination || !(await travel(destination)) || !allowed(current))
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
    const before = unreachable;
    const targets = await selectPattern(heading + (attempt * Math.PI) / 4);
    unreachable += 5 - targets.length;
    const result = await runPattern(targets, attempt + 1);
    if (result) return result;
    // A pattern that ran into the reach limit gets smaller, not repeated.
    if (unreachable > before && span > MIN_PATTERN_MM)
      span = Math.max(MIN_PATTERN_MM, Math.round(span * 0.6));
  }
  const tooFewSamples = previousObservations.length < MIN_PROBE_SAMPLES;
  const reachLimited = tooFewSamples && unreachable > 0;
  throw new RobotArmError(
    'PROBE_INCOMPLETE',
    guidance
      ? 'The probe could not determine a consistent camera-side envelope across the screen group.'
      : reachLimited
        ? 'The probe could not reach enough safe positions to measure both camera sides.'
        : tooFewSamples && viewLimited > 0
          ? 'The cameras could not see enough of the probe pattern. Move the stylus slightly toward the center of the camera views and retry.'
          : 'The camera-side envelope could not be measured. Keep both cameras and the stylus in view and retry the probe.',
    409,
    {
      probeReason: guidance
        ? 'screen-projection-unstable'
        : reachLimited
          ? 'unreachable-target'
          : reason,
      samples: poses.length,
      unreachable,
      rejectedPreflights,
      supplementalSamples,
      overheadRereads: overheadRereadLog,
      screenProjectionSpreadMm: guidance?.spreadMm,
      viewLimited,
    },
  );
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

function requireTip(point: WebPoint | undefined, view: 'overhead' | 'side') {
  const tip = imageTip(point);
  if (!tip)
    throw new RobotArmError(
      'PROBE_INCOMPLETE',
      'The cameras could not locate the stylus tip for the probe. Make the tip visible in both views, then retry.',
      409,
      { probeReason: 'tip-not-visible', view },
    );
  return tip;
}

function frameMargin({ x, y }: WebPoint) {
  return Math.min(x, 1000 - x, y, 1000 - y);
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

function probeFrameMargin({ overhead, side }: ProbeObservation) {
  return Math.min(
    overhead ? frameMargin(overhead) : Number.POSITIVE_INFINITY,
    side ? frameMargin(side) : Number.POSITIVE_INFINITY,
  );
}

/** Estimate only the image motion along a direction already observed. */
function projectedProbeMotion(
  previous: ProbeObservation,
  current: ProbeObservation,
) {
  const dx = current.tip.x - previous.tip.x;
  const dy = current.tip.y - previous.tip.y;
  const span = Math.hypot(dx, dy);
  if (span <= POSITION_TOLERANCE_MM) return;
  const frames = [
    [previous.overhead, current.overhead],
    [previous.side, current.side],
  ];
  return (target: ScreenPoint) => {
    const x = target.x - current.tip.x;
    const y = target.y - current.tip.y;
    const ratio = (x * dx + y * dy) / (span * span);
    const margins = frames.flatMap(([from, to]) =>
      from && to
        ? [
            frameMargin({
              x: to.x + ratio * (to.x - from.x),
              y: to.y + ratio * (to.y - from.y),
            }),
          ]
        : [],
    );
    return {
      margin: Math.min(...margins),
      crossSpanMm: Math.abs(x * dy - y * dx) / span,
    };
  };
}

function approachesFrameEdge(
  previous: WebPoint | undefined,
  current: WebPoint | undefined,
  ratio: number,
): boolean {
  if (!previous || !current) return false;
  return (['x', 'y'] as const).some((axis) => {
    const delta = current[axis] - previous[axis];
    const projected = current[axis] + delta * ratio;
    return (
      (delta < 0 && projected < FRAME_PREDICTION_PAD) ||
      (delta > 0 && projected > 1000 - FRAME_PREDICTION_PAD)
    );
  });
}
