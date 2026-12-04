import {
  CAMERA_BOUNDARY_EPSILON_MM,
  boundaryExcessMm,
  cameraBoundaryExcessMm,
  dominantBoundary,
  teachingBoundaries,
} from '../application/teaching-constraints.js';
import type { AutomaticCaptureHost } from '../assisted-contracts.js';
import { RobotArmError, isRobotArmError } from '../contracts.js';
import type {
  CameraKeepOut,
  CartesianPose,
  InstallationTeaching,
  ScreenMotionSettings,
  ToolProfile,
  Vector3,
} from '../contracts.js';
import {
  contactPoint,
  distance,
  flangePose,
  quaternionDistance,
} from '../domain.js';

// Match the 0.5 mm measured arrival tolerance for the start of the route only.
const BOUNDARY_READBACK_NOISE_MM = 0.5;

export interface BatchMotionPreview {
  kind: 'lift' | 'traverse' | 'lower' | 'approach' | 'sample' | 'return';
  status: 'preflight' | 'moving';
  from: Vector3;
  to: Vector3;
}

export type BatchMotionPreviewCallback = (preview?: BatchMotionPreview) => void;

export function reportBatchMotionPreview(
  callback?: BatchMotionPreviewCallback,
  preview?: BatchMotionPreview,
) {
  try {
    callback?.(preview);
  } catch {
    // Preview updates must not interrupt arm motion.
  }
}

export function reportBatchMotionSegment(
  callback: BatchMotionPreviewCallback | undefined,
  kind: BatchMotionPreview['kind'],
  status: BatchMotionPreview['status'],
  from: CartesianPose,
  to: CartesianPose,
  offset: Vector3,
) {
  if (callback)
    reportBatchMotionPreview(callback, {
      kind,
      status,
      from: contactPoint(from, offset),
      to: contactPoint(to, offset),
    });
}

export function sameTravelPose(a: CartesianPose, b: CartesianPose): boolean {
  return (
    distance(a.positionMm, b.positionMm) <= 1e-6 &&
    quaternionDistance(a.orientation, b.orientation) <= 1e-6
  );
}

export function insideTravelSpace(
  tip: Vector3,
  boundaries: readonly CameraKeepOut[],
  minimumTipZMm: number,
) {
  return (
    tip.z >= minimumTipZMm &&
    boundaryExcessMm(tip, boundaries) <= CAMERA_BOUNDARY_EPSILON_MM
  );
}

export function insideTaughtTravelSpace(
  tip: Vector3,
  teaching: InstallationTeaching,
  minimumTipZMm: number,
) {
  return insideTravelSpace(tip, teachingBoundaries(teaching), minimumTipZMm);
}

export async function moveToTaughtPosition(
  host: Required<Pick<AutomaticCaptureHost, 'read' | 'preflight' | 'move'>>,
  teaching: InstallationTeaching | undefined,
  tool: ToolProfile,
  target: CartesianPose,
  motion: Pick<ScreenMotionSettings, 'actionSpeed' | 'actionAcceleration'>,
  minimumTipZMm = Number.NEGATIVE_INFINITY,
  travel?: {
    attemptId: string;
    direction: 'approach' | 'return';
    allowDirect?: boolean;
    onMotionPreview?: BatchMotionPreviewCallback;
  },
) {
  const current = await host.read();
  const from = contactPoint(current, tool.offsetMm);
  const to = contactPoint(target, tool.offsetMm);
  const travelFloor = Math.max(
    teaching ? contactPoint(teaching.referencePose, tool.offsetMm).z : to.z,
    minimumTipZMm,
  );
  const z = Math.max(from.z, to.z, travelFloor);
  const excess = teaching ? cameraBoundaryExcessMm(from, teaching) : 0;
  // With a fixed orientation, both the tip height and its signed distance
  // from the camera plane interpolate linearly over the whole move.
  const direct =
    travel?.allowDirect &&
    teaching?.corridorConfirmed &&
    insideTaughtTravelSpace(from, teaching, travelFloor) &&
    insideTaughtTravelSpace(to, teaching, travelFloor) &&
    quaternionDistance(current.orientation, target.orientation) <= 1e-6;
  if (
    teaching &&
    excess > 0 &&
    excess <= BOUNDARY_READBACK_NOISE_MM + CAMERA_BOUNDARY_EPSILON_MM
  ) {
    // Pull the start back to the boundary the readback actually crossed.
    const boundary = dominantBoundary(from, teachingBoundaries(teaching));
    if (boundary) {
      from.x -= excess * boundary.normal.x;
      from.y -= excess * boundary.normal.y;
    }
  }
  const route = direct
    ? [target]
    : [
        flangePose({ ...from, z }, current.orientation, tool.offsetMm),
        flangePose({ ...to, z }, target.orientation, tool.offsetMm),
        target,
      ];
  const legs = direct
    ? (['direct'] as const)
    : (['lift', 'traverse', 'lower'] as const);
  const options = {
    speed: motion.actionSpeed,
    acceleration: motion.actionAcceleration,
  };
  const needsMove = (from: CartesianPose, pose: CartesianPose, index: number) =>
    !sameTravelPose(from, pose) ||
    // An out-of-bounds readback still needs the corrective lift.
    (index === 0 && excess > CAMERA_BOUNDARY_EPSILON_MM);
  const reportSegment = (
    status: BatchMotionPreview['status'],
    from: CartesianPose,
    index: number,
  ) => {
    const leg = legs[index];
    const kind =
      leg === 'direct' || (leg === 'traverse' && travel?.direction === 'return')
        ? (travel?.direction ?? 'traverse')
        : leg;
    reportBatchMotionSegment(
      travel?.onMotionPreview,
      kind,
      status,
      from,
      route[index],
      tool.offsetMm,
    );
  };
  try {
    if (travel?.onMotionPreview) {
      const first = route.findIndex((pose, index) =>
        needsMove(current, pose, index),
      );
      if (first !== -1) reportSegment('preflight', current, first);
    }
    await host.preflight(route, options);
    let reached = current;
    for (const [index, leg] of legs.entries()) {
      const pose = route[index];
      try {
        if (!needsMove(reached, pose, index)) continue;
        reportSegment('moving', reached, index);
        // A successful move already confirms arrival at this waypoint. Use
        // the requested pose to collapse an identical following waypoint.
        await host.move(pose, {
          ...options,
          referenceTravel: travel && {
            attemptId: travel.attemptId,
            direction: travel.direction,
            leg,
          },
        });
        reached = pose;
      } catch (error) {
        if (!isRobotArmError(error)) throw error;
        throw new RobotArmError(error.code, error.message, error.status, {
          ...error.details,
          taughtPositionLeg: leg,
        });
      }
    }
  } finally {
    reportBatchMotionPreview(travel?.onMotionPreview);
  }
}
