import { createHash } from 'node:crypto';
import type {
  CalibrationProfile,
  InstallationEnvelope,
  ScreenPoint,
  ScreenProfile,
} from '../contracts.js';
import { deriveProbeEnvelope, envelopeKeepOuts } from './camera-envelope.js';
import { calibrationQuad } from './screen-position.js';

const CAMERA_STANDOFF_MM = 15;

/** Re-anchor the limits needed by this attempt to its measured glass. */
export function verificationBoundariesForScreen(input: {
  envelope: InstallationEnvelope;
  screenId: string;
  geometry: Pick<CalibrationProfile, 'origin' | 'xAxis' | 'yAxis'> &
    Pick<ScreenProfile, 'physicalWidthMm' | 'physicalHeightMm'>;
}) {
  const { envelope, screenId, geometry } = input;
  if (
    envelope.fidelity !== 'probe' ||
    !envelope.screenIds?.includes(screenId) ||
    !envelope.screenIds.every((id) => envelope.screenMappingFingerprints?.[id])
  )
    return;
  const quad = calibrationQuad(geometry, geometry);
  if (
    !quad ||
    quad.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))
  )
    return;
  let changed = false;
  const boundaries = envelope.boundaries.map((boundary) => {
    const { point, normal } = boundary;
    const distance = Math.max(
      ...quad.map(
        ({ x, y }) => (x - point.x) * normal.x + (y - point.y) * normal.y,
      ),
    );
    const shift = distance + CAMERA_STANDOFF_MM;
    if (shift <= 0) return boundary;
    changed = true;
    return {
      ...boundary,
      point: { x: point.x + shift * normal.x, y: point.y + shift * normal.y },
    };
  });
  return changed ? boundaries : undefined;
}

/**
 * Re-anchor the boundaries to the measured screen group. Use lens positions
 * for a camera when its full fit and all holdouts agree on the forbidden side.
 */
export function refineEnvelopeWithQuads(input: {
  envelope: InstallationEnvelope;
  quads: readonly (readonly ScreenPoint[])[];
  /** Lens XY by camera ID. The full fit comes before independent holdouts. */
  cameraPositions?: ReadonlyMap<string, readonly ScreenPoint[]>;
  marginMm?: number;
  extensionMm?: number;
  /** The screen group this refinement now covers, for staleness checks. */
  screenIds?: readonly string[];
}): InstallationEnvelope | undefined {
  const marginMm = input.marginMm ?? CAMERA_STANDOFF_MM;
  const extensionMm = input.extensionMm ?? 20;
  const points = input.quads.flat();
  if (points.length < 3 || !input.envelope.cameras.length) return;
  const centre = {
    x: points.reduce((sum, { x }) => sum + x, 0) / points.length,
    y: points.reduce((sum, { y }) => sum + y, 0) / points.length,
  };
  const cameras: InstallationEnvelope['cameras'] = [];
  const overheadBoundaries: InstallationEnvelope['boundaries'] = [];
  const sideBoundaries: InstallationEnvelope['boundaries'] = [];
  for (const camera of input.envelope.cameras) {
    const { cameraId, role } = camera;
    const { boundaryLensPositions, ...probeEvidence } = camera;
    const positions =
      (cameraId ? input.cameraPositions?.get(cameraId) : undefined) ??
      boundaryLensPositions;
    const lens = Array.isArray(positions) ? positions[0] : undefined;
    const deriveBoundary = (towardCamera: ScreenPoint) =>
      deriveProbeEnvelope({
        quads: input.quads,
        fits: [{ role, towardCamera }],
        cameraIds: cameraId ? { [role]: cameraId } : undefined,
        marginMm,
        extensionMm,
      })?.[0];
    const candidate =
      lens && deriveBoundary({ x: lens.x - centre.x, y: lens.y - centre.y });
    const acceptedPositions =
      candidate &&
      Array.isArray(positions) &&
      positions.length > 1 &&
      positions.every((position) => {
        if (!position) return false;
        const distance =
          (position.x - candidate.point.x) * candidate.normal.x +
          (position.y - candidate.point.y) * candidate.normal.y;
        return Number.isFinite(distance) && distance > 0;
      })
        ? positions
        : undefined;
    const boundary = acceptedPositions
      ? candidate
      : deriveBoundary(camera.towardCamera);
    if (!boundary) return;
    cameras.push({
      ...probeEvidence,
      ...(acceptedPositions && {
        boundaryLensPositions: acceptedPositions.map(({ x, y }) => ({ x, y })),
      }),
    });
    const [keepOut] = envelopeKeepOuts([boundary]);
    const target = role === 'overhead' ? overheadBoundaries : sideBoundaries;
    target.push(
      acceptedPositions
        ? { ...keepOut, source: 'derived-camera-position' }
        : keepOut,
    );
  }
  const boundaries = [...overheadBoundaries, ...sideBoundaries];
  const screenIds = input.screenIds ?? input.envelope.screenIds;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        quads: input.quads,
        sides: cameras,
        ...(cameras.some(
          ({ boundaryLensPositions }) => boundaryLensPositions,
        ) && {
          boundaries,
          screenIds,
        }),
        marginMm,
        extensionMm,
      }),
    )
    .digest('hex');
  return {
    ...input.envelope,
    boundaries,
    cameras,
    fidelity: 'calibrated',
    derivedAt:
      input.envelope.fidelity === 'calibrated' &&
      input.envelope.fingerprint === fingerprint
        ? input.envelope.derivedAt
        : new Date().toISOString(),
    ...(input.screenIds && { screenIds: [...input.screenIds] }),
    fingerprint,
  };
}
