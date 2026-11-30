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

/** Fit the dark shaft from local full-resolution edge pairs near a model hint. */
export async function refineStylusAxis(jpeg: Buffer, hint: StylusAxis) {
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
    const left = Math.max(0, Math.floor(Math.min(tip.x, shaft.x) - radius - 2));
    const top = Math.max(0, Math.floor(Math.min(tip.y, shaft.y) - radius - 2));
    const right = Math.min(
      width,
      Math.ceil(Math.max(tip.x, shaft.x) + radius + 2),
    );
    const bottom = Math.min(
      height,
      Math.ceil(Math.max(tip.y, shaft.y) + radius + 2),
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
    return {
      tip: toNormalized(fittedTip),
      shaft: toNormalized(projectOntoLine(fit, shaft)),
      noise:
        pixelNoise *
        Math.hypot((1000 * direction.y) / width, (1000 * direction.x) / height),
      residualPx,
      samples: inliers.length,
    };
  } catch {
    return undefined;
  }
}
