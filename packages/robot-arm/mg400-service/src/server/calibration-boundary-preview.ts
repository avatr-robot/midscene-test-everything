import type { ScreenPoint, Vector3 } from '@midscene/arm-kit';
import { projectBoundary } from '@midscene/arm-kit/internal/calibration-server/preview-positions';
import type { CameraProjectionObservation } from '@midscene/arm-kit/internal/calibration/camera-stereo';
import type { CalibrationBatchState } from '@midscene/robotics-shared/assisted-contracts';
import {
  computeHomography,
  isConvexQuad,
} from '@midscene/robotics-shared/camera/vision-geometry';
import type { PostCalibrationBoundaryDiagnostics } from './calibration-boundary-fit.js';

export type BoundaryPreviews = NonNullable<
  CalibrationBatchState['postCalibrationBoundaryPreviews']
>;
type BoundaryView = NonNullable<BoundaryPreviews['overhead']>;
type BoundaryPreviewFrame = Pick<
  BoundaryView,
  'cameraId' | 'width' | 'height'
> & {
  groups: readonly (readonly CameraProjectionObservation[])[];
};
export type BoundaryPreviewFrames = Partial<
  Record<'overhead' | 'side', BoundaryPreviewFrame>
>;

const GEOMETRY_EPSILON_MM = 1e-6;

export interface CalibrationBoundaryPreview {
  gapMm: number;
  marginMm: number;
  point: ScreenPoint;
  normal: ScreenPoint;
}

const project = (point: ScreenPoint, axis: ScreenPoint) =>
  point.x * axis.x + point.y * axis.y;

/** A view overlay between the screens and all independently fitted lens centres. */
export function deriveCalibrationBoundaryPreview(
  screenCorners: readonly ScreenPoint[],
  cameraPositions: readonly ScreenPoint[],
): CalibrationBoundaryPreview | undefined {
  if (
    screenCorners.length < 3 ||
    cameraPositions.length < 2 ||
    [...screenCorners, ...cameraPositions].some(
      ({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y),
    )
  )
    return;

  const result: {
    best?: { normal: ScreenPoint; outer: number; gapMm: number };
  } = {};
  const consider = (x: number, y: number) => {
    const length = Math.hypot(x, y);
    if (!(length > GEOMETRY_EPSILON_MM)) return;
    const normal = { x: x / length, y: y / length };
    const outer = Math.max(...screenCorners.map((p) => project(p, normal)));
    const nearestLens = Math.min(
      ...cameraPositions.map((p) => project(p, normal)),
    );
    const gapMm = nearestLens - outer;
    if (
      Number.isFinite(gapMm) &&
      gapMm > (result.best?.gapMm ?? GEOMETRY_EPSILON_MM)
    )
      result.best = { normal, outer, gapMm };
  };

  // The closest hull features are two vertices, or an edge and a vertex.
  // Consider edge normals from either point set and directions between vertices.
  for (const points of [screenCorners, cameraPositions])
    for (const [index, from] of points.entries())
      for (let i = index + 1; i < points.length; i++) {
        const to = points[i];
        consider(from.y - to.y, to.x - from.x);
        consider(to.y - from.y, from.x - to.x);
      }
  for (const from of screenCorners)
    for (const to of cameraPositions) consider(to.x - from.x, to.y - from.y);

  if (!result.best) return;
  const { normal, outer, gapMm } = result.best;
  const tangent = { x: -normal.y, y: normal.x };
  const extent = screenCorners.map((point) => project(point, tangent));
  const left = Math.min(...extent);
  const right = Math.max(...extent);
  if (!(right - left > GEOMETRY_EPSILON_MM)) return;

  const marginMm = gapMm / 2;
  const line = outer + marginMm;
  const across = left + (right - left) / 2;
  return {
    gapMm,
    marginMm,
    point: {
      x: normal.x * line + tangent.x * across,
      y: normal.y * line + tangent.y * across,
    },
    normal,
  };
}

/** Project display-only lines using paired measured screen corners in each view. */
export function adaptiveBoundaryPreviews(
  views: BoundaryPreviewFrames,
  screenCorners: readonly Vector3[],
  positions: ReadonlyMap<string, readonly Vector3[]>,
  record: PostCalibrationBoundaryDiagnostics,
): BoundaryPreviews | undefined {
  const previews: BoundaryPreviews = {};
  const roles = ['overhead', 'side'] as const;
  const candidates = roles.flatMap((role) => {
    record.cameraFit[role].geometryPreview = undefined;
    const cameraId = views[role]?.cameraId;
    if (!cameraId) return [];
    const line = deriveCalibrationBoundaryPreview(
      screenCorners,
      positions.get(cameraId) ?? [],
    );
    if (!line) return [];
    record.cameraFit[role].geometryPreview = {
      gapMm: line.gapMm,
      marginMm: line.marginMm,
    };
    return [{ ...line, role, cameraId }];
  });
  if (!candidates.length) return;
  for (const view of roles) {
    const frame = views[view];
    if (!frame) continue;
    const { cameraId, width, height, groups } = frame;
    // Prefer the largest visible screen to condition the planar projection.
    const references = groups
      .map((group) => {
        const pixels = group.map(({ pixel }) => ({
          x: (pixel.x * width) / 1000,
          y: (pixel.y * height) / 1000,
        }));
        const area = Math.abs(
          pixels.reduce((sum, p, index) => {
            const q = pixels[(index + 1) % pixels.length];
            return sum + p.x * q.y - p.y * q.x;
          }, 0),
        );
        return { pixels, area, points: group.map(({ tip }) => tip) };
      })
      .filter(({ pixels }) => isConvexQuad(pixels))
      .sort((a, b) => b.area - a.area);
    for (const { pixels, points } of references) {
      try {
        const fit = computeHomography(points, pixels);
        const lines = candidates.flatMap((candidate) => {
          const line = projectBoundary(fit, candidate, points[0], true);
          return line
            ? [
                {
                  ...line,
                  geometryPreview: true as const,
                  marginMm: candidate.marginMm,
                },
              ]
            : [];
        });
        if (!lines.length) continue;
        previews[view] = { cameraId, width, height, lines };
        break;
      } catch {
        // A grazing or degenerate screen can leave this view without a line.
      }
    }
  }
  return Object.keys(previews).length ? previews : undefined;
}
