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
import { contactPoint } from '../domain.js';
import {
  MIN_PROBE_SAMPLES,
  type ProbeObservation,
  insideEnvelope,
  probePattern,
} from './camera-envelope.js';
import {
  type ProbeDerivation,
  deriveProbeEnvelopeFromProbe,
} from './probe-derivation.js';

export type ProbeClearance = 'clear' | 'too-low' | 'unknown';

/** One model reading while probing: where the tip is, and whether it is low. */
export interface ProbeReading {
  overheadTip?: WebPoint;
  sideTip?: WebPoint;
  clearance?: ProbeClearance;
}

/** The motion primitives a probe needs; the workflow host satisfies this. */
export interface ProbeHost {
  read(): Promise<CartesianPose>;
  preflight(
    poses: readonly CartesianPose[],
    motion: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>,
  ): Promise<void>;
  move(
    pose: CartesianPose,
    options: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>,
  ): Promise<void>;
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

const DEFAULT_OPTIONS: Required<ProbeSessionOptions> = {
  boxMm: 24,
  patternMm: 40,
  settleMs: 150,
  attempts: 2,
};

export interface ProbeSessionResult {
  derivation: ProbeDerivation;
  observations: readonly ProbeObservation[];
  orientation: CartesianPose['orientation'];
  /** Probe plane height, i.e. the tip height the pattern ran at. */
  planeZmm: number;
  /** Measured poses after each move, for the audit trail. */
  poses: CartesianPose[];
  attempts: number;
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
    return { tip: tip(pose), overhead, side };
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
      if (recordFailure) unreachable += 1;
      return false;
    }
    return true;
  };
  const visit = async (target: CartesianPose): Promise<ProbeObservation> => {
    check();
    await input.host.move(target, input.motion);
    await delay(options.settleMs, undefined, { signal: input.signal });
    current = await input.host.read();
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
      const derivation = deriveProbeEnvelopeFromProbe({
        ...fitInput,
        observations: samples,
      });
      if (derivation) return { derivation, observations: samples };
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
    const result = (fitted: NonNullable<ReturnType<typeof fit>>) => ({
      ...fitted,
      planeZmm,
      orientation: start.orientation,
      poses,
      attempts,
    });
    const fitAtCurrent = () => {
      const fitted = fit();
      if (
        fitted &&
        (!sideRequired || fitted.derivation.side) &&
        insideEnvelope(currentSample.tip, fitted.derivation.boundaries)
      )
        return fitted;
    };
    for (const target of targets) {
      let early: ReturnType<typeof fitAtCurrent>;
      const observation = await travel(target, (waypoint) => {
        intermediate.push(waypoint);
        early = fitAtCurrent();
        return early !== undefined;
      });
      if (observation) {
        observations.push(observation);
        early = fitAtCurrent();
      }
      if (early) return result(early);
    }
    const fitted = fit();
    if (!fitted || (sideRequired && !fitted.derivation.side)) {
      previousObservations = mergeWithPrevious();
      reason =
        previousObservations.length < MIN_PROBE_SAMPLES
          ? `too few tip samples (${previousObservations.length})`
          : 'the probe readings could not be fitted to the required camera planes';
      return;
    }
    const allowed = (pose: CartesianPose) =>
      insideEnvelope(tip(pose), fitted.derivation.boundaries);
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
  throw new RobotArmError(
    'PROBE_INCOMPLETE',
    unreachable > 0
      ? 'The probe hit the robot’s reach limit before it could measure both camera sides. Move the stylus closer to the target screen and retry.'
      : viewLimited > 0
        ? 'The cameras could not see enough of the probe pattern. Move the stylus slightly toward the center of the camera views and retry.'
        : 'The camera-side envelope could not be measured. Keep both cameras and the stylus in view and retry the probe.',
    409,
    {
      probeReason: unreachable > 0 ? 'unreachable-target' : reason,
      samples: poses.length,
      unreachable,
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
