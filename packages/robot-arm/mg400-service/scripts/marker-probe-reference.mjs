const roles = ['overhead', 'side'];
// Controller XY readback and height tolerance used by the probe, in mm.
const poseTolerance = 0.5;
const finite = Number.isFinite;
const xy = (p) => p && finite(p.x) && finite(p.y);
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const cross = (a, b, c) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const imagePoint = (p) =>
  xy(p) && p.x >= 0 && p.x <= 1000 && p.y >= 0 && p.y <= 1000;
const nonempty = (value) => typeof value === 'string' && value.length > 0;

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

function measuredHull(points) {
  const ordered = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const unique = ordered.filter(
    (p, i) => !i || p.x !== ordered[i - 1].x || p.y !== ordered[i - 1].y,
  );
  if (unique.length < 3) return unique;
  const chain = (points) => {
    const result = [];
    for (const p of points) {
      while (result.length >= 2 && cross(result.at(-2), result.at(-1), p) <= 0)
        result.pop();
      result.push(p);
    }
    return result.slice(0, -1);
  };
  return [...chain(unique), ...chain(unique.reverse())];
}

function coverageOf(targets, hull, measured) {
  const covered = targets.filter(
    (p) =>
      hull.length >= 3 &&
      hull.every((a, i) => {
        const b = hull[(i + 1) % hull.length];
        return cross(a, b, p) >= -1e-8 * distance(a, b);
      }),
  ).length;
  const gaps = targets.map((p) =>
    measured.reduce(
      (min, q) => Math.min(min, distance(p, q)),
      Number.POSITIVE_INFINITY,
    ),
  );
  return {
    total: targets.length,
    insideReferenceHull: covered,
    maxNearestReferenceMm: gaps.length ? Math.max(...gaps) : null,
  };
}

function validMatrix(h) {
  if (!Array.isArray(h) || h.length !== 9 || !h.every(finite)) return false;
  const scale = Math.max(...h.map(Math.abs));
  if (!scale) return false;
  const [a, b, c, d, e, f, g, r, s] = h.map((n) => n / scale);
  return a * (e * s - f * r) - b * (d * s - f * g) + c * (d * r - e * g) !== 0;
}

function project(h, p, forward) {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  // Forward fits are normalized to positive unit depth at their anchors.
  if (!finite(w) || (forward ? w <= 0.1 : w === 0)) return;
  const q = {
    x: (h[0] * p.x + h[1] * p.y + h[2]) / w,
    y: (h[3] * p.x + h[4] * p.y + h[5]) / w,
  };
  if (xy(q)) return q;
}

function cameraErrors(camera, role, observations) {
  requireEvidence(
    validMatrix(camera?.homography) && validMatrix(camera?.inverse),
    'invalid-candidate-projection',
  );
  const bench = [];
  const image = [];
  const unprojectable = [];
  observations.forEach((o, i) => {
    const pixel = project(camera.homography, o.tip, true);
    const point = project(camera.inverse, o[role], false);
    if (!pixel || !point) {
      unprojectable.push(i);
      return;
    }
    const mm = distance(point, o.tip);
    const image1000 = distance(pixel, o[role]);
    requireEvidence(
      finite(mm) && finite(image1000),
      'non-finite-projection-error',
    );
    bench.push(mm);
    image.push(image1000);
  });
  const stats = (errors) =>
    errors.length
      ? {
          rms: errors.reduce(
            (norm, v) => Math.hypot(norm, v / Math.sqrt(errors.length)),
            0,
          ),
          max: errors.reduce((max, v) => Math.max(max, v), 0),
        }
      : null;
  return {
    measured: bench.length,
    unprojectable,
    benchMm: stats(bench),
    image1000: stats(image),
  };
}

function lineFor(lines, role) {
  requireEvidence(
    Array.isArray(lines) && lines.length === 2,
    'expected-two-boundaries',
  );
  const found = lines.filter((line) => line?.role === role);
  const b = found[0];
  requireEvidence(
    found.length === 1 &&
      xy(b?.point) &&
      xy(b.normal) &&
      Math.abs(Math.hypot(b.normal.x, b.normal.y) - 1) <= 1e-6,
    'invalid-boundary-role-point-or-unit-normal',
  );
  return b;
}

function lineErrors(test, ref, points) {
  const signed = (p, line) =>
    (p.x - line.point.x) * line.normal.x + (p.y - line.point.y) * line.normal.y;
  return points.reduce(
    (out, p) => {
      const delta = signed(p, ref) - signed(p, test);
      requireEvidence(finite(delta), 'non-finite-boundary-error');
      out.maxAbsoluteMm = Math.max(out.maxAbsoluteMm, Math.abs(delta));
      out.maxOverrunMm = Math.max(out.maxOverrunMm, delta);
      return out;
    },
    { maxAbsoluteMm: 0, maxOverrunMm: 0 },
  );
}

