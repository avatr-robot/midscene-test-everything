import {
  applyHomography,
  computeHomography,
  invertHomography,
} from '../camera/vision-geometry.js';
import type { CameraKeepOut, ScreenPoint, Vector3 } from '../contracts.js';

/** Stylus tip centre in one full camera frame, normally on a 0–1000 grid. */
export interface ProbePixel {
  x: number;
  y: number;
}

/** One probe pose: the tip in bench millimetres, seen by either camera. */
export interface ProbeObservation {
  /** Tip in the robot base frame. The whole pattern holds one height. */
  tip: Vector3;
  overhead?: ProbePixel;
  side?: ProbePixel;
}

export type ProbeCameraRole = 'overhead' | 'side';

export function triangleArea(a: ScreenPoint, b: ScreenPoint, c: ScreenPoint) {
  return Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
}

/**
 * What one camera's probe pattern resolved: where the bench plane lands in its
 * image, and which side of the screens the camera stands on.
 */
export interface ProbeCameraFit {
  role: ProbeCameraRole;
  /** Bench XY on the probe plane to the observed image coordinates. */
  homography: number[];
  /** Bench point at which the homography has positive unit depth. */
  reference: ScreenPoint;
  /** Holdout fits used to check the screen projection outside the pattern. */
  validationHomographies: number[][];
  /** Unit bench direction toward the near side of the camera view. */
  towardCamera: ScreenPoint;
  /** RMS residual in the observed image coordinates. */
  residualPx: number;
  samples: number;
  /**
   * Smaller over larger image scale of the plane at the pattern centre. For a
   * camera looking at a plane this is close to the sine of its elevation, so a
   * grazing camera has a small value.
   */
  foreshortening: number;
  /** Height of the probe plane, mm. */
  planeZmm: number;
  /** Longest distance between two probe poses on the bench, mm. */
  spanMm: number;
}

export interface ProbeFitOptions {
  /** A pattern narrower than this cannot be extrapolated to the screens. */
  minSpanMm?: number;
  /** Area of the pattern's bench footprint; a line of poses has no area. */
  minAreaMm2?: number;
  maxResidualPx?: number;
  /** The probe holds one height; a drifting Z is not a plane fit. */
  maxHeightSpreadMm?: number;
}

export const MIN_PROBE_FOOTPRINT_MM2 = 300;

const DEFAULT_OPTIONS: Required<ProbeFitOptions> = {
  minSpanMm: 25,
  minAreaMm2: MIN_PROBE_FOOTPRINT_MM2,
  maxResidualPx: 12,
  maxHeightSpreadMm: 1.5,
};

export const MIN_PROBE_SAMPLES = 5;
export const MIN_PROBE_REUSE_SAMPLES = 4;
const MIN_RELATIVE_DEPTH_CHANGE = 0.01;
const MIN_DIRECTION_AGREEMENT = Math.cos(Math.PI / 6);
const MIN_FORESHORTENING = 0.025;

function unit(vector: ScreenPoint): ScreenPoint | undefined {
  const length = Math.hypot(vector.x, vector.y);
  if (!Number.isFinite(length) || length < 1e-9) return;
  return { x: vector.x / length, y: vector.y / length };
}

function finitePoint<T extends { x: number; y: number }>(
  point: T | undefined,
): point is T {
  return Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
}

/** Area covered by the probe positions. */
export function probeFootprintMm2(points: readonly ScreenPoint[]): number {
  const hull = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: ScreenPoint, a: ScreenPoint, b: ScreenPoint) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const build = (list: ScreenPoint[]) => {
    const stack: ScreenPoint[] = [];
    for (const point of list) {
      while (
        stack.length >= 2 &&
        cross(stack[stack.length - 2], stack[stack.length - 1], point) <= 0
      )
        stack.pop();
      stack.push(point);
    }
    stack.pop();
    return stack;
  };
  const outline = [...build(hull), ...build([...hull].reverse())];
  if (outline.length < 3) return 0;
  let area = 0;
  for (let index = 0; index < outline.length; index += 1) {
    const current = outline[index];
    const next = outline[(index + 1) % outline.length];
    area += current.x * next.y - next.x * current.y;
  }
  return Math.abs(area) / 2;
}

function span(points: readonly ScreenPoint[]): number {
  let longest = 0;
  for (const [index, a] of points.entries()) {
    for (let next = index + 1; next < points.length; next++) {
      const b = points[next];
      longest = Math.max(longest, Math.hypot(a.x - b.x, a.y - b.y));
    }
  }
  return longest;
}

