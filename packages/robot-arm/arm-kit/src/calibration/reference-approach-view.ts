import type { WebPoint } from '../assisted-contracts.js';
import type { CartesianPose } from '../contracts.js';
import {
  REFERENCE_ENTRY_MIN_MARGIN,
  type ReferenceEntryAxes,
  type ReferenceEntryFrame,
} from './reference-entry-projection.js';
import { sameLandingPlane } from './reference-landing-motion.js';

const CAMERAS = ['overhead', 'side'] as const;
const PARTS = ['tip', 'body'] as const;
const APPROACH_VIEW_MARGIN = 55;
const MAX_RECENT_AGE_MS = 90_000;
const MIN_IMAGE_ERROR = 6;

const difference = (a: WebPoint, b: WebPoint) => ({
  x: a.x - b.x,
  y: a.y - b.y,
});
const dot = (a: WebPoint, b: WebPoint) => a.x * b.x + a.y * b.y;
const cross = (a: WebPoint, b: WebPoint) => a.x * b.y - a.y * b.x;
const length = ({ x, y }: WebPoint) => Math.hypot(x, y);
const margin = ({ x, y }: WebPoint) => Math.min(x, y, 1000 - x, 1000 - y);

/** Use two real, recent displacements to bound the projection of a longer move. */
export function referenceApproachViewFits(
  probeFrames: ReferenceEntryAxes,
  history: readonly ReferenceEntryFrame[],
  current: ReferenceEntryFrame,
  target: CartesianPose,
) {
  const [start, afterX, afterY] = probeFrames;
  const compatible = (frame: ReferenceEntryFrame) =>
    frame.epoch === current.epoch && sameLandingPlane(frame.pose, current.pose);
  if (
    !sameLandingPlane(current.pose, target) ||
    !probeFrames.every(compatible) ||
    !(
      start.capturedAt < afterX.capturedAt &&
      afterX.capturedAt < afterY.capturedAt &&
      afterY.capturedAt < current.capturedAt
    )
  )
    return false;

  // Keep distinct stopped poses. The previous image at a repeated stop gives
  // no independent displacement measurement.
  const observed = [current];
  for (let i = history.length - 1; i >= 0 && observed.length < 3; i--) {
    const frame = history[i];
    const later = observed[observed.length - 1];
    if (
      compatible(frame) &&
      frame.capturedAt >= afterY.capturedAt &&
      frame.capturedAt < later.capturedAt &&
      current.capturedAt - frame.capturedAt <= MAX_RECENT_AGE_MS &&
      length(difference(later.pose.positionMm, frame.pose.positionMm)) >= 1
    )
      observed.push(frame);
  }
  if (observed.length < 3) return false;

  const delta = difference(target.positionMm, current.pose.positionMm);
  const distance = length(delta);
  if (!(distance > 0) || !Number.isFinite(distance)) return false;
  const direction = { x: delta.x / distance, y: delta.y / distance };
  const normal = { x: -direction.y, y: direction.x };
  const axisX = difference(afterX.pose.positionMm, start.pose.positionMm);
  const axisY = difference(afterY.pose.positionMm, afterX.pose.positionMm);
  const determinant = cross(axisX, axisY);
  const axesScale = length(axisX) * length(axisY);
  if (!(axesScale >= 1 && Math.abs(determinant) >= 0.5 * axesScale))
    return false;

  // The probe basis accounts for a small sideways component in each observed
  // step. Progress along the proposed direction comes from the actual frames.
  const normalX = cross(normal, axisY) / determinant;
  const normalY = cross(axisX, normal) / determinant;
  const moves = [
    { from: observed[1], to: current },
    { from: observed[2], to: observed[1] },
  ].map(({ from, to }) => {
    const shift = difference(to.pose.positionMm, from.pose.positionMm);
    return {
      from,
      to,
      along: dot(shift, direction),
      across: dot(shift, normal),
      length: length(shift),
    };
  });
  if (moves.some((move) => !(move.along >= 0.8 * move.length))) return false;

  const shortestObservation = Math.min(...moves.map(({ along }) => along));
  return CAMERAS.every((camera) =>
    PARTS.every((part) => {
      const point = current.pixels[camera][part];
      if (!(margin(point) >= APPROACH_VIEW_MARGIN)) return false;
      const shiftX = difference(
        afterX.pixels[camera][part],
        start.pixels[camera][part],
      );
      const shiftY = difference(
        afterY.pixels[camera][part],
        afterX.pixels[camera][part],
      );
      const crossShift = {
        x: normalX * shiftX.x + normalY * shiftY.x,
        y: normalX * shiftX.y + normalY * shiftY.y,
      };
      const [latest, previous] = moves.map(({ from, to, along, across }) => {
        const pixels = difference(
          to.pixels[camera][part],
          from.pixels[camera][part],
        );
        return {
          x: (pixels.x - crossShift.x * across) / along,
          y: (pixels.y - crossShift.y * across) / along,
        };
      });
      const predicted = {
        x: point.x + distance * ((latest.x + previous.x) / 2),
        y: point.y + distance * ((latest.y + previous.y) / 2),
      };
      const error = Math.max(
        MIN_IMAGE_ERROR * Math.max(1, distance / shortestObservation),
        2 * distance * length(difference(latest, previous)),
      );
      // Each signed edge margin and its uncertainty bound vary linearly.
      // The measured start already passes the margin with the image error.
      return margin(predicted) - error >= REFERENCE_ENTRY_MIN_MARGIN;
    }),
  );
}
