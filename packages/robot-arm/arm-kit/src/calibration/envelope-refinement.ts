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
 * Recompute an envelope's boundaries from measured screen quads, keeping the
 * camera sides the probe measured. The sides are directions on the bench and do
 * not depend on the height the screens were measured at, so only the quads and
 * the fidelity change.
 */
export function refineEnvelopeWithQuads(input: {
  envelope: InstallationEnvelope;
  quads: readonly (readonly ScreenPoint[])[];
  marginMm?: number;
  extensionMm?: number;
  /** The screen group this refinement now covers, for staleness checks. */
  screenIds?: readonly string[];
}): InstallationEnvelope | undefined {
  const marginMm = input.marginMm ?? CAMERA_STANDOFF_MM;
  const extensionMm = input.extensionMm ?? 20;
  const sides = input.envelope.cameras.map(({ role, towardCamera }) => ({
    role,
    towardCamera,
  }));
  if (!sides.length) return;
  const cameraIds: Partial<Record<'overhead' | 'side', string>> = {};
  for (const camera of input.envelope.cameras) {
    if (camera.cameraId) cameraIds[camera.role] = camera.cameraId;
  }
  const boundaries = deriveProbeEnvelope({
    quads: input.quads,
    fits: sides,
    cameraIds,
    marginMm,
    extensionMm,
  });
  if (!boundaries) return;
  return {
    ...input.envelope,
    boundaries: envelopeKeepOuts(boundaries),
    fidelity: 'calibrated',
    derivedAt: new Date().toISOString(),
    ...(input.screenIds && { screenIds: [...input.screenIds] }),
    fingerprint: createHash('sha256')
      .update(
        JSON.stringify({
          quads: input.quads,
          sides: input.envelope.cameras,
          marginMm,
          extensionMm,
        }),
      )
      .digest('hex'),
  };
}
