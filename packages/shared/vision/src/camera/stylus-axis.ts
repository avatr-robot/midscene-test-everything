import {
  type FittedLine,
  fitLineHuber,
} from '@midscene/robotics-shared/camera/vision-geometry';
import type { ImagePoint } from '@midscene/robotics-shared/camera/vision-types';
import sharp from 'sharp';
import { jpegSize } from './jpeg-size.js';

export interface StylusAxis {
  tip: ImagePoint;
  shaft: ImagePoint;
}

function shaftSection(profile: number[], radius: number) {
  let best: { offset: number; width: number; score: number } | undefined;
  const minWidth = Math.max(7, Math.round(radius * 0.14));
  const maxWidth = Math.round(radius * 1.5);
  for (let left = 4; left < profile.length - minWidth - 4; left++) {
    const falling = profile[left - 2] - profile[left + 2];
    if (falling < 12) continue;
    for (
      let right = left + minWidth;
      right <= Math.min(left + maxWidth, profile.length - 5);
      right++
    ) {
      const rising = profile[right + 2] - profile[right - 2];
      if (rising < 12) continue;
      const width = right - left;
      const middle = (left + right) / 2;
      const offset = middle - radius;
      if (Math.abs(offset) > radius * 0.48) continue;
      const quarter = Math.round(width / 4);
      const interior =
        (profile[left + quarter] +
          profile[Math.round(middle)] +
          profile[right - quarter]) /
        3;
      const contrast =
        Math.min(profile[left - 4], profile[right + 4]) - interior;
      if (contrast < 15) continue;
      const score =
        2 * Math.min(falling, rising) + contrast - 2 * Math.abs(offset);
      if (!best || score > best.score) best = { offset, width, score };
    }
  }
  return best;
}

function projectOntoLine(line: FittedLine, point: ImagePoint): ImagePoint {
  const { point: origin, direction } = line;
  const t =
    (point.x - origin.x) * direction.x + (point.y - origin.y) * direction.y;
  return { x: origin.x + t * direction.x, y: origin.y + t * direction.y };
}

function measureStylusEndpoint(
  sample: (x: number, y: number) => number,
  projectedHint: ImagePoint,
  shaft: ImagePoint,
  shaftWidth: number,
  radius: number,
) {
  const dx = shaft.x - projectedHint.x;
  const dy = shaft.y - projectedHint.y;
  const length = Math.hypot(dx, dy);
  const search = Math.floor(Math.min(0.45 * radius, 0.25 * length));
  if (search < 8) return;

  const ux = dx / length;
  const uy = dy / length;
  // Inner lanes must darken together while the adjacent background remains stable.
  const lanes = [-0.72, -0.15, 0, 0.15, 0.72].map(
    (offset) => offset * shaftWidth,
  );
  const padding = 10;
  const profile = Array.from({ length: 2 * (search + padding) + 1 }, (_, i) => {
    const along = i - search - padding;
    return lanes.map((offset) =>
      sample(
        projectedHint.x + ux * along - uy * offset,
        projectedHint.y + uy * along + ux * offset,
      ),
    );
  });
  if (profile.some((row) => row.some((value) => !Number.isFinite(value))))
    return;

  const candidates: { along: number; score: number }[] = [];
  const band = (from: number) =>
    lanes.map(
      (_, lane) =>
        (profile[from][lane] +
          profile[from + 1][lane] +
          profile[from + 2][lane] +
          profile[from + 3][lane]) /
        4,
    );
  for (let along = -search; along <= search; along++) {
    const i = along + search + padding;
    const before = band(i - 6);
    const after = band(i + 2);
    const alongBody = band(i + 6);
    const backgroundBefore = Math.min(before[0], before[4]);
    const brightestBackgroundBefore = Math.max(before[0], before[4]);
    const backgroundAfter = Math.min(after[0], after[4]);
    const backgroundShift = Math.max(
      Math.abs(before[0] - after[0]),
      Math.abs(before[4] - after[4]),
    );
    const darkening = Math.min(
      ...before.slice(1, 4).map((value, lane) => value - after[lane + 1]),
    );
    const foregroundContrast = backgroundAfter - Math.max(...after.slice(1, 4));
    const bodyContrast =
      Math.min(alongBody[0], alongBody[4]) - Math.max(...alongBody.slice(1, 4));
    if (
      before
        .slice(1, 4)
        .some(
          (value) =>
            value < backgroundBefore - 12 ||
            value > brightestBackgroundBefore + 12,
        ) ||
      darkening < 18 ||
      foregroundContrast < 18 ||
      bodyContrast < 12 ||
      backgroundShift > Math.min(14, darkening * 0.55)
    )
      continue;
    candidates.push({ along, score: darkening + foregroundContrast });
  }
  candidates.sort((a, b) => b.score - a.score);
  const end = candidates[0];
  if (
    !end ||
    Math.abs(end.along) >= search - 1 ||
    candidates.some(
      (candidate) =>
        Math.abs(candidate.along - end.along) >= 5 &&
        candidate.score >= end.score * 0.8,
    )
  )
    return;
  return {
    x: projectedHint.x + ux * end.along,
    y: projectedHint.y + uy * end.along,
  };
}

