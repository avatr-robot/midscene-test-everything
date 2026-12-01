import {
  REFERENCE_LANDING_APPROXIMATE_RADIUS,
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
  /** Page-space covariance of a fused estimate, in page units squared. */
  sigma?: { xx: number; yy: number; xy: number };
  /** Uncompensated hover parallax folded into the estimate, in page units. */
  biasBound?: number;
  evidence?: 'tip' | 'tip+axis' | 'axes';
  axes?: readonly ReferenceLandingAxisConstraint[];
  images?: LandingImages;
  recoveryClear?: boolean;
  retryNearby?: boolean;
  /** Carried into the failure so the operator sees why it stopped. */
  diagnostics?: LandingDiagnostics;
}

/** The measured reasons behind one landing read, kept for the error details. */
export interface LandingDiagnostics {
  angleDeg?: number;
  rejectedBy?: string;
  sigma?: { xx: number; yy: number; xy: number };
  biasBound?: number;
  evidence?: string;
  warnings?: readonly string[];
}

type LandingImages = Partial<
  Record<ReferenceLandingAxisConstraint['view'], ReferenceLandingView>
>;
type LandingEstimate = VisualTipObservation &
  VisualLandingObservation & { provisional?: boolean };

/**
 * How much the recorded reference pose is worth. `precise` is a verified
 * landing point; `approximate` is a range the search could not tighten before
 * it ran out of evidence, kept because the sampling seed does not need it.
 */
export type ReferenceQuality = 'precise' | 'approximate';

const AXIS_PROBE_MM = 12;
// Long legs at travel height only need to land near the screen; refine close in.
const COARSE_STEP_MM = 60;
const COARSE_FROM_MM = 40;
const MAX_STEP_MM = 12;
const MAX_STEPS = 30;
const MAX_TRAVEL_MM = 300;
const LANDING_COARSE_STEP_MM = 25;
const PROBE_CENTER_TOLERANCE_MM = 5;
const PROBE_CENTER_MAX_STEPS = 8;
const LANDING_REPEAT_TOLERANCE = 35;
const LANDING_PROBE_MM = 12;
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