/** Verify the saved optics against new positions and the current screen area. */
export function probeCameraStillMatches(
  fit: ProbeCameraFit,
  observations: readonly ProbeObservation[],
  screens: readonly ScreenPoint[],
  maxScreenErrorMm: number,
): boolean {
  const pairs = observations.flatMap(({ tip, ...views }) => {
    const pixel = views[fit.role];
    return finitePoint(pixel) && finitePoint(tip) ? [{ tip, pixel }] : [];
  });
  const tips = pairs.map(({ tip }) => tip);
  const pixels = pairs.map(({ pixel }) => pixel);
  if (
    pairs.length !== observations.length ||
    pairs.length < MIN_PROBE_REUSE_SAMPLES ||
    span(tips) < DEFAULT_OPTIONS.minSpanMm ||
    probeFootprintMm2(tips) < DEFAULT_OPTIONS.minAreaMm2 ||
    !screens.length
  )
    return false;
  if (
    pairs.length === MIN_PROBE_REUSE_SAMPLES &&
    tips.some(
      (_, index) =>
        probeFootprintMm2(tips.filter((_, other) => index !== other)) <
        DEFAULT_OPTIONS.minAreaMm2 / 4,
    )
  )
    return false;

  const depth = (h: number[], { x, y }: ScreenPoint) =>
    h[6] * x + h[7] * y + h[8];
  const project = (h: number[], point: ScreenPoint, anchor: ScreenPoint) => {
    if (!(depth(h, point) / depth(h, anchor) > 0.1)) return;
    const pixel = applyHomography(h, point);
    return finitePoint(pixel) ? pixel : undefined;
  };
  if (
    pairs.some(({ tip, pixel }) => {
      const projected = project(fit.homography, tip, fit.reference);
      return (
        !projected ||
        Math.hypot(projected.x - pixel.x, projected.y - pixel.y) >
          DEFAULT_OPTIONS.maxResidualPx
      );
    })
  )
    return false;

  try {
    const live = computeHomography(tips, pixels);
    const liveDepth = depth(live, tips[0]);
    const normal = unit({ x: -live[6] / liveDepth, y: -live[7] / liveDepth });
    if (
      !normal ||
      normal.x * fit.towardCamera.x + normal.y * fit.towardCamera.y <
        MIN_DIRECTION_AGREEMENT
    )
      return false;
    const inverse = invertHomography(live);
    return screens.every((point) => {
      const pixel = project(fit.homography, point, fit.reference);
      const actual = pixel && project(inverse, pixel, pixels[0]);
      return (
        !!actual &&
        Math.hypot(actual.x - point.x, actual.y - point.y) <= maxScreenErrorMm
      );
    });
  } catch {
    return false;
  }
}

interface ProbeFitInput {
  role: ProbeCameraRole;
  observations: readonly ProbeObservation[];
  options?: ProbeFitOptions;
}

/**
 * Fit one camera from a probe pattern. The pattern's bench positions are known
 * from the robot and its pixels come from the model's tip observations; the
 * homography's third row is proportional to optical depth. Its downhill
 * direction determines the near side of the view on this plane.
 */
export function fitProbeCamera(
  input: ProbeFitInput,
): ProbeCameraFit | undefined {
  return fitProbeCameraWithValidation(input)?.fit;
}

/** Rank held-out readings that destabilize direction or have large pixel errors. */
export function probeOverheadRefinementCandidates(
  observations: readonly ProbeObservation[],
): {
  observation: ProbeObservation;
  errorPx: number;
  directionChangeDeg?: number;
}[] {
  const result = fitProbeCameraWithValidation(
    {
      role: 'overhead',
      observations,
      options: { maxResidualPx: Number.MAX_VALUE },
    },
    true,
  );
  return (result?.validation ?? [])
    .filter(
      ({ errorPx, directionAgreement }) =>
        directionAgreement < MIN_DIRECTION_AGREEMENT ||
        errorPx > DEFAULT_OPTIONS.maxResidualPx,
    )
    .sort(
      (a, b) =>
        Math.min(a.directionAgreement, MIN_DIRECTION_AGREEMENT) -
          Math.min(b.directionAgreement, MIN_DIRECTION_AGREEMENT) ||
        b.errorPx - a.errorPx,
    )
    .map(({ observation, errorPx, directionAgreement }) => ({
      observation,
      errorPx,
      ...(directionAgreement < MIN_DIRECTION_AGREEMENT && {
        directionChangeDeg:
          (Math.acos(Math.max(-1, directionAgreement)) * 180) / Math.PI,
      }),
    }));
}

