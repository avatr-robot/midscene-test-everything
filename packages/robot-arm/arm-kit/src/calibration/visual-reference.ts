import {
  REFERENCE_LANDING_APPROXIMATE_RADIUS,
  REFERENCE_LANDING_CENTER_RADIUS,
  type ReferenceLandingAxisConstraint,
  type ReferenceLandingPrediction,
  type ReferenceLandingView,
  type WebPoint,
} from '../assisted-contracts.js';
import {
  type CartesianPose,
  RobotArmError,
  isRobotArmError,
} from '../contracts.js';
import { referenceApproachViewFits } from './reference-approach-view.js';
import {
  type ReferenceEntryCheck,
  type ReferenceEntryFrame,
  type ReferenceEntryTrackingHint,
  type VisualEntryProjection,
  checkReferenceEntryMotion,
  referenceEntryFrameMargins,
  referenceEntryPixels,
  referenceEntryTrackingHint,
} from './reference-entry-projection.js';
import {
  type ReferenceLandingSample,
  axesSupportLanding,
  estimateLandingMotion,
  sameLandingPlane,
} from './reference-landing-motion.js';
import { quadCenter } from './screen-position.js';

export type {
  ReferenceEntryTrackingHint,
  VisualEntryProjection,
} from './reference-entry-projection.js';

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
  mappingUpgradeFromEpoch?: number;
  predictionRadius?: number;
  measurementRadius?: number;
  degraded?: boolean;
  /** Page-space covariance of a fused estimate, in page units squared. */
  sigma?: { xx: number; yy: number; xy: number };
  /** Uncompensated hover parallax folded into the estimate, in page units. */
  biasBound?: number;
  evidence?: 'tip' | 'tip+axis' | 'axes';
  axes?: readonly ReferenceLandingAxisConstraint[];
  images?: LandingImages;
  recoveryClear?: boolean;
  /** Fresh local geometry used only to steer a single intermediate step. */
  localTracking?: true;
  localTrackingValidUntil?: number;
  viewUnclear?: boolean;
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
export interface ReferenceLocalTrackingHint {
  hints: Record<
    ReferenceLandingAxisConstraint['view'],
    { tip: WebPoint; shaft: WebPoint }
  >;
  maxStepMm?: number;
}
interface LocalTrackingCandidate {
  hint: ReferenceLocalTrackingHint;
  prediction: ReferenceLandingPrediction;
  previousAt: number;
}
type LandingProjection = Record<
  ReferenceLandingAxisConstraint['view'],
  WebPoint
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
const LANDING_FALLBACK_STEP_MM = 25;
const PROBE_CENTER_TOLERANCE_MM = 5;
const PROBE_CENTER_MAX_STEPS = 8;
const LANDING_REPEAT_TOLERANCE = 35;
const LANDING_PROBE_MM = 12;
const LANDING_CENTER_CORRECTION_MM = 6;
const NEAR_FRAME_EDGE = 55;
const ENTRY_SHORT_STEP_MM = 3;
const ENTRY_INSET = 100;
const MIN_ADAPTIVE_GAIN_MM = 2;

export interface ScreenEntryAdvice {
  preferredEdge?: number;
  blockedEdges?: readonly number[];
  onEntry?: (entry: { edgeIndex: number; target: WebPoint }) => void;
}

const distancesFromEdges = ({ x, y }: WebPoint) => [y, 1000 - x, 1000 - y, x];

function entryWaypoint(tip: WebPoint, advice: ScreenEntryAdvice) {
  const distances = distancesFromEdges(tip);
  if (distances.every((distance) => distance >= 0)) return;
  const { preferredEdge, blockedEdges = [] } = advice;
  const margin = (blockedEdges.length ? 2 : 1) * ENTRY_INSET;
  const alongEdge = (coordinate: number) =>
    Math.max(margin, Math.min(1000 - margin, coordinate));
  const candidates = [
    { x: alongEdge(tip.x), y: ENTRY_INSET },
    { x: 1000 - ENTRY_INSET, y: alongEdge(tip.y) },
    { x: alongEdge(tip.x), y: 1000 - ENTRY_INSET },
    { x: ENTRY_INSET, y: alongEdge(tip.y) },
  ];
  const crossesBlockedEdge = (point: WebPoint) => {
    const endDistances = distancesFromEdges(point);
    const crossings = distances.map((distance, edge) =>
      distance < 0 ? -distance / (endDistances[edge] - distance) : -1,
    );
    // When starting beyond a corner, the last crossed line is the entry edge.
    const entry = Math.max(...crossings);
    return blockedEdges.some((edge) => crossings[edge] >= entry - 0.001);
  };
  const nearest = candidates
    .map((point, edge) => ({
      point,
      edge,
      distance: Math.hypot(point.x - tip.x, point.y - tip.y),
    }))
    .filter(
      ({ point, edge }) =>
        distances[edge] < 0 &&
        !blockedEdges.includes(edge) &&
        !crossesBlockedEdge(point),
    )
    .sort(
      (a, b) =>
        Number(b.edge === preferredEdge) - Number(a.edge === preferredEdge) ||
        a.distance - b.distance,
    )
    .at(0);
  if (!nearest)
    throw failed(
      'The cameras reported an obstruction at the available screen entry. Verify the approach and retry.',
      true,
    );
  return { edgeIndex: nearest.edge, target: nearest.point };
}

