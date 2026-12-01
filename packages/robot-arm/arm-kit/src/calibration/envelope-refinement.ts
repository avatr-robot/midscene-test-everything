import { createHash } from 'node:crypto';
import type { InstallationEnvelope, ScreenPoint } from '../contracts.js';
import { deriveProbeEnvelope, envelopeKeepOuts } from './camera-envelope.js';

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
  const marginMm = input.marginMm ?? 15;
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