async function fitStylusAxis(
  jpeg: Buffer,
  hint: StylusAxis,
  requireEndpoint: boolean,
  segmentDistance?: number,
) {
  try {
    const { width, height } = jpegSize(jpeg);
    const toPixels = ({ x, y }: ImagePoint): ImagePoint => ({
      x: (x * width) / 1000,
      y: (y * height) / 1000,
    });
    const tip = toPixels(hint.tip);
    const shaft = toPixels(hint.shaft);
    const dx = shaft.x - tip.x;
    const dy = shaft.y - tip.y;
    const length = Math.hypot(dx, dy);
    if (length < 35) return;
    const nx = -dy / length;
    const ny = dx / length;
    const radius = Math.round(
      Math.min(90, Math.max(24, Math.min(width, height) * 0.065)),
    );
    const padding = requireEndpoint ? Math.ceil(radius * 1.55) : radius;
    const left = Math.max(
      0,
      Math.floor(Math.min(tip.x, shaft.x) - padding - 2),
    );
    const top = Math.max(0, Math.floor(Math.min(tip.y, shaft.y) - padding - 2));
    const right = Math.min(
      width,
      Math.ceil(Math.max(tip.x, shaft.x) + padding + 2),
    );
    const bottom = Math.min(
      height,
      Math.ceil(Math.max(tip.y, shaft.y) + padding + 2),
    );
    const cropWidth = right - left;
    const cropHeight = bottom - top;
    const { data: gray, info } = await sharp(jpeg, {
      limitInputPixels: 16_777_216,
    })
      .extract({ left, top, width: cropWidth, height: cropHeight })
      .toColourspace('b-w')
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 1) return;
    const sample = (x: number, y: number) => {
      const col = Math.floor(x);
      const row = Math.floor(y);
      const t = x - col;
      const u = y - row;
      const i = row * cropWidth + col;
      return (
        (gray[i] * (1 - t) + gray[i + 1] * t) * (1 - u) +
        (gray[i + cropWidth] * (1 - t) + gray[i + cropWidth + 1] * t) * u
      );
    };
    const sections: { point: ImagePoint; width: number; t: number }[] = [];
    for (let i = 0; i < 15; i++) {
      const t = 0.2 + (0.7 * i) / 14;
      const x = tip.x + t * dx - left;
      const y = tip.y + t * dy - top;
      const rx = Math.abs(nx * radius);
      const ry = Math.abs(ny * radius);
      if (
        x - rx < 0 ||
        y - ry < 0 ||
        x + rx >= cropWidth - 1 ||
        y + ry >= cropHeight - 1
      )
        continue;
      const profile = Array.from({ length: 2 * radius + 1 }, (_, index) => {
        const n = index - radius;
        return sample(x + nx * n, y + ny * n);
      });
      const edges = shaftSection(profile, radius);
      if (edges)
        sections.push({
          point: {
            x: left + x + nx * edges.offset,
            y: top + y + ny * edges.offset,
          },
          width: edges.width,
          t,
        });
    }
    if (sections.length < 8) return;
    const widths = sections.map(({ width }) => width).sort((a, b) => a - b);
    const medianWidth = widths[Math.floor(widths.length / 2)];
    const consistent = sections.filter(
      ({ width }) =>
        Math.abs(width - medianWidth) <= Math.max(4, medianWidth * 0.25),
    );
    const fit = fitLineHuber(
      consistent.map(({ point }) => point),
      { delta: 2 },
    );
    if (!fit) return;
    const residual = ({ point }: (typeof sections)[number]) => {
      const projected = projectOntoLine(fit, point);
      return Math.hypot(projected.x - point.x, projected.y - point.y);
    };
    const inliers = consistent.filter((section) => residual(section) <= 2.5);
    if (inliers.length < 8 || inliers.length / sections.length < 0.65) return;
    const first = inliers[0].t;
    const span = inliers[inliers.length - 1].t - first;
    if (first > 0.4 || span < 0.45) return;
    const { direction } = fit;
    if (Math.abs(direction.x * nx + direction.y * ny) > 0.17) return;
    const fittedTip = projectOntoLine(fit, tip);
    if (
      Math.hypot(fittedTip.x - tip.x, fittedTip.y - tip.y) >
      Math.min(26, radius * 0.48)
    )
      return;
    const residualPx = Math.max(...inliers.map(residual));
    const pixelNoise = Math.max(2, residualPx * 1.5) * (1 + first / span / 2);
    const toNormalized = ({ x, y }: ImagePoint): ImagePoint => ({
      x: (1000 * x) / width,
      y: (1000 * y) / height,
    });
    const fittedShaft = projectOntoLine(fit, shaft);
    let endpoint = fittedTip;
    const sampleGlobal = (x: number, y: number) =>
      x < left || y < top || x >= right - 1 || y >= bottom - 1
        ? Number.NaN
        : sample(x - left, y - top);
    if (requireEndpoint) {
      const observed = measureStylusEndpoint(
        sampleGlobal,
        fittedTip,
        fittedShaft,
        medianWidth,
        radius,
      );
      if (!observed) return;
      endpoint = observed;
    }
    const shaftSegment =
      segmentDistance === undefined
        ? undefined
        : measuredShaftSegment(
            endpoint,
            fittedShaft,
            medianWidth,
            segmentDistance,
            sampleGlobal,
            { width, height },
          );
    return {
      tip: toNormalized(endpoint),
      shaft: toNormalized(fittedShaft),
      noise:
        pixelNoise *
        Math.hypot((1000 * direction.y) / width, (1000 * direction.x) / height),
      residualPx,
      samples: inliers.length,
      ...(shaftSegment && { shaftSegment: toNormalized(shaftSegment) }),
    };
  } catch {
    return undefined;
  }
}