function insideEntryInset({ x, y }: WebPoint) {
  const margin = ENTRY_INSET / 2;
  return Math.min(x, y, 1000 - x, 1000 - y) >= margin;
}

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
    ...visibleShaftPoints(images).map(({ point }) => pointFrameMargin(point)),
  );
}

function pointFrameMargin({ x, y }: WebPoint) {
  return Math.min(x, y, 1000 - x, 1000 - y);
}

function localTrackingFresh({
  localTrackingValidUntil,
}: VisualLandingObservation) {
  return (
    localTrackingValidUntil !== undefined &&
    Number.isFinite(localTrackingValidUntil) &&
    Date.now() < localTrackingValidUntil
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
  /** The observation after the move, including any model fallback. */
  observeMs: number;
  /** Remaining distance to the centre in normalized image or page units. */
  error: number;
  rangeError?: number;
  evidence?: 'frame' | 'motion' | 'local';
  distanceMm?: number;
  adaptiveStage?: 'entry' | 'center';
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
        project?(pose: CartesianPose): LandingProjection | undefined;
      };
      /** Select a temporary page-space waypoint before the center on a screen-external start. */
      screenEntry?: ScreenEntryAdvice;
      /** Request an optional current-frame observation in the mid-servo loop. */
      localReferenceTracking?: boolean;
      /** Fresh dual-camera estimate of where the stylus reaches the page. */
      observeLanding(check: {
        detail: boolean;
        confirmHover: boolean;
        prediction?: ReferenceLandingPrediction;
        focus?: LandingImages;
        localTracking?: ReferenceLocalTrackingHint;
        entryTracking?: ReferenceEntryTrackingHint;
      }): Promise<VisualLandingObservation | undefined>;
    };

type VisualReferenceOptions = VisualReferenceTracking & {
  start: CartesianPose;
  canMove(pose: CartesianPose): boolean;
  /** Use the existing coarse travel limit when a longer same-height step is verified. */
  adaptiveApproach?: boolean;
  move(
    pose: CartesianPose,
    from: CartesianPose,
    beforeSubmit?: () => void,
    adaptive?: true,
  ): Promise<CartesianPose>;
  /** Called once per iteration so a slow search can be read off one run. */
  onStep?(step: VisualReferenceStep): void;
  /** Reports counterfactual screen-external moves and the actual short move. */
  onEntryProjection?(projection: VisualEntryProjection): void;
  /** Reported once, with the pose the search settled on. */
  onReferenceQuality?(quality: ReferenceQuality): void;
};

interface SearchBudget {
  travel: number;
  stepIndex: number;
  servoSteps: number;
  probeUsed: boolean;
  centerCorrectionUsed: boolean;
  frameRecheckUsed: boolean;
}

class LandingMappingUpgrade extends Error {
  constructor(
    readonly pose: CartesianPose,
    readonly reading: VisualLandingObservation,
  ) {
    super('The side camera obtained a complete screen mapping.');
  }
}

function mappingChanged() {
  return failed(
    'The screen mapping could not be confirmed. Recheck the screen position and retry.',
    true,
  );
}

/** Estimate only the local direction and scale of XY motion at the safe height. */
export async function findVisualReference(options: VisualReferenceOptions) {
  const budget: SearchBudget = {
    travel: 0,
    stepIndex: 0,
    servoSteps: 0,
    probeUsed: false,
    centerCorrectionUsed: false,
    frameRecheckUsed: false,
  };
  try {
    return await searchReference(options, budget);
  } catch (error) {
    if (
      !(error instanceof LandingMappingUpgrade) ||
      !('observeLanding' in options)
    )
      throw error;
    // Recheck the upgraded map with the arm stationary and without a prior
    // prediction or a crop carried over from the previous geometry.
    const fresh = await options.observeLanding({
      detail: true,
      confirmHover: false,
    });
    const first = error.reading;
    if (
      !fresh?.tip ||
      !first.tip ||
      fresh.recoveryClear !== true ||
      fresh.predictionRadius !== undefined ||
      fresh.mappingEpoch !== first.mappingEpoch ||
      fresh.mappingUpgradeFromEpoch !== first.mappingUpgradeFromEpoch ||
      fresh.capturedAt === undefined ||
      first.capturedAt === undefined ||
      !(fresh.capturedAt > first.capturedAt) ||
      Math.hypot(fresh.tip.x - first.tip.x, fresh.tip.y - first.tip.y) >
        LANDING_REPEAT_TOLERANCE
    )
      throw mappingChanged();
    return searchReference(options, budget, {
      pose: error.pose,
      reading: fresh,
    });
  }
}