function failed(message: string, landing: boolean, detail?: unknown) {
  const details = {
    ...(landing ? { referenceLanding: 'unconfirmed' as const } : {}),
    ...(detail ? { referenceLandingDetail: detail } : {}),
  };
  return new RobotArmError(
    'VISION_UNAVAILABLE',
    message,
    409,
    Object.keys(details).length > 0 ? details : undefined,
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
  kind:
    | 'coarse-approach'
    | 'probe-x'
    | 'probe-y'
    | 'servo'
    | 'landing-probe'
    | 'center-correction';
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
      /** Projected center for coarse travel only, at the measured probe height. */
      coarseApproach?: {
        target: WebPoint;
        canSee(pose: CartesianPose): boolean;
      };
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
    /** Reported once, with the pose the search settled on. */
    onReferenceQuality?(quality: ReferenceQuality): void;
  },
) {
  const { start, canMove, move, onStep, onReferenceQuality } = options;
  const landing = 'observeLanding' in options;
  const { center, centerZone } = landing
    ? {
        center: { x: 500, y: 500 },
        centerZone: REFERENCE_LANDING_CENTER_RADIUS,
      }
    : overheadCenter(options.outline);
  const errorFromCenter = (view: VisualTipObservation) =>
    Math.hypot(center.x - view.tip.x, center.y - view.tip.y);
  const rangeError = (view: LandingEstimate) => {
    /*
     * A fused point reports its covariance and its parallax bound separately:
     * the first shrinks with more evidence, the second does not, so the
     * centring check has to budget for both.
     */
    const measured = view.sigma
      ? 2 * Math.sqrt(Math.max(view.sigma.xx, view.sigma.yy)) +
        (view.biasBound ?? 0)
      : (view.measurementRadius ?? 0);
    return errorFromCenter(view) + (view.predictionRadius ?? measured);
  };
  const centerVerified = (view: LandingEstimate) =>
    rangeError(view) <= centerZone;
  /*
   * The point estimate answers "where", the spread answers "how sure". Only
   * the first one has to be small: folding both into one range made a shallow
   * overhead camera unsatisfiable, because its parallax bound alone exceeds
   * the precise zone. An approximate pose is still a usable seed - the contact
   * search measures the geometry again from its own touches. Keeping the point
   * within the radius also keeps it inside the middle 70% of the page, so the
   * first probe cannot start on an edge.
   */
  const gradeLanding = (
    view: LandingEstimate,
  ): ReferenceQuality | undefined => {
    if (centerVerified(view)) return 'precise';
    const spread = view.sigma
      ? 2 * Math.sqrt(Math.max(view.sigma.xx, view.sigma.yy))
      : (view.measurementRadius ?? 0);
    if (
      errorFromCenter(view) <= REFERENCE_LANDING_APPROXIMATE_RADIUS &&
      spread <= REFERENCE_LANDING_APPROXIMATE_RADIUS
    )
      return 'approximate';
  };
  /*
   * A motion prediction is only useful while its range is small compared with
   * the distance still to travel. A fixed cap would discard the prediction of
   * a search that started a whole screen away, which is exactly when the range
   * is largest and the estimate is needed most.
   */
  const predictionLimit = (point: WebPoint) =>
    Math.max(120, 0.4 * Math.hypot(point.x - center.x, point.y - center.y));
  const isHover = (view: LandingEstimate) =>
    view.hovering && centerVerified(view);
  let pose = start;
  const success = (quality: ReferenceQuality) => {
    onReferenceQuality?.(quality);
    return pose;
  };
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
      prediction.radius > predictionLimit(prediction.point)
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
    const { axes, mappingEpoch, capturedAt, images, tip, sigma } = reading;
    if (images) latestImages = images;
    // A fused point is enough to learn how the landing moves with the robot;
    // the page lines are extra evidence, not a precondition.
    if (!tip && !axes?.length) return;
    if (
      mappingEpoch === undefined ||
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
    history.push({
      pose,
      point: tip,
      sigma,
      radius: reading.measurementRadius,
      axes,
      mappingEpoch,
      capturedAt,
    });
  };
  const landingUnavailable = (reading?: VisualLandingObservation) =>
    failed(
      'The cameras could not estimate where the stylus would land on the selected screen.',
      true,
      reading?.diagnostics,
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
  let travel = 0;
  let stepIndex = 0;
  let firstReading = landing ? await look() : undefined;
  const coarse = landing ? options.coarseApproach : undefined;
  if (coarse && firstReading) {
    const epoch = firstReading.mappingEpoch;
    if (firstReading.recoveryClear === true) remember(firstReading);
    for (let step = 0; step < PROBE_CENTER_MAX_STEPS; step++) {
      const estimate = landingEstimate(firstReading);
      const dx = coarse.target.x - pose.positionMm.x;
      const dy = coarse.target.y - pose.positionMm.y;
      const distance = Math.hypot(dx, dy);
      if (
        distance <= PROBE_CENTER_TOLERANCE_MM ||
        (estimate && gradeLanding(estimate)) ||
        firstReading.recoveryClear !== true ||
        !firstReading.images?.overhead?.tip ||
        !firstReading.images.side?.tip ||
        epoch === undefined
      )
        break;
      const scale = Math.min(1, LANDING_COARSE_STEP_MM / distance);
      const target = [scale, scale / 2, scale / 4]
        .filter((factor) => distance * factor >= 1)
        .map(
          (factor): CartesianPose => ({
            ...start,
            positionMm: {
              ...start.positionMm,
              x: pose.positionMm.x + dx * factor,
              y: pose.positionMm.y + dy * factor,
            },
          }),
        )
        .find((candidate) => coarse.canSee(candidate) && canMove(candidate));
      if (!target) break;
      travel += Math.hypot(
        target.positionMm.x - pose.positionMm.x,
        target.positionMm.y - pose.positionMm.y,
      );
      if (travel > MAX_TRAVEL_MM)
        throw failed(
          'Visual reference search reached the installation travel limit.',
          true,
        );
      const moveStarted = performance.now();
      pose = await move(target, pose);
      const moveMs = performance.now() - moveStarted;
      if (!sameLandingPlane(start, pose)) throw landingUnavailable();
      const observeStarted = performance.now();
      const next = await look();
      if (!next || next.recoveryClear !== true) throw landingUnavailable(next);
      if (next.mappingEpoch !== epoch)
        throw failed(
          'The screen moved during reference positioning. Recheck travel clearance and retry.',
          true,
        );
      firstReading = next;
      remember(next);
      const measured = landingEstimate(next);
      stepIndex += 1;
      if (measured)
        onStep?.({
          index: stepIndex,
          kind: 'coarse-approach',
          moveMs: Math.round(moveMs),
          observeMs: Math.round(performance.now() - observeStarted),
          error: Math.round(errorFromCenter(measured) * 10) / 10,
          rangeError: Math.round(rangeError(measured) * 10) / 10,
          evidence: 'frame',
        });
    }
  }

  const initial = landing
    ? landingEstimate(firstReading)
    : options.initialTip
      ? { tip: options.initialTip, hovering: false }
      : await options.observe();
  if (!initial) throw landingUnavailable();
  let view: LandingEstimate = initial;
  if (landing) remember(initial);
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
  let lastApproach: { from: CartesianPose; epoch?: number } | undefined;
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
    if (landing && kind !== 'landing-probe')
      // The probe only needs the segment just travelled, not a mapping epoch:
      // without one there is still a pose to retreat along.
      lastApproach = view.provisional
        ? undefined
        : { from: pose, epoch: view.mappingEpoch };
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
      // Counted here, not in the callback: an optional call skips its arguments.
      stepIndex += 1;
      onStep?.({
        index: stepIndex,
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
      !reading ||
      reading.recoveryClear !== true
    )
      return false;
    const nearEdge = frameMargin(reading.images) < NEAR_FRAME_EDGE;
    const lostAtEdge = nearEdge && (reading.axes?.length ?? 0) < 2;
    const motion =
      estimateLandingMotion(history, pose, reading.capturedAt) ?? prior;
    const epoch = reading.mappingEpoch;
    // A prediction is only usable against the mapping it was learned on.
    const direction =
      motion && epoch !== undefined && motion.prediction.mappingEpoch === epoch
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
      (approach.epoch !== undefined &&
        reading.mappingEpoch !== undefined &&
        reading.mappingEpoch !== approach.epoch) ||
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
      throw landingUnavailable(reading);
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
  if (await confirm()) return success('precise');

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
  if (await confirm()) return success('precise');
  const alongY = await measureAxis('y');
  if (await confirm()) return success('precise');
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
    /*
     * A range that is still shrinking is not "unknown": spending the probe and
     * giving up would abandon a search that is a couple of steps from arriving.
     */
    const progressing = landing && withoutProgress === 0 && stepIndex > 2;
    const u = center.x - view.tip.x;
    const v = center.y - view.tip.y;
    const motion = landing
      ? estimateLandingMotion(history, pose, view.capturedAt)
      : undefined;
    const fittedStep =
      motion &&
      view.mappingEpoch === motion.prediction.mappingEpoch &&
      motion.prediction.radius <= predictionLimit(motion.prediction.point) &&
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
          if (await confirm()) return success('precise');
          continue;
        }
      }
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return success('precise');
        continue;
      }
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
      throw failed(
        'The estimated landing range still extends outside the center of the selected screen.',
        true,
        view.diagnostics,
      );
    }
    const uncertain =
      (view.provisional && !fittedStep) ||
      (landing &&
        errorFromCenter(view) <= (view.measurementRadius ?? 0) &&
        !centerVerified(view) &&
        !progressing);
    if (uncertain) {
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return success('precise');
        continue;
      }
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
      throw landingUnavailable();
    }
    const x = fittedStep
      ? fittedStep.x
      : (u * alongY.y - v * alongY.x) / determinant;
    const y = fittedStep
      ? fittedStep.y
      : (v * alongX.x - u * alongX.y) / determinant;
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length < 1) {
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
      throw failed(
        'The cameras could not confirm a hover over the selected screen.',
        landing,
      );
    }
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
        if (await confirm()) return success('precise');
        continue;
      }
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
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
      return success('precise');
    const remaining = errorFromCenter(view);
    if (remaining < best - 3) {
      best = remaining;
      withoutProgress = 0;
    } else if (++withoutProgress >= 3) {
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
      if (
        landing &&
        (view.diagnostics?.rejectedBy === 'intersection-angle' ||
          view.diagnostics?.rejectedBy === 'axis-perturbation') &&
        (await takeLandingProbe({ ...view, retryNearby: true }))
      ) {
        if (await confirm()) return success('precise');
        best = errorFromCenter(view);
        withoutProgress = 0;
        continue;
      }
      throw failed(
        'The stylus did not move closer to the selected screen.',
        landing,
      );
    }
  }
  if (landing && gradeLanding(view) === 'approximate')
    return success('approximate');
  throw failed(
    'The cameras could not confirm a hover over the selected screen.',
    landing,
  );
}