function measuredShaftSegment(
  tip: ImagePoint,
  shaft: ImagePoint,
  shaftWidth: number,
  distance: number,
  sample: (x: number, y: number) => number,
  { width, height }: { width: number; height: number },
) {
  const dx = shaft.x - tip.x;
  const dy = shaft.y - tip.y;
  const length = Math.hypot(dx, dy);
  const normalizedLength = 1000 * Math.hypot(dx / width, dy / height);
  if (!(distance > 0 && normalizedLength >= distance - 1)) return;
  const fixed = {
    x: tip.x + (dx * distance) / normalizedLength,
    y: tip.y + (dy * distance) / normalizedLength,
  };
  const radius = Math.ceil(shaftWidth * 0.75 + 5);
  const supportsSegment = [-4, 0, 4].every((along) => {
    const profile = Array.from({ length: 2 * radius + 1 }, (_, i) => {
      const across = i - radius;
      return sample(
        fixed.x + (along * dx - across * dy) / length,
        fixed.y + (along * dy + across * dx) / length,
      );
    });
    if (!profile.every(Number.isFinite)) return false;
    const section = shaftSection(profile, radius);
    return (
      section !== undefined &&
      Math.abs(section.offset) <= 2.5 &&
      Math.abs(section.width - shaftWidth) <= Math.max(4, shaftWidth * 0.25)
    );
  });
  if (supportsSegment) return fixed;
}

/** Fit the dark shaft from local full-resolution edge pairs near a model hint. */
export function refineStylusAxis(jpeg: Buffer, hint: StylusAxis) {
  return fitStylusAxis(jpeg, hint, false);
}

/** Track the shaft and require a fresh observation of its physical endpoint. */
export function trackStylusAxis(jpeg: Buffer, hint: StylusAxis) {
  return fitStylusAxis(jpeg, hint, true);
}

/** Check the physical endpoint and a fixed segment at a normalized distance from it. */
export function trackStylusSegment(
  jpeg: Buffer,
  hint: StylusAxis,
  distance: number,
) {
  return fitStylusAxis(jpeg, hint, true, distance);
}