async function searchReference(
  options: VisualReferenceOptions,
  budget: SearchBudget,
  resume?: { pose: CartesianPose; reading: VisualLandingObservation },
) {
  const { start, canMove, move, onStep, onReferenceQuality } = options;
  const initialStepIndex = budget.stepIndex;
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
    !view.localTracking && rangeError(view) <= centerZone;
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
    if (view.localTracking) return;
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
  let entryTarget: WebPoint | undefined;
  let entryEdge: number | undefined;
  const objective = () => entryTarget ?? center;
  const remainingDistance = (view: VisualTipObservation) => {
    const point = objective();
    return Math.hypot(point.x - view.tip.x, point.y - view.tip.y);
  };
  let pose = resume?.pose ?? start;
  const success = (quality: ReferenceQuality) => {
    onReferenceQuality?.(quality);
    return pose;
  };
  const history: ReferenceLandingSample[] = [];
  const approachFrames: ReferenceEntryFrame[] = [];
  const modelAnchors = new Set<number>();
  let prior: ReturnType<typeof estimateLandingMotion>;
  let latestImages: LandingImages | undefined;
  const readLanding = (
    detail: boolean,
    confirmHover: boolean,
    focus = latestImages,
    tracking?: LocalTrackingCandidate,
    entryTracking?: ReferenceEntryTrackingHint,
  ) => {
    if (!landing) return;
    const prediction = prior?.prediction;
    return options.observeLanding({
      detail,
      confirmHover,
      ...(prediction && { prediction }),
      ...(detail && focus && { focus }),
      ...(tracking && { localTracking: tracking.hint }),
      ...(entryTracking && { entryTracking }),
    });
  };
  const provisional = (
    reading?: VisualLandingObservation,
  ): LandingEstimate | undefined => {
    if (
      !prior ||
      !reading?.axes ||
      reading.localTracking ||
      reading.capturedAt === undefined
    )
      return;
    if (reading.viewUnclear && reading.recoveryClear !== true) return;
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
      (remainingDistance(view) > prediction.radius + 10 &&
        prior.toward(objective()))
    )
      return view;
  };
  const look = async (
    tracking?: LocalTrackingCandidate,
    entryTracking?: ReferenceEntryTrackingHint,
  ): Promise<VisualLandingObservation | undefined> => {
    if (!landing) return (options.observeTip ?? options.observe)();
    let standard = await readLanding(
      false,
      false,
      latestImages,
      tracking,
      entryTracking,
    );
    if (standard?.localTracking) {
      if (
        tracking &&
        standard.tip &&
        !standard.viewUnclear &&
        !!standard.images?.overhead?.tip &&
        !!standard.images?.overhead?.shaft &&
        !!standard.images?.side?.tip &&
        !!standard.images?.side?.shaft &&
        standard.mappingEpoch === tracking.prediction.mappingEpoch &&
        standard.capturedAt !== undefined &&
        standard.capturedAt > tracking.previousAt &&
        localTrackingFresh(standard) &&
        standard.axes?.length === 2 &&
        standard.axes[0].view !== standard.axes[1].view &&
        axesSupportLanding(standard.axes, tracking.prediction) &&
        standard.measurementRadius !== undefined &&
        Number.isFinite(standard.measurementRadius) &&
        standard.measurementRadius > 0 &&
        frameMargin(standard.images) >= NEAR_FRAME_EDGE &&
        errorFromCenter({ tip: standard.tip, hovering: false }) >
          REFERENCE_LANDING_APPROXIMATE_RADIUS + standard.measurementRadius &&
        Math.hypot(
          standard.tip.x - tracking.prediction.point.x,
          standard.tip.y - tracking.prediction.point.y,
        ) <= tracking.prediction.radius
      )
        return standard;
      // An invalid steering-only response is never used as a model reading.
      standard = await readLanding(false, false);
      if (standard?.localTracking) return;
    }
    if (
      standard?.tip ||
      (standard?.axes?.length === 2 && provisional(standard))
    )
      return standard;
    const detail = await readLanding(
      true,
      false,
      standard?.images ?? latestImages,
    );
    return detail?.localTracking ? standard : (detail ?? standard);
  };
  const landingEstimate = (
    reading?: VisualLandingObservation,
  ): LandingEstimate | undefined =>
    reading?.tip
      ? {
          ...reading,
          tip: reading.tip,
          ...(reading.localTracking && {
            hovering: false,
            recoveryClear: undefined,
            retryNearby: undefined,
            provisional: true,
          }),
        }
      : undefined;
  const modelClear = (reading: VisualLandingObservation) =>
    !reading.localTracking &&
    !reading.viewUnclear &&
    reading.recoveryClear === true &&
    reading.predictionRadius === undefined &&
    !!reading.tip &&
    !!reading.images?.overhead?.tip &&
    !!reading.images?.overhead?.shaft &&
    !!reading.images?.side?.tip &&
    !!reading.images?.side?.shaft;
  const entryFrame = (
    stopped: CartesianPose,
    reading: VisualLandingObservation,
  ): ReferenceEntryFrame | undefined => {
    if (
      reading.degraded ||
      !modelClear(reading) ||
      reading.mappingEpoch === undefined ||
      reading.capturedAt === undefined ||
      !Number.isFinite(reading.capturedAt) ||
      !reading.images
    )
      return;
    const pixels = referenceEntryPixels(reading.images);
    if (pixels)
      return {
        pose: stopped,
        epoch: reading.mappingEpoch,
        capturedAt: reading.capturedAt,
        pixels,
      };
  };
  const remember = (reading?: VisualLandingObservation) => {
    if (!reading || reading.localTracking) return;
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
    if (history.at(-1)?.mappingEpoch !== mappingEpoch) {
      history.length = 0;
      modelAnchors.clear();
      approachFrames.length = 0;
    }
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
    if (tip && !reading.degraded && modelClear(reading)) {
      modelAnchors.add(capturedAt);
      if (options.adaptiveApproach) {
        const frame = entryFrame(pose, reading);
        if (frame) approachFrames.push(frame);
      }
    }
  };
  const landingUnavailable = (reading?: VisualLandingObservation) =>
    failed(
      'The cameras could not estimate where the stylus would land on the selected screen.',
      true,
      reading?.diagnostics,
    );
  const checkMapping = (
    reading?: VisualLandingObservation,
    epoch = history.at(-1)?.mappingEpoch,
  ) => {
    if (
      epoch !== undefined &&
      reading?.mappingEpoch !== undefined &&
      reading.mappingEpoch !== epoch
    ) {
      if (
        !resume &&
        reading.mappingUpgradeFromEpoch === epoch &&
        reading.recoveryClear === true &&
        reading.tip &&
        reading.predictionRadius === undefined &&
        sameLandingPlane(start, pose)
      )
        throw new LandingMappingUpgrade(pose, reading);
      throw mappingChanged();
    }
  };
  let firstReading = resume?.reading ?? (landing ? await look() : undefined);
  const coarse = landing ? options.coarseApproach : undefined;
  if (coarse && firstReading && !resume) {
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
      const scale = Math.min(1, LANDING_FALLBACK_STEP_MM / distance);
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
      budget.travel += Math.hypot(
        target.positionMm.x - pose.positionMm.x,
        target.positionMm.y - pose.positionMm.y,
      );
      if (budget.travel > MAX_TRAVEL_MM)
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
      checkMapping(next, epoch);
      if (!next || next.recoveryClear !== true) throw landingUnavailable(next);
      if (next.mappingEpoch !== epoch) throw mappingChanged();
      firstReading = next;
      remember(next);
      const measured = landingEstimate(next);
      budget.stepIndex += 1;
      if (measured)
        onStep?.({
          index: budget.stepIndex,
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
  if (landing && options.screenEntry) {
    const entry = entryWaypoint(initial.tip, options.screenEntry);
    if (entry) {
      entryTarget = entry.target;
      entryEdge = entry.edgeIndex;
      try {
        options.screenEntry.onEntry?.({
          ...entry,
          target: { ...entry.target },
        });
      } catch {
        // Preview callbacks are optional and must not affect positioning.
      }
    }
  }
  let view: LandingEstimate = initial;
  if (landing) remember(initial);
  const cameraMotion: Partial<
    Record<
      'x' | 'y',
      Partial<Record<ReferenceLandingAxisConstraint['view'], WebPoint>>
    >
  > = {};
  const cameraMotionEpochs: Partial<Record<'x' | 'y', number>> = {};
  const localTrackingCandidate = (
    from: CartesianPose,
    kind: VisualReferenceStep['kind'],
  ): LocalTrackingCandidate | undefined => {
    const epoch = view.mappingEpoch;
    const previousAt = view.capturedAt;
    if (
      !landing ||
      !options.localReferenceTracking ||
      kind !== 'servo' ||
      budget.servoSteps >= MAX_STEPS ||
      entryTarget ||
      view.provisional ||
      view.degraded ||
      !modelClear(view) ||
      epoch === undefined ||
      previousAt === undefined ||
      cameraMotionEpochs.x !== epoch ||
      cameraMotionEpochs.y !== epoch ||
      !sameLandingPlane(from, pose) ||
      frameMargin(view.images) < NEAR_FRAME_EDGE
    )
      return;
    const dx = pose.positionMm.x - from.positionMm.x;
    const dy = pose.positionMm.y - from.positionMm.y;
    const distance = Math.hypot(dx, dy);
    if (!(distance >= 1 && distance <= MAX_STEP_MM)) return;

    // Fit the steering hint using only independent, model-reviewed samples.
    const motion = estimateLandingMotion(
      history.filter(({ capturedAt }) => modelAnchors.has(capturedAt)),
      pose,
      previousAt,
    );
    if (!motion || !motion.toward(center)) return;
    const { prediction } = motion;
    const previousPrediction = prior?.prediction;
    if (
      !previousPrediction ||
      previousPrediction.mappingEpoch !== epoch ||
      prediction.mappingEpoch !== epoch ||
      prediction.radius > predictionLimit(prediction.point) ||
      Math.hypot(
        prediction.point.x - previousPrediction.point.x,
        prediction.point.y - previousPrediction.point.y,
      ) > Math.min(prediction.radius, previousPrediction.radius) ||
      Math.hypot(
        prediction.point.x - center.x,
        prediction.point.y - center.y,
      ) <=
        REFERENCE_LANDING_APPROXIMATE_RADIUS + prediction.radius
    )
      return;
    const predictImage = (camera: ReferenceLandingAxisConstraint['view']) => {
      const image = view.images?.[camera];
      const alongX = cameraMotion.x?.[camera];
      const alongY = cameraMotion.y?.[camera];
      if (!image?.tip || !image.shaft || !alongX || !alongY) return;
      const x = dx * alongX.x + dy * alongY.x;
      const y = dx * alongX.y + dy * alongY.y;
      const shift = (point: WebPoint) => ({ x: point.x + x, y: point.y + y });
      const hint = { tip: shift(image.tip), shaft: shift(image.shaft) };
      if (
        pointFrameMargin(hint.tip) >= NEAR_FRAME_EDGE &&
        pointFrameMargin(hint.shaft) >= 0
      )
        return hint;
    };
    const overhead = predictImage('overhead');
    const side = predictImage('side');
    if (!overhead || !side || frameMargin({ overhead, side }) < NEAR_FRAME_EDGE)
      return;
    return {
      hint: { hints: { overhead, side }, maxStepMm: MAX_STEP_MM },
      prediction,
      previousAt,
    };
  };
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
  let lastApproach:
    | {
        from: CartesianPose;
        epoch?: number;
        clearAt?: number;
      }
    | undefined;
  const lostViewOnApproach = (reading?: VisualLandingObservation) =>
    reading?.viewUnclear === true &&
    lastApproach?.epoch !== undefined &&
    reading.mappingEpoch === lastApproach.epoch &&
    lastApproach.clearAt !== undefined &&
    reading.capturedAt !== undefined &&
    reading.capturedAt > lastApproach.clearAt &&
    !!reading.images?.overhead?.tip &&
    !!reading.images.side?.tip &&
    frameMargin(reading.images) < NEAR_FRAME_EDGE;
  const destination = (x: number, y: number): CartesianPose => ({
    ...start,
    positionMm: {
      ...start.positionMm,
      x: pose.positionMm.x + x,
      y: pose.positionMm.y + y,
    },
  });
  const expiredLocalFrame = new RobotArmError(
    'VISION_UNAVAILABLE',
    'The local reference frames expired before the robot could move.',
    409,
  );
  const moveAndObserve = async (
    target: CartesianPose,
    kind: VisualReferenceStep['kind'],
    freshAfterRetreat?: { epoch: number; capturedAt: number },
    entryTracking?: (
      settled: CartesianPose,
    ) => ReferenceEntryTrackingHint | undefined,
    adaptiveStage?: VisualReferenceStep['adaptiveStage'],
  ) => {
    const from = pose;
    const travelled = Math.hypot(
      target.positionMm.x - from.positionMm.x,
      target.positionMm.y - from.positionMm.y,
    );
    if (budget.travel + travelled > MAX_TRAVEL_MM || !canMove(target))
      throw failed(
        'Visual reference search reached the installation travel limit.',
        landing,
      );
    const moveStarted = performance.now();
    const tracked = view.localTracking ? view : undefined;
    const checkLocalFrame = tracked
      ? () => {
          if (!localTrackingFresh(tracked)) throw expiredLocalFrame;
        }
      : undefined;
    checkLocalFrame?.();
    pose = await move(
      target,
      from,
      checkLocalFrame,
      adaptiveStage ? true : undefined,
    );
    budget.travel += travelled;
    if (landing && kind !== 'landing-probe')
      // The probe only needs the segment just travelled, not a mapping epoch:
      // without one there is still a pose to retreat along.
      lastApproach = view.provisional
        ? undefined
        : {
            from,
            epoch: view.mappingEpoch,
            clearAt:
              view.recoveryClear === true && view.predictionRadius === undefined
                ? view.capturedAt
                : undefined,
          };
    const moveMs = performance.now() - moveStarted;
    if (landing && !sameLandingPlane(start, pose)) throw landingUnavailable();
    prior =
      landing && !freshAfterRetreat
        ? estimateLandingMotion(history, pose)
        : undefined;
    const observeStarted = performance.now();
    let shadowEntryHint: ReferenceEntryTrackingHint | undefined;
    try {
      shadowEntryHint = entryTracking?.(pose);
    } catch {
      // Entry diagnostics cannot interrupt the ordinary model observation.
    }
    let reading = await look(
      freshAfterRetreat || adaptiveStage
        ? undefined
        : localTrackingCandidate(from, kind),
      shadowEntryHint,
    );
    checkMapping(reading);
    if (
      kind !== 'landing-probe' &&
      !budget.frameRecheckUsed &&
      reading?.capturedAt !== undefined &&
      lostViewOnApproach(reading) &&
      reading.recoveryClear !== true
    ) {
      // Another frame can resolve a momentary loss of visibility without
      // moving. Until the scene is confirmed clear, only observation is allowed.
      budget.frameRecheckUsed = true;
      prior = undefined;
      const rechecked = await readLanding(true, false, reading.images);
      checkMapping(rechecked);
      if (
        rechecked?.capturedAt !== undefined &&
        rechecked.capturedAt > reading.capturedAt &&
        rechecked.mappingEpoch === reading.mappingEpoch
      )
        reading = rechecked;
    }
    let estimate = landingEstimate(reading) ?? provisional(reading);
    if (
      freshAfterRetreat &&
      (!estimate ||
        estimate.provisional ||
        estimate.predictionRadius !== undefined ||
        estimate.recoveryClear !== true ||
        estimate.mappingEpoch !== freshAfterRetreat.epoch ||
        estimate.capturedAt === undefined ||
        !(estimate.capturedAt > freshAfterRetreat.capturedAt))
    )
      estimate = undefined;
    if (landing && (!freshAfterRetreat || estimate)) remember(reading);
    if (estimate) {
      view = estimate;
      // Counted here, not in the callback: an optional call skips its arguments.
      budget.stepIndex += 1;
      onStep?.({
        index: budget.stepIndex,
        kind,
        distanceMm:
          Math.round(
            100 *
              Math.hypot(
                pose.positionMm.x - from.positionMm.x,
                pose.positionMm.y - from.positionMm.y,
              ),
          ) / 100,
        adaptiveStage,
        moveMs: Math.round(moveMs),
        observeMs: Math.round(performance.now() - observeStarted),
        error: Math.round(errorFromCenter(estimate) * 10) / 10,
        rangeError: landing
          ? Math.round(rangeError(estimate) * 10) / 10
          : undefined,
        evidence: estimate.localTracking
          ? 'local'
          : landing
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
      budget.probeUsed ||
      !sameLandingPlane(start, pose) ||
      !reading ||
      reading.recoveryClear !== true
    )
      return false;
    const nearEdge = frameMargin(reading.images) < NEAR_FRAME_EDGE;
    const unclearAtEdge = lostViewOnApproach(reading);
    if (reading.viewUnclear && !unclearAtEdge) return false;
    const lostAtEdge =
      nearEdge && (unclearAtEdge || (reading.axes?.length ?? 0) < 2);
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
      if (target && budget.travel + LANDING_PROBE_MM <= MAX_TRAVEL_MM) {
        budget.probeUsed = true;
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
    if (budget.travel + distance * fraction > MAX_TRAVEL_MM || !canMove(target))
      return false;
    budget.probeUsed = true;
    const freshAfterRetreat =
      unclearAtEdge &&
      reading.mappingEpoch !== undefined &&
      reading.capturedAt !== undefined
        ? { epoch: reading.mappingEpoch, capturedAt: reading.capturedAt }
        : undefined;
    return Boolean(
      (await moveAndObserve(target, 'landing-probe', freshAfterRetreat))
        .estimate,
    );
  };
  const advance = async (
    target: CartesianPose,
    kind: VisualReferenceStep['kind'],
    entryTracking?: (
      settled: CartesianPose,
    ) => ReferenceEntryTrackingHint | undefined,
    adaptiveStage?: VisualReferenceStep['adaptiveStage'],
  ) => {
    const { reading, estimate } = await moveAndObserve(
      target,
      kind,
      undefined,
      entryTracking,
      adaptiveStage,
    );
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
      !next.localTracking &&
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
    const before = { pose, view, tip: view.tip, images: view.images };
    const atFrameEdge = landing && frameMargin(view.images) < NEAR_FRAME_EDGE;
    const size = landing ? (atFrameEdge ? 3 : 6) : AXIS_PROBE_MM;
    const candidates = [size, -size]
      .map((step) =>
        destination(axis === 'x' ? step : 0, axis === 'y' ? step : 0),
      )
      .filter(canMove);
    const project = coarse?.project;
    const currentProjection = atFrameEdge ? project?.(pose) : undefined;
    if (
      project &&
      currentProjection &&
      (['overhead', 'side'] as const).every((camera) => {
        const tip = view.images?.[camera]?.tip;
        const projected = currentProjection[camera];
        return (
          tip &&
          Math.hypot(tip.x - projected.x, tip.y - projected.y) < NEAR_FRAME_EDGE
        );
      })
    ) {
      const points = visibleShaftPoints(view.images);
      const margin = (target: CartesianPose) => {
        const next = project(target);
        if (!next) return Number.NEGATIVE_INFINITY;
        return Math.min(
          ...points.map(({ camera, point }) =>
            pointFrameMargin({
              x: point.x + next[camera].x - currentProjection[camera].x,
              y: point.y + next[camera].y - currentProjection[camera].y,
            }),
          ),
        );
      };
      if (
        candidates.length === 2 &&
        margin(candidates[1]) > margin(candidates[0])
      )
        candidates.reverse();
    }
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
      if (
        !before.view.degraded &&
        !view.degraded &&
        modelClear(before.view) &&
        modelClear(view) &&
        before.view.mappingEpoch === view.mappingEpoch
      )
        cameraMotionEpochs[axis] = view.mappingEpoch;
    }
    return { x: dx / shiftMm, y: dy / shiftMm };
  };
  const entryStart =
    options.adaptiveApproach || (options.onEntryProjection && entryTarget)
      ? entryFrame(pose, view)
      : undefined;
  const alongX = await measureAxis('x');
  const entryAfterX = entryStart && entryFrame(pose, view);
  if (await confirm()) return success('precise');
  const alongY = await measureAxis('y');
  const entryAfterY = entryAfterX && entryFrame(pose, view);
  const entryAxes =
    entryStart && entryAfterX && entryAfterY
      ? ([entryStart, entryAfterX, entryAfterY] as const)
      : undefined;
  let entryValidation: ReferenceEntryCheck | undefined;
  if (await confirm()) return success('precise');
  const determinant = alongX.x * alongY.y - alongX.y * alongY.x;
  const scale = Math.hypot(alongX.x, alongX.y) * Math.hypot(alongY.x, alongY.y);
  if (Math.abs(determinant) < scale * 0.3)
    throw failed(
      'The cameras could not distinguish the robot X and Y directions.',
      landing,
    );

  const projectEntry = (
    before: ReferenceEntryFrame | undefined,
    requestedPose: CartesianPose,
    delta: WebPoint,
    length: number,
  ): VisualEntryProjection => {
    const projection: VisualEntryProjection = {
      index: budget.stepIndex + 1,
      mode: 'shadow',
      reason: 'missing-observation',
      from: pose,
      mappingEpoch: before?.epoch,
      capturedAt: before?.capturedAt,
      requestedPose,
    };
    if (!before || !entryTarget || entryEdge === undefined) return projection;
    const confirmedHistory = history.filter(({ capturedAt }) =>
      modelAnchors.has(capturedAt),
    );
    projection.reason = 'unverified-motion';
    if (!entryAxes || !entryValidation || confirmedHistory.length < 4)
      return projection;

    const edge = entryEdge;
    const aim = entryTarget;
    const currentDistance = Math.hypot(view.tip.x - aim.x, view.tip.y - aim.y);
    let result = projection;
    for (const distance of [9, 6]) {
      const at = (fraction: number) =>
        destination(
          (delta.x * distance * fraction) / length,
          (delta.y * distance * fraction) / length,
        );
      const target = at(1);
      if (
        budget.travel + distance > MAX_TRAVEL_MM ||
        ![0.25, 0.5, 0.75, 1].every((fraction) => canMove(at(fraction)))
      ) {
        result = { ...projection, reason: 'route-limit' };
        continue;
      }
      const frame = referenceEntryFrameMargins(
        entryAxes,
        before,
        target,
        entryValidation,
        NEAR_FRAME_EDGE,
      );
      if (!frame) return projection;
      const { allowed, ...margins } = frame;
      if (!allowed) {
        result = { ...projection, ...margins, reason: 'frame-margin' };
        continue;
      }
      const motion = estimateLandingMotion(
        confirmedHistory,
        target,
        before.capturedAt,
      );
      if (
        !motion ||
        motion.prediction.mappingEpoch !== before.epoch ||
        !motion.toward(aim)
      )
        continue;
      const { point, radius } = motion.prediction;
      // Keep any hypothetical acceleration outside the chosen entrance.
      // Crossing it still uses the ordinary model-reviewed short steps.
      if (
        radius > predictionLimit(point) ||
        distancesFromEdges(point)[edge] + radius >= 0 ||
        Math.hypot(point.x - aim.x, point.y - aim.y) + radius >= currentDistance
      ) {
        result = { ...projection, ...margins, reason: 'entry-overshoot' };
        continue;
      }
      return {
        ...projection,
        ...margins,
        reason: 'candidate',
        proposedDistanceMm: distance,
        proposedPose: target,
      };
    }
    return result;
  };

  const longerApproach = (aim: WebPoint, usualDistance: number) => {
    if (
      !options.adaptiveApproach ||
      !entryAxes ||
      !landing ||
      !sameLandingPlane(start, pose) ||
      frameMargin(view.images) < NEAR_FRAME_EDGE ||
      (!entryTarget && errorFromCenter(view) <= centerZone)
    )
      return;
    const current = approachFrames.at(-1);
    const capturedAt = view.capturedAt;
    if (!current || current.capturedAt !== capturedAt) return;
    const anchors = history.filter((sample) =>
      modelAnchors.has(sample.capturedAt),
    );
    const fit = estimateLandingMotion(anchors, pose, capturedAt);
    const direction = fit?.toward(aim);
    if (
      !fit ||
      !direction ||
      fit.independentFitCount < 2 ||
      fit.prediction.mappingEpoch !== current.epoch ||
      fit.prediction.radius > predictionLimit(fit.prediction.point) ||
      view.axes?.length !== 2 ||
      view.axes[0].view === view.axes[1].view ||
      !axesSupportLanding(view.axes, fit.prediction) ||
      Math.hypot(
        fit.prediction.point.x - view.tip.x,
        fit.prediction.point.y - view.tip.y,
      ) > fit.prediction.radius
    )
      return;

    const { point: startPoint, radius: startRadius } = fit.prediction;
    const length = Math.hypot(direction.x, direction.y);
    const longest = Math.min(length, MAX_TRAVEL_MM - budget.travel);
    const extra = longest - usualDistance;
    if (!(extra >= MIN_ADAPTIVE_GAIN_MM)) return;
    const stage = entryTarget ? 'entry' : 'center';
    const edge = entryTarget ? entryEdge : undefined;
    if (stage === 'entry' && edge === undefined) return;
    const previous = distancesFromEdges(startPoint);
    const distanceToAim = Math.hypot(view.tip.x - aim.x, view.tip.y - aim.y);
    for (const portion of [1, 0.75, 0.5, 0.25]) {
      const distance = usualDistance + extra * portion;
      if (
        distance < usualDistance + MIN_ADAPTIVE_GAIN_MM ||
        budget.travel + distance > MAX_TRAVEL_MM
      )
        continue;
      const at = (fraction: number) =>
        destination(
          (direction.x * distance * fraction) / length,
          (direction.y * distance * fraction) / length,
        );
      const target = at(1);
      const targetFit = estimateLandingMotion(anchors, target, capturedAt);
      if (!targetFit || targetFit.independentFitCount < 2) continue;
      const projected = targetFit.prediction;
      const projectedError = Math.hypot(
        projected.point.x - aim.x,
        projected.point.y - aim.y,
      );
      if (
        projected.mappingEpoch !== current.epoch ||
        projected.radius > predictionLimit(projected.point) ||
        projectedError + projected.radius >= distanceToAim
      )
        continue;
      // Close to the center, land with enough certainty to request hover
      // confirmation. Otherwise stay in the ordinary approach region.
      if (
        stage === 'center' &&
        projectedError - projected.radius <= centerZone &&
        projectedError + projected.radius > centerZone
      )
        continue;
      const next = distancesFromEdges(projected.point);
      const radius = Math.max(startRadius, projected.radius);
      // The uncertainty tube can cross only the chosen entry edge. Interior
      // moves must keep the tube inside all four edges of the selected screen.
      if (
        !previous.every(
          (value, index) =>
            index === edge || Math.min(value, next[index]) >= radius,
        )
      )
        continue;
      if (edge !== undefined) {
        const depth = next[edge];
        const outside = depth + radius <= 0;
        const insideEntrance =
          depth - radius >= 0 && depth + radius <= 2 * ENTRY_INSET;
        if (!(depth > previous[edge] && (outside || insideEntrance))) continue;
      }
      if (
        ![0.25, 0.5, 0.75, 1].every((fraction) => canMove(at(fraction))) ||
        !referenceApproachViewFits(entryAxes, approachFrames, current, target)
      )
        continue;
      return { target, stage } as const;
    }
  };

  const reviewTrackedView = async () => {
    const reading = await look();
    checkMapping(reading);
    const estimate = landingEstimate(reading);
    if (!estimate || !modelClear(estimate)) throw landingUnavailable(reading);
    remember(reading);
    view = estimate;
  };
  let best = remainingDistance(view);
  let withoutProgress = 0;
  const coarseStep = landing ? LANDING_FALLBACK_STEP_MM : COARSE_STEP_MM;
  while (budget.servoSteps < MAX_STEPS) {
    budget.servoSteps++;
    if (entryTarget && !view.provisional && insideEntryInset(view.tip)) {
      entryTarget = undefined;
      best = remainingDistance(view);
      withoutProgress = 0;
    }
    /*
     * A range that is still shrinking is not "unknown": spending the probe and
     * giving up would abandon a search that is a couple of steps from arriving.
     */
    const progressing =
      landing &&
      withoutProgress === 0 &&
      budget.stepIndex - initialStepIndex > 2;
    const aim = objective();
    const u = aim.x - view.tip.x;
    const v = aim.y - view.tip.y;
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
      motion.toward(aim);
    if (view.localTracking && !fittedStep) {
      await reviewTrackedView();
      if (await confirm()) return success('precise');
      continue;
    }
    const uncertainty = view.predictionRadius ?? view.measurementRadius ?? 0;
    if (
      landing &&
      !entryTarget &&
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
        !budget.centerCorrectionUsed &&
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
          budget.centerCorrectionUsed = true;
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
        remainingDistance(view) <= (view.measurementRadius ?? 0) &&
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
      if (view.localTracking) {
        await reviewTrackedView();
        if (await confirm()) return success('precise');
        continue;
      }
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
        ? Math.min(usualFactor, ENTRY_SHORT_STEP_MM / length)
        : view.localTracking
          ? Math.min(usualFactor, MAX_STEP_MM / length)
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
      if (view.localTracking) {
        await reviewTrackedView();
        if (await confirm()) return success('precise');
        continue;
      }
      if (await takeLandingProbe({ ...view, retryNearby: true })) {
        if (await confirm()) return success('precise');
        continue;
      }
      if (landing && gradeLanding(view) === 'approximate')
        return success('approximate');
      throw landingUnavailable();
    }
    const requestedPose = destination(
      x * factor * moveScale,
      y * factor * moveScale,
    );
    const commandDistance = length * factor * moveScale;
    let adaptive = longerApproach(aim, commandDistance);
    const reportEntry =
      options.onEntryProjection &&
      entryTarget &&
      !view.localTracking &&
      frameMargin(view.images) < NEAR_FRAME_EDGE
        ? options.onEntryProjection
        : undefined;
    const before = reportEntry ? entryFrame(pose, view) : undefined;
    let projection: VisualEntryProjection | undefined;
    if (reportEntry) {
      try {
        projection = projectEntry(before, requestedPose, { x, y }, length);
      } catch {
        projection = {
          index: budget.stepIndex + 1,
          mode: 'shadow',
          reason: 'projection-error',
          from: pose,
          requestedPose,
        };
      }
    }
    const publishEntry = (value: VisualEntryProjection) => {
      try {
        reportEntry?.(value);
      } catch {
        // Diagnostics cannot affect the reference search.
      }
    };
    let trackingHintOffered: true | undefined;
    const verifiedEntry = entryValidation;
    const entryTracking =
      before &&
      entryAxes &&
      verifiedEntry &&
      entryEdge !== undefined &&
      distancesFromEdges(view.tip)[entryEdge] < 0 &&
      commandDistance <= ENTRY_SHORT_STEP_MM + 1e-6 &&
      modelAnchors.size >= 4
        ? (settled: CartesianPose) => {
            const hint = referenceEntryTrackingHint(
              entryAxes,
              before,
              settled,
              verifiedEntry,
            );
            if (hint) trackingHintOffered = true;
            return hint;
          }
        : undefined;
    try {
      if (adaptive) {
        try {
          await advance(adaptive.target, 'servo', undefined, adaptive.stage);
        } catch (error) {
          if (
            !isRobotArmError(error) ||
            error.details?.referenceAdaptivePreflightRejected !== true
          )
            throw error;
          adaptive = undefined;
        }
      }
      if (!adaptive) await advance(requestedPose, 'servo', entryTracking);
    } catch (error) {
      if (projection)
        publishEntry({
          ...projection,
          trackingHintOffered,
          actualOutcome: 'interrupted',
        });
      if (error !== expiredLocalFrame) throw error;
      budget.servoSteps--;
      await reviewTrackedView();
      if (await confirm()) return success('precise');
      continue;
    }
    if (reportEntry && projection) {
      const after = entryFrame(pose, view);
      entryValidation =
        entryAxes &&
        before &&
        after &&
        Math.hypot(
          pose.positionMm.x - requestedPose.positionMm.x,
          pose.positionMm.y - requestedPose.positionMm.y,
        ) <= 0.5
          ? checkReferenceEntryMotion(entryAxes, before, after)
          : undefined;
      publishEntry({
        ...projection,
        actualOutcome: 'observed',
        settledPose: pose,
        validation: entryValidation,
        trackingHintOffered,
      });
    }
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
    // Only a model observation can extend the verified progress checkpoint.
    if (view.localTracking) continue;
    const remaining = remainingDistance(view);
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
        best = remainingDistance(view);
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
