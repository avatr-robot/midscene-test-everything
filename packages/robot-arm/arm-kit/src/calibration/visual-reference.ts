import {
  REFERENCE_LANDING_CENTER_RADIUS,
  type ReferenceLandingAxisConstraint,
  type ReferenceLandingPrediction,
  type ReferenceLandingView,
  type WebPoint,
} from '../assisted-contracts.js';
import { type CartesianPose, RobotArmError } from '../contracts.js';
import {
  type ReferenceLandingSample,
  axesSupportLanding,
  estimateLandingMotion,
  sameLandingPlane,
} from './reference-landing-motion.js';
import { quadCenter } from './screen-position.js';

export interface VisualTipObservation {
  /** Normalized location in the overhead image or on the selected page. */
  tip: WebPoint;
  hovering: boolean;
  capturedAt?: number;
}

export interface VisualLandingObservation
  extends Omit<VisualTipObservation, 'tip'> {
  tip?: WebPoint;
  mappingEpoch?: number;
  predictionRadius?: number;
  measurementRadius?: number;
  axes?: readonly ReferenceLandingAxisConstraint[];
  images?: LandingImages;
  recoveryClear?: boolean;
  retryNearby?: boolean;
}

type LandingImages = Partial<
  Record<ReferenceLandingAxisConstraint['view'], ReferenceLandingView>
>;
type LandingEstimate = VisualTipObservation &
  VisualLandingObservation & { provisional?: boolean };

const AXIS_PROBE_MM = 12;
// Long legs at travel height only need to land near the screen; refine close in.
const COARSE_STEP_MM = 60;
const COARSE_FROM_MM = 40;
const MAX_STEP_MM = 12;
const MAX_STEPS = 30;
const MAX_TRAVEL_MM = 300;
const LANDING_COARSE_STEP_MM = 25;
const LANDING_REPEAT_TOLERANCE = 35;
const LANDING_PROBE_MM = 6;
const LANDING_CENTER_CORRECTION_MM = 6;
const NEAR_FRAME_EDGE = 55;

function visibleShaftPoints(images?: LandingImages) {
  return (['overhead', 'side'] as const).flatMap((camera) => {
    const { tip, shaft } = images?.[camera] ?? {};
    if (!tip) return [];
    // An endpoint near the image edge can still leave a long visible shaft.
    const body = shaft && {
      x: (tip.x + shaft.x) / 2,
      y: (tip.y + shaft.y) / 2,
    };
    return (body ? [tip, body] : [tip]).map((point) => ({ camera, point }));
  });
}

function frameMargin(images?: LandingImages) {
  return Math.min(
    Number.POSITIVE_INFINITY,
    ...visibleShaftPoints(images).map(({ point: { x, y } }) =>
      Math.min(x, y, 1000 - x, 1000 - y),
    ),
  );
}
/**
 * An eye-level confirmation costs more than a tip-only step, so it waits until
 * another step would barely move. Before the scale is known the search still
 * confirms as soon as the tip is in the central zone (a start that already
 * hovers over the middle).
 */
const CONFIRM_FROM_MM = 4;
/**
 * A hover only counts when the tip is within this fraction of the screen's
 * shorter half extent from its middle. That is the pose worth recording: a tip
 * confirmed near an edge is read against a neighbouring screen at the eye
 * level, which is where the gap above the selected phone gets misjudged, and
 * it leaves the first touch off the middle of the screen.
 */
const CENTER_ZONE_RATIO = 0.25;

function failed(message: string, landing: boolean) {
  return new RobotArmError(
    'VISION_UNAVAILABLE',
    message,
    409,
    landing ? { referenceLanding: 'unconfirmed' } : undefined,
  );
}

function overheadCenter(outline: readonly WebPoint[]) {
  const span = (pick: (point: WebPoint) => number) =>
    Math.max(...outline.map(pick)) - Math.min(...outline.map(pick));
  return {
    center: quadCenter(outline),
    centerZone:
      (Math.min(
        span((point) => point.x),
        span((point) => point.y),
      ) /
        2) *
      CENTER_ZONE_RATIO,
  };
}

