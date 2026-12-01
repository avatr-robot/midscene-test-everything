import {
  type CameraKeepOut,
  type CartesianPose,
  type InstallationTeaching,
  RobotArmError,
  type ScreenPoint,
  type ToolProfile,
  type Vector3,
} from '../contracts.js';
import { contactPoint, distance, rotate, unit } from '../domain.js';
import type { ApplicationContext } from './context.js';

export const CAMERA_BOUNDARY_EPSILON_MM = 1e-6;

export function taughtCameraBoundary(
  reference: CartesianPose,
  start: CartesianPose,
  end: CartesianPose,
  tool: Pick<ToolProfile, 'offsetMm' | 'contactDirection'>,
): { point: ScreenPoint; normal: ScreenPoint } {
  const r = contactPoint(reference, tool.offsetMm);
  const a = contactPoint(start, tool.offsetMm);
  const b = contactPoint(end, tool.offsetMm);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const separation = Math.hypot(dx, dy);
  if (separation < 20)
    throw new RobotArmError(
      'INVALID_ARGUMENT',
      'Record boundary points A and B at least 20 mm apart in XY',
      409,
    );
  const direction = unit(rotate(reference.orientation, tool.contactDirection));
  if (
    [start, end].some(
      (pose) =>
        distance(
          direction,
          unit(rotate(pose.orientation, tool.contactDirection)),
        ) > 0.005,
    )
  )
    throw new RobotArmError(
      'INVALID_ARGUMENT',
      'Keep the stylus contact direction unchanged',
      409,
    );
  const nx = -dy / separation;
  const ny = dx / separation;
  const referenceSide = (r.x - a.x) * nx + (r.y - a.y) * ny;
  if (Math.abs(referenceSide) < 20)
    throw new RobotArmError(
      'INVALID_ARGUMENT',
      'Keep the reference at least 20 mm from the camera-side boundary line',
      409,
    );
  const sign = referenceSide < 0 ? 1 : -1;
  return {
    point: { x: a.x, y: a.y },
    normal: { x: sign * nx || 0, y: sign * ny || 0 },
  };
}

/** How far the tip is past the strictest keep-out, in millimetres. */
export function boundaryExcessMm(
  tip: Vector3,
  boundaries: readonly CameraKeepOut[],
) {
  return Math.max(
    ...boundaries.map(
      ({ point, normal }) =>
        (tip.x - point.x) * normal.x + (tip.y - point.y) * normal.y,
    ),
  );
}

export function cameraBoundaryExcessMm(
  tip: Vector3,
  teaching: InstallationTeaching,
) {
  return boundaryExcessMm(tip, teachingBoundaries(teaching));
}

/** The half-plane the tip is past, if any; the worst one wins. */
export function dominantBoundary(
  tip: Vector3,
  boundaries: readonly CameraKeepOut[],
): CameraKeepOut | undefined {
  let worst: CameraKeepOut | undefined;
  let worstExcess = Number.NEGATIVE_INFINITY;
  for (const boundary of boundaries) {
    const excess =
      (tip.x - boundary.point.x) * boundary.normal.x +
      (tip.y - boundary.point.y) * boundary.normal.y;
    if (excess > worstExcess) {
      worst = boundary;
      worstExcess = excess;
    }
  }
  return worst;
}

/** Whether this teaching still carries a hand-taught camera-side plane. */
export function hasTaughtBoundary(teaching: InstallationTeaching): boolean {
  return teachingBoundaries(teaching).length > 0;
}

/** The half-planes a teaching enforces; older teachings carry only one. */
export function teachingBoundaries(
  teaching: InstallationTeaching,
): CameraKeepOut[] {
  if (teaching.cameraKeepOuts?.length) return teaching.cameraKeepOuts;
  // A teaching recorded after the probe carries no hand-taught plane: the
  // envelope is the limit, and this returns nothing so the caller cannot
  // mistake "no boundary" for "no limit".
  return teaching.cameraBoundary
    ? [{ ...teaching.cameraBoundary, source: 'taught' as const }]
    : [];
}

/** Every half-plane has to allow the tip; the reference side is allowed. */
export function assertBoundaries(
  pose: CartesianPose,
  boundaries: readonly CameraKeepOut[],
  ctx: Pick<ApplicationContext, 'tool'>,
) {
  // Nothing taught here; whoever calls this owns the "is any limit required"
  // gate, so an empty list must not look like a passing check.
  if (!boundaries.length) return;
  const tip = contactPoint(pose, ctx.tool.offsetMm);
  const excess = boundaryExcessMm(tip, boundaries);
  if (!Number.isFinite(excess) || excess > CAMERA_BOUNDARY_EPSILON_MM)
    throw new RobotArmError(
      'CAMERA_BOUNDARY_EXCEEDED',
      Number.isFinite(excess)
        ? `Target crosses the taught camera-side boundary by ${excess.toFixed(excess < 0.01 ? 6 : 2)} mm`
        : 'Target crosses the taught camera-side boundary',
      409,
      {
        ...(Number.isFinite(excess) && { boundaryExcessMm: excess }),
        targetTipMm: tip,
        cameraBoundary: dominantBoundary(tip, boundaries),
      },
    );
}
/** The reference side of the taught vertical plane is allowed. */
export function assertCameraBoundary(
  pose: CartesianPose,
  teaching: InstallationTeaching,
  ctx: Pick<ApplicationContext, 'tool'>,
) {
  return assertBoundaries(pose, teachingBoundaries(teaching), ctx);
}