function fitProbeCameraWithValidation(
  input: ProbeFitInput,
  collectDirectionDiagnostics = false,
) {
  const options = { ...DEFAULT_OPTIONS, ...input.options };
  const pairs = input.observations.flatMap((observation) => {
    const pixel = observation[input.role];
    if (!finitePoint(pixel) || !finitePoint(observation.tip)) return [];
    return [{ tip: observation.tip, pixel, observation }];
  });
  if (pairs.length < MIN_PROBE_SAMPLES) return;
  const zs = pairs.map(({ tip }) => tip.z);
  const zSpread = Math.max(...zs) - Math.min(...zs);
  if (!(zSpread <= options.maxHeightSpreadMm)) return;
  const tips = pairs.map(({ tip }) => ({ x: tip.x, y: tip.y }));
  const spanMm = span(tips);
  if (!(spanMm >= options.minSpanMm)) return;
  if (probeFootprintMm2(tips) < options.minAreaMm2) return;
  const centre = {
    x: tips.reduce((sum, tip) => sum + tip.x, 0) / tips.length,
    y: tips.reduce((sum, tip) => sum + tip.y, 0) / tips.length,
  };
  const depth = (h: number[], p: ScreenPoint) => h[6] * p.x + h[7] * p.y + h[8];
  const fit = (samples: typeof pairs) => {
    const matrix = computeHomography(
      samples.map(({ tip }) => tip),
      samples.map(({ pixel }) => pixel),
    );
    // The robot origin can sit behind the camera. Orient the fitted depths
    // using the observed poses, and reject fits whose horizon crosses them.
    const atCentre = depth(matrix, centre);
    const h = matrix.map((value) => value / atCentre);
    if (!h.every(Number.isFinite) || tips.some((tip) => !(depth(h, tip) > 0.1)))
      return;
    const direction = { x: -h[6], y: -h[7] };
    const depths = tips.map((tip) => depth(h, tip));
    if (Math.max(...depths) - Math.min(...depths) < MIN_RELATIVE_DEPTH_CHANGE)
      return;
    const towardCamera = unit(direction);
    return towardCamera && { h, towardCamera };
  };
  const errorAt = (h: number[], { tip, pixel }: (typeof pairs)[number]) => {
    const projected = applyHomography(h, tip);
    return Math.hypot(projected.x - pixel.x, projected.y - pixel.y);
  };
  try {
    const full = fit(pairs);
    if (!full) return;
    const { h: homography, towardCamera } = full;
    const residualPx = Math.sqrt(
      pairs.reduce((sum, pair) => sum + errorAt(homography, pair) ** 2, 0) /
        pairs.length,
    );
    if (!(residualPx <= options.maxResidualPx)) return;

    // A four-point fit can absorb a bad reading exactly. Each held-out point
    // must be predictable, and removing it must not change the camera side.
    const validation: {
      observation: ProbeObservation;
      errorPx: number;
      directionAgreement: number;
      homography: number[];
    }[] = [];
    for (const [omitted, pair] of pairs.entries()) {
      const held = fit(pairs.filter((_, index) => index !== omitted));
      if (!held) return;
      const errorPx = errorAt(held.h, pair);
      if (!(errorPx <= options.maxResidualPx)) return;
      const agreement =
        held.towardCamera.x * towardCamera.x +
        held.towardCamera.y * towardCamera.y;
      if (agreement < MIN_DIRECTION_AGREEMENT && !collectDirectionDiagnostics)
        return;
      validation.push({
        observation: pair.observation,
        errorPx,
        directionAgreement: agreement,
        homography: held.h,
      });
    }

    const origin = applyHomography(homography, centre);
    const [a, b, c, d] = [
      homography[0] - origin.x * homography[6],
      homography[1] - origin.x * homography[7],
      homography[3] - origin.y * homography[6],
      homography[4] - origin.y * homography[7],
    ];
    const eigenvalue = (a * a + b * b + c * c + d * d) / 2;
    const determinant = a * d - b * c;
    const largerSquared =
      eigenvalue +
      Math.sqrt(
        Math.max(0, eigenvalue * eigenvalue - determinant * determinant),
      );
    const foreshortening = Math.abs(determinant) / largerSquared;
    if (!(foreshortening >= MIN_FORESHORTENING)) return;
    // An unstable direction can rank rereads, but cannot supply a fit.
    if (
      validation.some(
        ({ directionAgreement }) =>
          directionAgreement < MIN_DIRECTION_AGREEMENT,
      )
    )
      return { fit: undefined, validation };
    return {
      fit: {
        role: input.role,
        homography,
        reference: centre,
        validationHomographies: validation.map(({ homography }) => homography),
        towardCamera,
        residualPx,
        samples: pairs.length,
        foreshortening,
        planeZmm: zs.reduce((sum, z) => sum + z, 0) / zs.length,
        spanMm,
      },
      validation,
    };
  } catch {
    // Degenerate or singular patterns cannot establish a camera side.
    return;
  }
}