/** One measured search iteration; the model observation dominates `observeMs`. */
export interface VisualReferenceStep {
  /** 1-based across the whole search; the two axis probes come first. */
  index: number;
  kind: 'probe-x' | 'probe-y' | 'servo' | 'landing-probe' | 'center-correction';
  /** Pose-to-pose motion, excluding the observation that follows it. */
  moveMs: number;
  /** The observation after the move, which is one model round trip. */
  observeMs: number;
  /** Remaining distance to the centre in normalized image or page units. */
  error: number;
  rangeError?: number;
  evidence?: 'frame' | 'motion';
}

type VisualReferenceTracking =
  | {
      outline: readonly WebPoint[];
      observe(): Promise<VisualTipObservation>;
      /** Overhead-only observation for travel, with a separate hover check. */
      observeTip?(): Promise<VisualTipObservation>;
      /** A tip already read at the start pose. */
      initialTip?: WebPoint;
    }
  | {
      /** Fresh dual-camera estimate of where the stylus reaches the page. */
      observeLanding(check: {
        detail: boolean;
        confirmHover: boolean;
        prediction?: ReferenceLandingPrediction;
        focus?: LandingImages;
      }): Promise<VisualLandingObservation | undefined>;
    };

/** Estimate only the local direction and scale of XY motion at the safe height. */
export async function findVisualReference(
  options: VisualReferenceTracking & {
    start: CartesianPose;
    canMove(pose: CartesianPose): boolean;
    move(pose: CartesianPose, from: CartesianPose): Promise<CartesianPose>;
    /** Called once per iteration so a slow search can be read off one run. */
    onStep?(step: VisualReferenceStep): void;
  },
) {
  const { start, canMove, move, onStep } = options;
  const landing = 'observeLanding' in options;
  const { center, centerZone } = landing
    ? {
        center: { x: 500, y: 500 },
        centerZone: REFERENCE_LANDING_CENTER_RADIUS,
      }
    : overheadCenter(options.outline);
  const errorFromCenter = (view: VisualTipObservation) =>
    Math.hypot(center.x - view.tip.x, center.y - view.tip.y);
  const rangeError = (view: LandingEstimate) =>
    errorFromCenter(view) +
    (view.predictionRadius ?? view.measurementRadius ?? 0);
  const centerVerified = (view: LandingEstimate) =>
    rangeError(view) <= centerZone;
  const isHover = (view: LandingEstimate) =>
    view.hovering && centerVerified(view);
  let pose = start;
  const history: ReferenceLandingSample[] = [];
  let prior: ReturnType<typeof estimateLandingMotion>;
  let latestImages: LandingImages | undefined;
  const readLanding = (
    detail: boolean,
    confirmHover: boolean,
    focus = latestImages,
  ) =>
    landing
      ? options.observeLanding({
          detail,
          confirmHover,
          ...(prior && { prediction: prior.prediction }),
          ...(detail && focus && { focus }),
        })
      : undefined;
  const provisional = (
    reading?: VisualLandingObservation,
  ): LandingEstimate | undefined => {
    if (!prior || !reading?.axes || reading.capturedAt === undefined) return;
    const { prediction } = prior;
    if (
      reading.mappingEpoch !== prediction.mappingEpoch ||
      !axesSupportLanding(reading.axes, prediction) ||
      (reading.axes.length < 2 &&
        frameMargin(reading.images) < NEAR_FRAME_EDGE) ||
      prediction.radius > 120
    )
      return;
    const view = {
      ...reading,
      tip: prediction.point,
      predictionRadius: prediction.radius,
      hovering: false,
      provisional: true,
    };
    if (
      centerVerified(view) ||
      (reading.axes.length === 2 && errorFromCenter(view) <= centerZone) ||
      (errorFromCenter(view) > prediction.radius + 10 && prior.toward(center))
    )
      return view;
  };
  const look = async (): Promise<VisualLandingObservation | undefined> => {
    if (!landing) return (options.observeTip ?? options.observe)();
    const standard = await readLanding(false, false);
    if (
      standard?.tip ||
      (standard?.axes?.length === 2 && provisional(standard))
    )
      return standard;
    return (
      (await readLanding(true, false, standard?.images ?? latestImages)) ??
      standard
    );
  };
  const landingEstimate = (
    reading?: VisualLandingObservation,
  ): LandingEstimate | undefined =>
    reading?.tip ? { ...reading, tip: reading.tip } : undefined;
  const remember = (reading?: VisualLandingObservation) => {
    if (!reading) return;
    const { axes, mappingEpoch, capturedAt, images } = reading;
    if (images) latestImages = images;
    if (
      mappingEpoch === undefined ||
      !axes?.length ||
      capturedAt === undefined ||
      !sameLandingPlane(start, pose) ||
      capturedAt <= (history.at(-1)?.capturedAt ?? Number.NEGATIVE_INFINITY)
    )
      return;
    if (history.at(-1)?.mappingEpoch !== mappingEpoch) history.length = 0;
    if (
      history.some(
        (sample) =>
          Math.hypot(
            sample.pose.positionMm.x - pose.positionMm.x,
            sample.pose.positionMm.y - pose.positionMm.y,
          ) < 0.5,
      )
    )
      return;
    history.push({ pose, axes, mappingEpoch, capturedAt });
  };
  const landingUnavailable = () =>
    failed(
      'The cameras could not estimate where the stylus would land on the selected screen.',
      true,
    );
  const checkMapping = (reading?: VisualLandingObservation) => {
    const epoch = history.at(-1)?.mappingEpoch;
    if (
      epoch !== undefined &&
      reading?.mappingEpoch !== undefined &&
      reading.mappingEpoch !== epoch
    ) {
      history.length = 0;
      throw failed(
        'The screen moved during reference positioning. Recheck travel clearance and retry.',
        true,
      );
    }
  };
  const initial = landing
    ? landingEstimate(await look())
    : options.initialTip
      ? { tip: options.initialTip, hovering: false }
      : await options.observe();
  if (!initial) throw landingUnavailable();
  let view: LandingEstimate = initial;
  if (landing) remember(initial);
  let travel = 0;
  let stepIndex = 0;
  let probeUsed = false;
  let centerCorrectionUsed = false;
  const cameraMotion: Partial<
    Record<
      'x' | 'y',
      Partial<Record<ReferenceLandingAxisConstraint['view'], WebPoint>>
    >
  > = {};
  const limitToFrame = (delta: WebPoint) => {
    let factor = 1;
    for (const { camera, point } of visibleShaftPoints(view.images)) {
      const alongX = cameraMotion.x?.[camera];
      const alongY = cameraMotion.y?.[camera];
      if (!alongX || !alongY) continue;
      const margin = Math.min(
        24,
        point.x,
        point.y,
        1000 - point.x,
        1000 - point.y,
      );
      for (const key of ['x', 'y'] as const) {
        const shift = alongX[key] * delta.x + alongY[key] * delta.y;
        if (shift > 0)
          factor = Math.min(factor, (1000 - margin - point[key]) / shift);
        else if (shift < 0)
          factor = Math.min(factor, (margin - point[key]) / shift);
      }
    }
    return factor;
  };
  let lastApproach: { from: CartesianPose; epoch: number } | undefined;
  const destination = (x: number, y: number): CartesianPose => ({
    ...start,
    positionMm: {
      ...start.positionMm,
      x: pose.positionMm.x + x,
      y: pose.positionMm.y + y,
    },
  });
  const moveAndObserve = async (
    target: CartesianPose,
    kind: VisualReferenceStep['kind'],
  ) => {
    if (landing && kind !== 'landing-probe') {
      lastApproach =
        view.mappingEpoch !== undefined && !view.provisional
          ? { from: pose, epoch: view.mappingEpoch }
          : undefined;
    }
    travel += Math.hypot(
      target.positionMm.x - pose.positionMm.x,
      target.positionMm.y - pose.positionMm.y,
    );
    if (travel > MAX_TRAVEL_MM || !canMove(target))
      throw failed(
        'Visual reference search reached the installation travel limit.',
        landing,
      );
    const moveStarted = performance.now();
    pose = await move(target, pose);
    const moveMs = performance.now() - moveStarted;
    if (landing && !sameLandingPlane(start, pose)) throw landingUnavailable();
    prior = landing ? estimateLandingMotion(history, pose) : undefined;
    const observeStarted = performance.now();
    const reading = await look();
    checkMapping(reading);
    const estimate = landingEstimate(reading) ?? provisional(reading);
    if (landing) remember(reading);
    if (estimate) {
      view = estimate;
      onStep?.({
        index: ++stepIndex,
        kind,
        moveMs: Math.round(moveMs),
        observeMs: Math.round(performance.now() - observeStarted),
        error: Math.round(errorFromCenter(estimate) * 10) / 10,
        rangeError: landing
          ? Math.round(rangeError(estimate) * 10) / 10
          : undefined,
        evidence: landing
          ? estimate.predictionRadius === undefined
            ? 'frame'
            : 'motion'
          : undefined,
      });
    }
    return { reading, estimate };
  };
  const takeLandingProbe = async (reading?: VisualLandingObservation) => {
    const approach = lastApproach;
    if (
      probeUsed ||
      !sameLandingPlane(start, pose) ||
      reading?.mappingEpoch === undefined ||
      reading.recoveryClear !== true
    )
      return false;
    const nearEdge = frameMargin(reading.images) < NEAR_FRAME_EDGE;
    const lostAtEdge = nearEdge && (reading.axes?.length ?? 0) < 2;
    const motion =
      estimateLandingMotion(history, pose, reading.capturedAt) ?? prior;
    const direction =
      motion?.prediction.mappingEpoch === reading.mappingEpoch
        ? motion.weakDirection
        : undefined;
    const length = direction && Math.hypot(direction.x, direction.y);
    if (
      reading.retryNearby &&
      !nearEdge &&
      direction &&
      length &&
      reading.axes?.length === 2
    ) {
      const factor = LANDING_PROBE_MM / length;
      const targets = [factor, -factor]
        .map((k) => ({ x: direction.x * k, y: direction.y * k }))
        .filter((delta) => limitToFrame(delta) >= 0.99)
        .map((delta) => destination(delta.x, delta.y));
      const separation = (target: CartesianPose) =>
        Math.min(
          ...history.map(({ pose: other }) =>
            Math.hypot(
              target.positionMm.x - other.positionMm.x,
              target.positionMm.y - other.positionMm.y,
            ),
          ),
        );
      const target = targets
        .filter(canMove)
        .sort((a, b) => separation(b) - separation(a))[0];
      if (target && travel + LANDING_PROBE_MM <= MAX_TRAVEL_MM) {
        probeUsed = true;
        return Boolean(
          (await moveAndObserve(target, 'landing-probe')).estimate,
        );
      }
    }
    if (
      !approach ||
      reading.mappingEpoch !== approach.epoch ||
      (!lostAtEdge && !reading.retryNearby)
    )
      return false;
    // Sample on the last approach segment, where clearance and travel were checked.
    const dx = approach.from.positionMm.x - pose.positionMm.x;
    const dy = approach.from.positionMm.y - pose.positionMm.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 2) return false;
    const fraction = lostAtEdge
      ? 1
      : Math.min(0.5, LANDING_PROBE_MM / distance);
    const target = destination(dx * fraction, dy * fraction);
    if (travel + distance * fraction > MAX_TRAVEL_MM || !canMove(target))
      return false;
    probeUsed = true;
    return Boolean((await moveAndObserve(target, 'landing-probe')).estimate);
  };
  const advance = async (
    target: CartesianPose,
    kind: VisualReferenceStep['kind'],
  ) => {
    const { reading, estimate } = await moveAndObserve(target, kind);
    if (!estimate && !(await takeLandingProbe(reading)))
      throw landingUnavailable();
  };
  const confirm = async () => {
    if (!centerVerified(view)) return false;
    if (!landing) {
      view = await options.observe();
      return isHover(view);
    }
    const agrees = (
      next: LandingEstimate | undefined,
      previous: LandingEstimate | undefined,
    ) =>
      next !== undefined &&
      previous !== undefined &&
      !previous.provisional &&
      next.capturedAt !== undefined &&
      previous.capturedAt !== undefined &&
      next.capturedAt > previous.capturedAt &&
      next.mappingEpoch === previous.mappingEpoch &&
      ((next.predictionRadius === undefined &&
        previous.predictionRadius === undefined) ||
        (next.mappingEpoch !== undefined &&
          next.mappingEpoch === previous.mappingEpoch)) &&
      centerVerified(previous) &&
      isHover(next) &&
      Math.hypot(next.tip.x - previous.tip.x, next.tip.y - previous.tip.y) <=
        LANDING_REPEAT_TOLERANCE;
    while (centerVerified(view)) {
      const confirmedReading = await readLanding(false, true);
      checkMapping(confirmedReading);
      const confirmed = landingEstimate(confirmedReading);
      if (agrees(confirmed, view)) return true;
      const recheckedReading = await readLanding(
        true,
        true,
        confirmedReading?.images ?? latestImages,
      );
      checkMapping(recheckedReading);
      const rechecked = landingEstimate(recheckedReading);
      if (agrees(rechecked, confirmed ?? view)) return true;
      if (
        confirmed ||
        rechecked ||
        !(await takeLandingProbe(recheckedReading ?? confirmedReading))
      )
        throw failed(
          'The cameras could not confirm a stable landing and hover over the selected screen.',
          true,
        );
    }
    return false;
  };
  if (await confirm()) return pose;

  const measureAxis = async (axis: 'x' | 'y') => {
    const before = { pose, tip: view.tip, images: view.images };
    const size = landing
      ? frameMargin(view.images) < NEAR_FRAME_EDGE
        ? 3
        : 6
      : AXIS_PROBE_MM;
    const candidates = [size, -size]
      .map((step) =>
        destination(axis === 'x' ? step : 0, axis === 'y' ? step : 0),
      )
      .filter(canMove);
    const [candidate, alternate] = candidates;
    if (!candidate)
      throw failed(
        'There is no room for the reference search at the safe start.',
        landing,
      );
    const kind = axis === 'x' ? 'probe-x' : 'probe-y';
    if (landing) {
      const { reading, estimate } = await moveAndObserve(candidate, kind);
      if (!estimate) {
        const recovered = await takeLandingProbe(reading);
        if (
          !recovered ||
          !alternate ||
          Math.hypot(
            pose.positionMm.x - before.pose.positionMm.x,
            pose.positionMm.y - before.pose.positionMm.y,
          ) > 0.5
        )
          throw landingUnavailable();
        await advance(alternate, kind);
      }
    } else await advance(candidate, kind);
    const shiftMm = pose.positionMm[axis] - before.pose.positionMm[axis];
    const dx = view.tip.x - before.tip.x;
    const dy = view.tip.y - before.tip.y;
    if (Math.abs(shiftMm) < size / 2 || Math.hypot(dx, dy) < 4)
      throw failed(
        'The cameras could not measure how the stylus moved.',
        landing,
      );
    if (landing) {
      const imageShift: Partial<
        Record<ReferenceLandingAxisConstraint['view'], WebPoint>
      > = {};
      for (const camera of ['overhead', 'side'] as const) {
        const previous = before.images?.[camera]?.tip;
        const current = view.images?.[camera]?.tip;
        if (previous && current)
          imageShift[camera] = {
            x: (current.x - previous.x) / shiftMm,
            y: (current.y - previous.y) / shiftMm,
          };
      }
      cameraMotion[axis] = imageShift;
    }
    return { x: dx / shiftMm, y: dy / shiftMm };
  };
  const alongX = await measureAxis('x');
  if (await confirm()) return pose;
  const alongY = await measureAxis('y');
  if (await confirm()) return pose;
  const determinant = alongX.x * alongY.y - alongX.y * alongY.x;
  const scale = Math.hypot(alongX.x, alongX.y) * Math.hypot(alongY.x, alongY.y);
  if (Math.abs(determinant) < scale * 0.3)
    throw failed(
      'The cameras could not distinguish the robot X and Y directions.',
      landing,
    );

  let best = errorFromCenter(view);
  let withoutProgress = 0;
  const coarseStep = landing ? LANDING_COARSE_STEP_MM : COARSE_STEP_MM;
  for (let step = 0; step < MAX_STEPS; step++) {
    const u = center.x - view.tip.x;
    const v = center.y - view.tip.y;
    const motion = landing
      ? estimateLandingMotion(history, pose, view.capturedAt)
      : undefined;
    const fittedStep =
      motion &&
      view.mappingEpoch === motion.prediction.mappingEpoch &&
      motion.prediction.radius <= 120 &&
      Math.hypot(
        motion.prediction.point.x - view.tip.x,
        motion.prediction.point.y - view.tip.y,
      ) <= motion.prediction.radius &&
      motion.toward(center);
    const uncertainty = view.predictionRadius ?? view.measurementRadius ?? 0;
    if (
      landing &&
      errorFromCenter(view) <= Math.min(centerZone, uncertainty + 10) &&
      !centerVerified(view)
    ) {
      // In the final approach, a short center correction can fit the entire
      // envelope even when a fractional servo step would leave it straddling the edge.
      const maxCorrection =
        frameMargin(view.images) < NEAR_FRAME_EDGE
          ? 3
          : LANDING_CENTER_CORRECTION_MM;
      const length = fittedStep && Math.hypot(fittedStep.x, fittedStep.y);
      if (
        !centerCorrectionUsed &&
        motion &&
        fittedStep &&
        length &&
        length >= 1 &&
        length <= maxCorrection &&
        view.axes?.length === 2 &&
        axesSupportLanding(view.axes, motion.prediction) &&
        limitToFrame(fittedStep) >= 1
      ) {
        const target = destination(fittedStep.x, fittedStep.y);
        const projected = estimateLandingMotion(
          history,
          target,
          view.capturedAt,
        )?.prediction;
        if (
          canMove(target) &&
          projected &&
          Math.hypot(
            projected.point.x - center.x,
            projected.point.y - center.y,
          ) +
            projected.radius <=
            centerZone
        ) {
          centerCorrectionUsed = true;
          await advance(target, 'center-correction');
          if (await confirm()) return pose;
          continue;
        }
      }
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return pose;
        continue;
      }
      throw failed(
        'The estimated landing range still extends outside the center of the selected screen.',
        true,
      );
    }
    const uncertain =
      (view.provisional && !fittedStep) ||
      (landing &&
        errorFromCenter(view) <= (view.measurementRadius ?? 0) &&
        !centerVerified(view));
    if (uncertain) {
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return pose;
        continue;
      }
      throw landingUnavailable();
    }
    const x = fittedStep
      ? fittedStep.x
      : (u * alongY.y - v * alongY.x) / determinant;
    const y = fittedStep
      ? fittedStep.y
      : (v * alongX.x - u * alongX.y) / determinant;
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length < 1)
      throw failed(
        'The cameras could not confirm a hover over the selected screen.',
        landing,
      );
    const usualFactor =
      length > COARSE_FROM_MM
        ? Math.min(0.9, coarseStep / length)
        : Math.min(0.65, MAX_STEP_MM / length);
    const factor =
      landing && frameMargin(view.images) < NEAR_FRAME_EDGE
        ? Math.min(usualFactor, 3 / length)
        : view.provisional
          ? Math.min(
              usualFactor,
              (view.axes?.length === 2 ? MAX_STEP_MM : LANDING_PROBE_MM) /
                length,
            )
          : usualFactor;
    const moveScale = landing
      ? limitToFrame({ x: x * factor, y: y * factor })
      : 1;
    if (landing && length * factor * moveScale < 1) {
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return pose;
        continue;
      }
      throw landingUnavailable();
    }
    await advance(
      destination(x * factor * moveScale, y * factor * moveScale),
      'servo',
    );
    /*
     * An eye-level confirmation costs more than a tip-only step, so it waits
     * until another step would barely move; before that the loop would spend a
     * full reading on every step once the tip enters the screen inset.
     */
    if (
      (landing || length * (1 - factor) <= CONFIRM_FROM_MM) &&
      (await confirm())
    )
      return pose;
    const remaining = errorFromCenter(view);
    if (remaining < best - 3) {
      best = remaining;
      withoutProgress = 0;
    } else if (++withoutProgress >= 3)
      throw failed(
        'The stylus did not move closer to the selected screen.',
        landing,
      );
  }
  throw failed(
    'The cameras could not confirm a hover over the selected screen.',
    landing,
  );
}
