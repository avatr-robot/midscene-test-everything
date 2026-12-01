import { setTimeout as delay } from 'node:timers/promises';
import type {
  CameraCorrection,
  CartesianPose,
  ScreenMotionSettings,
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
// Require room for the first step, when there is no measured image motion yet.
const START_FRAME_MARGIN = 150;
const FRAME_MARGIN = 80; // The outer 8% on each axis of the 0–1000 frame.
const FIRST_PROBE_STEP_MM = 10;
const MAX_PROBE_STEP_MM = 24;

const DEFAULT_OPTIONS: Required<ProbeSessionOptions> = {
  boxMm: 24,
  patternMm: 40,
  settleMs: 150,
  attempts: 2,
};

export interface ProbeSessionResult {
  derivation: ProbeDerivation;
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
  observe: () => Promise<ProbeReading>;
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
  const read = async (): Promise<ProbeReading> => {
    check();
    const reading = await input.observe();
    check();
    return reading;
  };
  const sample = async (
    pose: CartesianPose,
    frameMargin = FRAME_MARGIN,
  ): Promise<ProbeObservation> => {
    const first = await read();
    const reading =
      first.clearance !== 'too-low' &&
      (first.clearance !== 'clear' ||
        !imageTip(first.overheadTip) ||
        (sideRequired && !imageTip(first.sideTip)))
        ? await read()
        : first;
    assertClearance(reading.clearance);
    const overhead = requireTipMargin(
      reading.overheadTip,
      'overhead',
      frameMargin,
    );
    const side = sideRequired
      ? requireTipMargin(reading.sideTip, 'side', frameMargin)
      : undefined;
    return { tip: tip(pose), overhead, side };
  };

  check();
  const start = await input.host.read();
  const startTip = tip(start);
  const planeZmm = startTip.z;
  const initialSample = await sample(start, START_FRAME_MARGIN);
  let current = start;
  const poses: CartesianPose[] = [];
  let unreachable = 0;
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
  const reachable = async (target: CartesianPose): Promise<boolean> => {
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
      unreachable += 1;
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
    return sample(current);
  };
  const travel = async (
    target: CartesianPose,
  ): Promise<ProbeObservation | undefined> => {
    if (!(await reachable(target))) return;
    const from = current.positionMm;
    const to = target.positionMm;
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const step = poses.length ? MAX_PROBE_STEP_MM : FIRST_PROBE_STEP_MM;
    const segments = Math.ceil(distance / step);
    // Recheck both views at intermediate stops, including jumps between
    // attempts and jumps past points the controller refused.
    for (let index = 1; index < segments; index += 1) {
      const fraction = index / segments;
      const waypoint = {
        ...target,
        positionMm: {
          x: from.x + (to.x - from.x) * fraction,
          y: from.y + (to.y - from.y) * fraction,
          z: target.positionMm.z,
        },
      };
      if (!(await reachable(waypoint))) return;
      await visit(waypoint);
    }
    return visit(target);
  };
  let span = Math.min(options.patternMm, 2 * targetLimit);
  const runPattern = async (
    rotation: number,
    attempts: number,
  ): Promise<ProbeSessionResult | undefined> => {
    const observations = [initialSample];
    for (const { dx, dy } of probePattern(span, rotation)) {
      const observation = await travel(offset(start, dx, dy));
      if (observation) observations.push(observation);
    }
    if (observations.length < MIN_PROBE_SAMPLES) {
      reason = `too few tip samples (${observations.length})`;
      return;
    }
    const derivation = deriveProbeEnvelopeFromProbe({
      correction: input.correction,
      additionalCorrections: input.additionalCorrections,
      observations,
      cameraIds: input.cameraIds,
      probeZmm: planeZmm,
    });
    if (!derivation || (sideRequired && !derivation.side)) {
      reason =
        'the probe readings could not be fitted to the required camera planes';
      return;
    }
    const allowed = (pose: CartesianPose) =>
      insideEnvelope(tip(pose), derivation.boundaries);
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
    return { derivation, planeZmm, poses, attempts };
  };
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    const before = unreachable;
    const result = await runPattern((attempt * Math.PI) / 4, attempt + 1);
    if (result) return result;
    // A pattern that ran into the reach limit gets smaller, not repeated.
    if (unreachable > before && span > MIN_PATTERN_MM)
      span = Math.max(MIN_PATTERN_MM, Math.round(span * 0.6));
  }
  throw new RobotArmError(
    'PROBE_INCOMPLETE',
    unreachable > 0
      ? 'The probe hit the robot’s reach limit before it could measure both camera sides. Move the stylus closer to the target screen and retry.'
      : 'The camera-side envelope could not be measured. Keep both cameras and the stylus in view and retry the probe.',
    409,
    {
      probeReason: unreachable > 0 ? 'unreachable-target' : reason,
      samples: poses.length,
      unreachable,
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

function requireTipMargin(
  point: WebPoint | undefined,
  view: 'overhead' | 'side',
  minimumMargin: number,
): WebPoint {
  const tip = imageTip(point);
  if (!tip)
    throw new RobotArmError(
      'PROBE_INCOMPLETE',
      'The cameras could not locate the stylus tip for the probe. Make the tip visible in both views, then retry.',
      409,
      { probeReason: 'tip-not-visible', view },
    );
  const margin = Math.min(tip.x, 1000 - tip.x, tip.y, 1000 - tip.y);
  if (margin < minimumMargin)
    throw new RobotArmError(
      'PROBE_INCOMPLETE',
      'Place the stylus where its tip is clearly visible away from both camera frame edges, then retry the probe.',
      409,
      { probeReason: 'tip-near-frame-edge', view, margin, minimumMargin },
    );
  return tip;
}