/** One derived half-plane, in bench millimetres. */
export interface EnvelopeBoundary {
  role: ProbeCameraRole;
  cameraId?: string;
  /** A point on the boundary line. */
  point: ScreenPoint;
  /** Unit normal pointing at the camera whose side is forbidden. */
  normal: ScreenPoint;
  /** Segment covering the screen group, for drawing. */
  start: ScreenPoint;
  end: ScreenPoint;
  /** Distance from the group's outermost point to this line. */
  offsetMm: number;
}

/** The minimum a boundary needs from a camera: which side it stands on. */
export interface EnvelopeSide {
  role: ProbeCameraRole;
  /** Unit bench direction pointing from the screens towards this camera. */
  towardCamera: ScreenPoint;
}

/**
 * Turn the screen group and the measured camera sides into one half-plane per
 * camera. Each camera gets its own boundary: nothing here assumes the two
 * cameras sit on opposite sides, and two cameras on the same side simply
 * produce two close half-planes.
 */
export function deriveProbeEnvelope(input: {
  quads: readonly (readonly ScreenPoint[])[];
  fits: readonly EnvelopeSide[];
  cameraIds?: Partial<Record<ProbeCameraRole, string>>;
  /** Standoff from the screen group's edge. */
  marginMm?: number;
  /** Extra length beyond the group at both ends of the line. */
  extensionMm?: number;
  /** Extra standoff, for example while the screen height is still unknown. */
  extraMm?: number;
}): EnvelopeBoundary[] | undefined {
  const points = input.quads.flat();
  if (
    points.length < 3 ||
    points.some((point) => !finitePoint(point)) ||
    !input.fits.length
  )
    return;
  const margin = input.marginMm ?? 15;
  const extension = input.extensionMm ?? 20;
  const offset = margin + (input.extraMm ?? 0);
  if (
    !(
      Number.isFinite(offset) &&
      offset > 0 &&
      Number.isFinite(extension) &&
      extension >= 0
    )
  )
    return;
  const boundaries: EnvelopeBoundary[] = [];
  for (const fit of input.fits) {
    const normal = unit(fit.towardCamera);
    if (!normal) return;
    const perp = { x: -normal.y, y: normal.x };
    let outer = Number.NEGATIVE_INFINITY;
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    for (const point of points) {
      const along = point.x * normal.x + point.y * normal.y;
      const across = point.x * perp.x + point.y * perp.y;
      outer = Math.max(outer, along);
      left = Math.min(left, across);
      right = Math.max(right, across);
    }
    const line = outer + offset;
    const at = (along: number, across: number): ScreenPoint => ({
      x: normal.x * along + perp.x * across,
      y: normal.y * along + perp.y * across,
    });
    boundaries.push({
      role: fit.role,
      ...(input.cameraIds?.[fit.role]
        ? { cameraId: input.cameraIds[fit.role] }
        : {}),
      point: at(line, (left + right) / 2),
      normal: { x: normal.x, y: normal.y },
      start: at(line, left - extension),
      end: at(line, right + extension),
      offsetMm: offset,
    });
  }
  return boundaries.sort(
    (left, right) =>
      Number(right.role === 'overhead') - Number(left.role === 'overhead'),
  );
}

/** The half-planes as stored keep-outs. */
export function envelopeKeepOuts(
  boundaries: readonly EnvelopeBoundary[],
): CameraKeepOut[] {
  return boundaries.map((boundary) => ({
    ...(boundary.cameraId ? { cameraId: boundary.cameraId } : {}),
    point: { ...boundary.point },
    normal: { ...boundary.normal },
    source: 'derived-probe',
  }));
}

/** True when the tip stays on the allowed side of every boundary. */
export function insideEnvelope(
  tip: ScreenPoint,
  boundaries: readonly EnvelopeBoundary[],
  toleranceMm = 0,
): boolean {
  return boundaries.every(
    (boundary) =>
      (tip.x - boundary.point.x) * boundary.normal.x +
        (tip.y - boundary.point.y) * boundary.normal.y <=
      toleranceMm,
  );
}

/**
 * Relative probe poses around the start, in millimetres: five poses on a circle
 * of diameter `spanMm`. A cross or square-plus-centre pattern puts three poses
 * on one line, which makes holding one pose out degenerate — exactly what the
 * cross-check needs to avoid. No three points of a pentagon are collinear. A
 * turned pattern gives the fit a second baseline when the first attempt reads
 * poorly.
 */
export function probePattern(
  spanMm: number,
  rotationRad = 0,
): { dx: number; dy: number }[] {
  const radius = spanMm / 2;
  return Array.from({ length: 5 }, (_, index) => {
    const angle = rotationRad + (index * 2 * Math.PI) / 5;
    return { dx: radius * Math.cos(angle), dy: radius * Math.sin(angle) };
  });
}