/** Offline measurement only. Positive overrun means the candidate permits more travel. */
export function compareMarkerReference(shadow, reference) {
  const evidence = shadow?.evidence;
  const candidate = evidence?.candidate;
  if (!reference || !candidate)
    return {
      status: 'unavailable',
      reason: !reference
        ? 'missing-independent-reference'
        : 'missing-shadow-candidate',
    };
  try {
    requireEvidence(
      nonempty(shadow.attemptId) && reference.attemptId === shadow.attemptId,
      'attempt-id-mismatch',
    );
    requireEvidence(
      reference.probeRunId === undefined ||
        (nonempty(reference.probeRunId) &&
          reference.probeRunId === shadow.probeRunId),
      'probe-run-id-mismatch',
    );
    requireEvidence(
      nonempty(evidence.initial?.contextKey) &&
        reference.contextKey === evidence.initial.contextKey,
      'context-key-mismatch',
    );
    const { observations, planeZmm } = reference;
    const anchors = evidence.anchors;
    const held = evidence.holdouts ?? [];
    requireEvidence(
      Array.isArray(anchors) && anchors.length === 3 && Array.isArray(held),
      'missing-probe-pose-binding',
    );
    const original = [
      ...anchors.map((a) => a?.sample?.tip),
      ...held.map((h) => h?.reading?.sample?.tip),
    ];
    requireEvidence(
      finite(planeZmm) &&
        original.every(
          (p) =>
            xy(p) && finite(p.z) && Math.abs(p.z - planeZmm) <= poseTolerance,
        ),
      'probe-plane-height-mismatch',
    );
    requireEvidence(Array.isArray(observations), 'invalid-observations');
    if (!observations.length)
      return { status: 'unavailable', reason: 'no-independent-observations' };
    for (const [i, o] of observations.entries()) {
      requireEvidence(
        xy(o?.tip) &&
          finite(o.tip.z) &&
          Math.abs(o.tip.z - planeZmm) <= poseTolerance &&
          Math.abs(o.tip.z - original[0].z) <= poseTolerance &&
          roles.every((role) => imagePoint(o[role])),
        `invalid-observation-${i}`,
      );
      requireEvidence(
        original.every((p) => distance(p, o.tip) > poseTolerance),
        `reused-probe-pose-${i}`,
      );
      requireEvidence(
        observations
          .slice(0, i)
          .every((other) => distance(other.tip, o.tip) > poseTolerance),
        `duplicate-reference-pose-${i}`,
      );
    }
    requireEvidence(
      Array.isArray(candidate.quads) &&
        candidate.quads.length &&
        candidate.quads.every(
          (q) => Array.isArray(q) && q.length === 4 && q.every(xy),
        ),
      'invalid-candidate-screen-corners',
    );
    const work = evidence.workAreaCorners ?? [];
    requireEvidence(Array.isArray(work) && work.every(xy), 'invalid-work-area');
    const measured = observations.map((o) => o.tip);
    const hull = measuredHull(measured);
    const screen = candidate.quads.flat();
    const coverage = {
      screenCorners: coverageOf(screen, hull, measured),
      workAreaCorners: coverageOf(work, hull, measured),
      gaps: [],
    };
    if (hull.length < 3)
      coverage.gaps.push('fewer-than-three-noncollinear-reference-poses');
    if (coverage.screenCorners.insideReferenceHull < screen.length)
      coverage.gaps.push('screen-corners-outside-reference-hull');
    if (!work.length) coverage.gaps.push('missing-work-area');
    else if (coverage.workAreaCorners.insideReferenceHull < work.length)
      coverage.gaps.push('work-area-outside-reference-hull');
    if (reference.boundaries === undefined)
      coverage.gaps.push('missing-independent-boundaries');
    const cameras = {};
    const boundaries = {};
    for (const role of roles) {
      cameras[role] = cameraErrors(
        candidate.cameras?.[role],
        role,
        observations,
      );
      if (cameras[role].unprojectable.length)
        coverage.gaps.push(`${role}-unprojectable-observations`);
      const test = lineFor(candidate.boundaries, role);
      if (reference.boundaries === undefined) continue;
      const ref = lineFor(reference.boundaries, role);
      boundaries[role] = {
        measured: lineErrors(test, ref, measured),
        screenAndWorkArea: lineErrors(test, ref, [...screen, ...work]),
      };
    }
    return {
      status: 'compared',
      observationCount: observations.length,
      cameras,
      coverage,
      ...(reference.boundaries !== undefined && { boundaries }),
    };
  } catch (error) {
    return { status: 'invalid', reason: error.message };
  }
}
