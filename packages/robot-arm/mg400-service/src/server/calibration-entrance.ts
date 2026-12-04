import type { WebPoint } from '@midscene/robotics-shared/assisted-contracts';
import { isConvexQuad } from '@midscene/robotics-shared/camera/vision-geometry';

export interface CalibrationEntranceCandidate {
  id: string;
  edgeIndex: number;
  edge: [WebPoint, WebPoint];
  boundary: WebPoint;
  target: WebPoint;
  distance: number;
}

interface EntranceEdge {
  corners: [WebPoint, WebPoint];
  length: number;
  direction: WebPoint;
  inward: WebPoint;
}

const EPSILON = 1e-9;

function subtract(a: WebPoint, b: WebPoint): WebPoint {
  return { x: a.x - b.x, y: a.y - b.y };
}

function dot(a: WebPoint, b: WebPoint): number {
  return a.x * b.x + a.y * b.y;
}

function offset(point: WebPoint, direction: WebPoint, distance: number) {
  return {
    x: point.x + direction.x * distance,
    y: point.y + direction.y * distance,
  };
}

function insetRange(edge: EntranceEdge, edges: EntranceEdge[], inset: number) {
  const start = offset(edge.corners[0], edge.inward, inset);
  let lower = 0;
  let upper = edge.length;
  for (const other of edges) {
    if (other === edge) continue;
    const slack = dot(subtract(start, other.corners[0]), other.inward) - inset;
    const slope = dot(edge.direction, other.inward);
    if (Math.abs(slope) <= EPSILON) {
      if (slack < -EPSILON) return;
    } else if (slope > 0) {
      lower = Math.max(lower, -slack / slope);
    } else {
      upper = Math.min(upper, -slack / slope);
    }
  }
  if (upper - lower > EPSILON) return { lower, upper };
}

/**
 * Candidate edges facing a tip outside a convex screen, ordered by distance.
 * Points and inset share one coordinate system. Image coordinates give a preview
 * only. A bench projection is needed for distances in millimetres.
 */
export function screenEntranceCandidates(
  tip: WebPoint,
  quad: readonly WebPoint[],
  inset: number,
): CalibrationEntranceCandidate[] {
  if (
    !Number.isFinite(inset) ||
    inset <= 0 ||
    [tip, ...quad].some(
      ({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y),
    ) ||
    !isConvexQuad([...quad])
  )
    return [];

  const center = quad.reduce(
    (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }),
    { x: 0, y: 0 },
  );
  const edges = quad.map((start, index): EntranceEdge => {
    const end = quad[(index + 1) % quad.length];
    const delta = subtract(end, start);
    const length = Math.hypot(delta.x, delta.y);
    const direction = { x: delta.x / length, y: delta.y / length };
    const normal = { x: -direction.y, y: direction.x };
    const inward =
      dot(subtract(center, start), normal) > 0
        ? normal
        : { x: -normal.x, y: -normal.y };
    return { corners: [start, end], length, direction, inward };
  });

  return edges
    .flatMap((edge, edgeIndex): CalibrationEntranceCandidate[] => {
      const fromStart = subtract(tip, edge.corners[0]);
      if (dot(fromStart, edge.inward) > EPSILON) return [];
      const range = insetRange(edge, edges, inset);
      if (!range) return [];
      const along = Math.max(
        range.lower,
        Math.min(range.upper, dot(fromStart, edge.direction)),
      );
      const boundary = offset(edge.corners[0], edge.direction, along);
      return [
        {
          id: `edge-${edgeIndex + 1}`,
          edgeIndex,
          edge: edge.corners,
          boundary,
          target: offset(boundary, edge.inward, inset),
          distance: Math.hypot(tip.x - boundary.x, tip.y - boundary.y),
        },
      ];
    })
    .sort((a, b) => a.distance - b.distance || a.edgeIndex - b.edgeIndex);
}
