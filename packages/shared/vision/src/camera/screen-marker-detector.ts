import { markerNoiseAllowancePx } from '@midscene/robotics-shared/marker-contracts';
// Screen-outline detector from midscene-oss/robot-vision.
import jsArUco from 'js-aruco2';
import sharp from 'sharp';
import { RobotVisionError } from './errors.js';
import {
  applyHomography,
  computeHomography,
  polygonArea,
  quadToArray,
  validateQuad,
} from './vision-geometry.js';
import type { ImagePoint, ScreenQuad } from './vision-types.js';
const { AR } = jsArUco;
const MARKER_CALIBRATION_MIN_VISIBLE_MARKERS = 4;
const MARKER_CALIBRATION_DICTIONARY = 'ARUCO_MIP_36h12';
interface MarkerCalibrationMarker {
  id: number;
  center: ImagePoint;
  side: number;
}
export interface MarkerCalibrationLayout {
  points: ScreenQuad;
  markers: MarkerCalibrationMarker[];
}
const MIN_MARKER_SIDE_PX = 12;
const MARKER_BLACK_SQUARE_RATIO = 0.8;
interface DetectedArUcoMarker {
  id: number;
  corners: ImagePoint[];
}

interface DecodedMarkerFrame {
  imageWidth: number;
  imageHeight: number;
  markers: DetectedArUcoMarker[];
}

interface VisibleMarker {
  layout: MarkerCalibrationMarker;
  detected: DetectedArUcoMarker;
}

interface RasterImage {
  width: number;
  height: number;
  data: Uint8Array;
}

interface MarkerMatchScore {
  id: number;
  error: number;
  corners: ImagePoint[];
}

interface MarkerRecoveryCandidate extends DetectedArUcoMarker {
  error: number;
  margin: number;
}

const MARKER_BLACK_CELLS = 8;
const MARKER_RECOVERY_OFFSETS = [-0.15, 0, 0.15] as const;
const MARKER_RECOVERY_SCALES = [0.9, 1, 1.1] as const;
const MARKER_RECOVERY_MAX_ERROR = 0.2;
const MARKER_RECOVERY_MIN_MARGIN = 0.035;
const MARKER_RECOVERY_MIN_TRIANGLE_ALTITUDE_PX = 2;
const calibrationDictionary = new AR.Dictionary(MARKER_CALIBRATION_DICTIONARY);
const markerTemplates = new Map<number, Uint8Array>();
export interface MarkerDetectionOptions {
  /**
   * A lone overhead camera is allowed to anchor the page transform from one
   * fully decoded marker. Dual-camera calibration keeps the stricter
   * three-marker recovery path.
   */
  recoverFromSingleMarker?: boolean;
}

function center(corners: readonly ImagePoint[]): ImagePoint {
  return {
    x: corners.reduce((sum, point) => sum + point.x, 0) / corners.length,
    y: corners.reduce((sum, point) => sum + point.y, 0) / corners.length,
  };
}

function markerTemplate(id: number) {
  const cached = markerTemplates.get(id);
  if (cached) return cached;
  const code = calibrationDictionary.codeList[id];
  if (!code) return undefined;
  const innerSize = Math.round(Math.sqrt(code.length));
  const template = new Uint8Array(MARKER_BLACK_CELLS * MARKER_BLACK_CELLS);
  for (let row = 0; row < MARKER_BLACK_CELLS; row += 1) {
    for (let column = 0; column < MARKER_BLACK_CELLS; column += 1) {
      const border =
        row === 0 ||
        column === 0 ||
        row === MARKER_BLACK_CELLS - 1 ||
        column === MARKER_BLACK_CELLS - 1;
      const bit =
        !border && innerSize > 0
          ? code[(row - 1) * innerSize + (column - 1)] === '1'
            ? 1
            : 0
          : 0;
      template[row * MARKER_BLACK_CELLS + column] = bit;
    }
  }
  markerTemplates.set(id, template);
  return template;
}

/** Diagonal intersection is the image of a square's centre under perspective. */
function markerCenter(corners: ImagePoint[]): ImagePoint {
  return applyHomography(
    computeHomography(
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ],
      corners,
    ),
    { x: 0.5, y: 0.5 },
  );
}

function grayAt(image: RasterImage, x: number, y: number) {
  const left = Math.max(0, Math.min(image.width - 1, Math.floor(x)));
  const top = Math.max(0, Math.min(image.height - 1, Math.floor(y)));
  const dx = x - left;
  const dy = y - top;
  const right = Math.min(image.width - 1, left + 1);
  const bottom = Math.min(image.height - 1, top + 1);
  const value = (sampleX: number, sampleY: number) => {
    const offset = (sampleY * image.width + sampleX) * 4;
    return (
      image.data[offset]! * 0.299 +
      image.data[offset + 1]! * 0.587 +
      image.data[offset + 2]! * 0.114
    );
  };
  return (
    value(left, top) * (1 - dx) * (1 - dy) +
    value(right, top) * dx * (1 - dy) +
    value(left, bottom) * (1 - dx) * dy +
    value(right, bottom) * dx * dy
  );
}

function sampleMarkerPoint(
  image: RasterImage,
  transform: number[],
  x: number,
  y: number,
) {
  const point = applyHomography(transform, { x, y });
  if (
    point.x < 0 ||
    point.y < 0 ||
    point.x >= image.width ||
    point.y >= image.height
  )
    return undefined;
  return grayAt(image, point.x, point.y);
}

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function averageMarkerPoint(
  image: RasterImage,
  transform: number[],
  x: number,
  y: number,
  radius = 0.02,
) {
  const values: number[] = [];
  for (const dx of [-radius, 0, radius]) {
    for (const dy of [-radius, 0, radius]) {
      const value = sampleMarkerPoint(image, transform, x + dx, y + dy);
      if (value !== undefined) values.push(value);
    }
  }
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : undefined;
}

function averageMarkerCell(
  image: RasterImage,
  transform: number[],
  column: number,
  row: number,
) {
  // The full marker is the 8 × 8 black square plus one white cell of quiet
  // zone on every side.
  const cellSize = MARKER_BLACK_SQUARE_RATIO / MARKER_BLACK_CELLS;
  return averageMarkerPoint(
    image,
    transform,
    (1 - MARKER_BLACK_SQUARE_RATIO) / 2 + (column + 0.5) * cellSize,
    (1 - MARKER_BLACK_SQUARE_RATIO) / 2 + (row + 0.5) * cellSize,
  );
}

function averageQuietZone(image: RasterImage, transform: number[]) {
  const values: number[] = [];
  for (let index = 0; index < MARKER_BLACK_CELLS; index += 1) {
    const offset =
      (1 - MARKER_BLACK_SQUARE_RATIO) / 2 +
      ((index + 0.5) * MARKER_BLACK_SQUARE_RATIO) / MARKER_BLACK_CELLS;
    for (const [x, y] of [
      [0.05, offset],
      [0.95, offset],
      [offset, 0.05],
      [offset, 0.95],
    ] as const) {
      const value = sampleMarkerPoint(image, transform, x, y);
      if (value !== undefined) values.push(value);
    }
  }
  return values;
}

function markerMatchScores(
  image: RasterImage,
  marker: MarkerCalibrationMarker,
  transform: number[],
  offsets: { x: number; y: number },
  scale: number,
  ids: readonly number[],
) {
  const markerCenterPoint = {
    x: marker.center.x + marker.side * offsets.x,
    y: marker.center.y + marker.side * offsets.y,
  };
  const full = markerCornersInScreen(markerCenterPoint, marker.side * scale);
  const projected = full.map((point) => applyHomography(transform, point));
  if (
    projected.some(
      (point) =>
        point.x <= 0 ||
        point.y <= 0 ||
        point.x >= image.width ||
        point.y >= image.height,
    )
  )
    return undefined;
  const local = computeHomography(
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    projected,
  );
  const whiteSamples = averageQuietZone(image, local);
  const blackSamples: number[] = [];
  for (let index = 0; index < MARKER_BLACK_CELLS; index += 1) {
    for (const [column, row] of [
      [index, 0],
      [index, MARKER_BLACK_CELLS - 1],
      [0, index],
      [MARKER_BLACK_CELLS - 1, index],
    ] as const) {
      const value = averageMarkerCell(image, local, column, row);
      if (value !== undefined) blackSamples.push(value);
    }
  }
  if (!whiteSamples.length || !blackSamples.length) return undefined;
  const white = median(whiteSamples);
  const black = median(blackSamples);
  const contrast = white - black;
  if (contrast < 25) return undefined;
  const observed = new Float32Array(MARKER_BLACK_CELLS * MARKER_BLACK_CELLS);
  for (let row = 0; row < MARKER_BLACK_CELLS; row += 1) {
    for (let column = 0; column < MARKER_BLACK_CELLS; column += 1) {
      const value = averageMarkerCell(image, local, column, row);
      if (value === undefined) return undefined;
      observed[row * MARKER_BLACK_CELLS + column] = Math.max(
        0,
        Math.min(1, (value - black) / contrast),
      );
    }
  }
  const corners = markerCornersInScreen(
    markerCenterPoint,
    marker.side * MARKER_BLACK_SQUARE_RATIO * scale,
  ).map((point) => applyHomography(transform, point));
  return ids.flatMap((id) => {
    const template = markerTemplate(id);
    if (!template) return [];
    let error = 0;
    for (let index = 0; index < observed.length; index += 1)
      error += (observed[index]! - template[index]!) ** 2;
    return [
      {
        id,
        error: error / observed.length,
        corners,
      },
    ];
  });
}

function pointDistanceSquared(left: ImagePoint, right: ImagePoint): number {
  return (left.x - right.x) ** 2 + (left.y - right.y) ** 2;
}

function markerCornersInScreen(
  centerPoint: ImagePoint,
  side: number,
): ImagePoint[] {
  const half = side / 2;
  return [
    { x: centerPoint.x - half, y: centerPoint.y - half },
    { x: centerPoint.x + half, y: centerPoint.y - half },
    { x: centerPoint.x + half, y: centerPoint.y + half },
    { x: centerPoint.x - half, y: centerPoint.y + half },
  ];
}

function markerSideFromCorners(corners: readonly ImagePoint[]): number {
  if (corners.length !== 4) return 0;
  const sides = corners.map((point, index) =>
    Math.hypot(
      point.x - corners[(index + 1) % 4].x,
      point.y - corners[(index + 1) % 4].y,
    ),
  );
  return sides.reduce((sum, value) => sum + value, 0) / sides.length;
}

function markerTriplets(markers: readonly VisibleMarker[]): VisibleMarker[][] {
  const combinations: VisibleMarker[][] = [];
  for (let first = 0; first < markers.length - 2; first += 1) {
    for (let second = first + 1; second < markers.length - 1; second += 1) {
      for (let third = second + 1; third < markers.length; third += 1) {
        combinations.push([markers[first], markers[second], markers[third]]);
      }
    }
  }
  return combinations;
}

function triangleMinimumAltitude(points: readonly ImagePoint[]) {
  const sides = points.map((point, index) =>
    Math.hypot(
      point.x - points[(index + 1) % points.length].x,
      point.y - points[(index + 1) % points.length].y,
    ),
  );
  const longest = Math.max(...sides);
  return longest > 0 ? (2 * polygonArea([...points])) / longest : 0;
}

function affineTransformFromThree(
  source: readonly ImagePoint[],
  target: readonly ImagePoint[],
) {
  const sourceX = {
    x: source[1].x - source[0].x,
    y: source[1].y - source[0].y,
  };
  const sourceY = {
    x: source[2].x - source[0].x,
    y: source[2].y - source[0].y,
  };
  const determinant = sourceX.x * sourceY.y - sourceX.y * sourceY.x;
  if (Math.abs(determinant) < 1e-6)
    throw new RobotVisionError(
      'INVALID_ARGUMENT',
      'Coincident or collinear marker centres',
    );
  const targetX = {
    x: target[1].x - target[0].x,
    y: target[1].y - target[0].y,
  };
  const targetY = {
    x: target[2].x - target[0].x,
    y: target[2].y - target[0].y,
  };
  const a = (targetX.x * sourceY.y - targetY.x * sourceX.y) / determinant;
  const b = (-targetX.x * sourceY.x + targetY.x * sourceX.x) / determinant;
  const d = (targetX.y * sourceY.y - targetY.y * sourceX.y) / determinant;
  const e = (-targetX.y * sourceY.x + targetY.y * sourceX.x) / determinant;
  return [
    a,
    b,
    target[0].x - a * source[0].x - b * source[0].y,
    d,
    e,
    target[0].y - d * source[0].x - e * source[0].y,
    0,
    0,
    1,
  ];
}

function markerHomographyFromVisible(
  markers: readonly VisibleMarker[],
  initial: number[],
) {
  const screenCorners: ImagePoint[] = [];
  const imageCorners: ImagePoint[] = [];
  for (const marker of markers) {
    const source = markerCornersInScreen(
      marker.layout.center,
      marker.layout.side * MARKER_BLACK_SQUARE_RATIO,
    );
    const projected = source.map((point) => applyHomography(initial, point));
    let shift = 0;
    let best = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < 4; offset += 1) {
      const squared = projected.reduce(
        (sum, point, index) =>
          sum +
          pointDistanceSquared(
            point,
            marker.detected.corners[(index + offset) % 4],
          ),
        0,
      );
      if (squared < best) {
        best = squared;
        shift = offset;
      }
    }
    screenCorners.push(...source);
    imageCorners.push(
      ...source.map((_, index) => marker.detected.corners[(index + shift) % 4]),
    );
  }
  return computeHomography(screenCorners, imageCorners);
}

function recoverMarkerFromLayout(
  image: RasterImage,
  layout: MarkerCalibrationLayout,
  target: MarkerCalibrationMarker,
  transform: number[],
  detected: readonly DetectedArUcoMarker[],
  includeDetectedIds: boolean,
): MarkerRecoveryCandidate | undefined {
  const ids = [
    ...layout.markers.map((marker) => marker.id),
    ...(includeDetectedIds ? detected.map((marker) => marker.id) : []),
  ];
  let best: MarkerRecoveryCandidate | undefined;
  for (const offsetX of MARKER_RECOVERY_OFFSETS) {
    for (const offsetY of MARKER_RECOVERY_OFFSETS) {
      for (const scale of MARKER_RECOVERY_SCALES) {
        let scores: MarkerMatchScore[] | undefined;
        try {
          scores = markerMatchScores(
            image,
            target,
            transform,
            { x: offsetX, y: offsetY },
            scale,
            ids,
          )?.sort((left, right) => left.error - right.error);
        } catch {
          continue;
        }
        if (!scores?.length) continue;
        const bestScore = scores[0];
        const second = scores.find((score) => score.id !== target.id);
        const margin = second
          ? second.error - bestScore.error
          : Number.POSITIVE_INFINITY;
        if (bestScore.id !== target.id) continue;
        if (
          bestScore.error > MARKER_RECOVERY_MAX_ERROR ||
          margin < MARKER_RECOVERY_MIN_MARGIN
        )
          continue;
        let recoveredCenter: ImagePoint;
        try {
          recoveredCenter = markerCenter(bestScore.corners);
        } catch {
          continue;
        }
        let rejected: boolean;
        try {
          rejected = detected.some((marker) => {
            const existingCenter = markerCenter(marker.corners);
            const side = markerSideFromCorners(bestScore.corners);
            return (
              pointDistanceSquared(recoveredCenter, existingCenter) <
              (side * 0.35) ** 2
            );
          });
        } catch {
          continue;
        }
        if (rejected) continue;
        const candidate = {
          id: target.id,
          corners: bestScore.corners,
          error: bestScore.error,
          margin,
        };
        if (
          !best ||
          candidate.error < best.error ||
          (candidate.error === best.error && candidate.margin > best.margin)
        )
          best = candidate;
      }
    }
  }
  return best;
}

/**
 * A stable three-marker fit predicts where an unread marker should be. Search
 * only that small neighbourhood, then require the expanded pixels to identify
 * the missing template with a clear lead over every competing code.
 */
function recoverMarkersFromLayouts(
  image: RasterImage,
  layouts: readonly MarkerCalibrationLayout[],
  detected: readonly DetectedArUcoMarker[],
  options: MarkerDetectionOptions = {},
): DetectedArUcoMarker[] {
  const recovered = new Map<number, MarkerRecoveryCandidate>();
  for (const layout of layouts) {
    const detectedById = new Map<number, DetectedArUcoMarker>();
    for (const marker of detected) {
      const existing = detectedById.get(marker.id);
      if (
        !existing ||
        markerSideFromCorners(marker.corners) >
          markerSideFromCorners(existing.corners)
      )
        detectedById.set(marker.id, marker);
    }
    const visible: VisibleMarker[] = layout.markers.flatMap((layoutMarker) => {
      const marker = detectedById.get(layoutMarker.id);
      return marker ? [{ layout: layoutMarker, detected: marker }] : [];
    });
    if (visible.length < (options.recoverFromSingleMarker ? 1 : 3)) continue;
    const initialTransforms: number[][] = [];
    if (visible.length >= 4) {
      try {
        initialTransforms.push(
          computeHomography(
            visible.map((marker) => marker.layout.center),
            visible.map((marker) => markerCenter(marker.detected.corners)),
          ),
        );
      } catch {
        // A collinear subset can still be predicted from a three-marker fit.
      }
    }
    if (!initialTransforms.length) {
      for (const triplet of markerTriplets(visible)) {
        let imageCenters: ImagePoint[];
        try {
          imageCenters = triplet.map((marker) =>
            markerCenter(marker.detected.corners),
          );
        } catch {
          continue;
        }
        if (
          triangleMinimumAltitude(imageCenters) <
          MARKER_RECOVERY_MIN_TRIANGLE_ALTITUDE_PX
        )
          continue;
        try {
          initialTransforms.push(
            affineTransformFromThree(
              triplet.map((marker) => marker.layout.center),
              imageCenters,
            ),
          );
        } catch {
          // Collinear combinations cannot recover an unread marker.
        }
      }
    }
    if (
      !initialTransforms.length &&
      options.recoverFromSingleMarker &&
      visible.length < 3
    ) {
      for (const marker of visible) {
        const source = markerCornersInScreen(
          marker.layout.center,
          marker.layout.side * MARKER_BLACK_SQUARE_RATIO,
        );
        for (let shift = 0; shift < 4; shift += 1) {
          try {
            initialTransforms.push(
              computeHomography(
                source,
                source.map(
                  (_, index) => marker.detected.corners[(index + shift) % 4],
                ),
              ),
            );
          } catch {
            // A malformed marker outline cannot anchor the rest of the layout.
          }
        }
      }
    }
    const transforms = initialTransforms.flatMap((initial) => {
      if (options.recoverFromSingleMarker && visible.length < 3)
        return [initial];
      try {
        return [markerHomographyFromVisible(visible, initial)];
      } catch {
        return [initial];
      }
    });
    for (const transform of transforms) {
      const resolvedIds = new Set([
        ...detectedById.keys(),
        ...recovered.keys(),
      ]);
      for (const target of layout.markers) {
        if (resolvedIds.has(target.id)) continue;
        const candidate = recoverMarkerFromLayout(
          image,
          layout,
          target,
          transform,
          [...detected, ...recovered.values()],
          options.recoverFromSingleMarker === true,
        );
        if (!candidate) continue;
        const existing = recovered.get(candidate.id);
        if (
          !existing ||
          candidate.error < existing.error ||
          (candidate.error === existing.error &&
            candidate.margin > existing.margin)
        )
          recovered.set(candidate.id, candidate);
        resolvedIds.add(candidate.id);
      }
    }
  }
  return recovered.size ? [...detected, ...recovered.values()] : [...detected];
}

function markerResidual(
  projected: readonly ImagePoint[],
  detected: readonly ImagePoint[],
): number {
  let best = Number.POSITIVE_INFINITY;
  for (let shift = 0; shift < 4; shift += 1) {
    let squared = 0;
    for (let index = 0; index < 4; index += 1) {
      squared += pointDistanceSquared(
        projected[index],
        detected[(index + shift) % 4],
      );
    }
    best = Math.min(best, squared);
  }
  return Math.sqrt(best / 4);
}

function flipPixels(
  source: Uint8Array,
  width: number,
  height: number,
  axis: 'horizontal' | 'vertical',
): Uint8Array {
  const flipped = new Uint8Array(source.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const targetX = axis === 'horizontal' ? width - 1 - x : x;
      const targetY = axis === 'vertical' ? height - 1 - y : y;
      const sourceOffset = (y * width + x) * 4;
      const targetOffset = (targetY * width + targetX) * 4;
      flipped[targetOffset] = source[sourceOffset];
      flipped[targetOffset + 1] = source[sourceOffset + 1];
      flipped[targetOffset + 2] = source[sourceOffset + 2];
      flipped[targetOffset + 3] = source[sourceOffset + 3];
    }
  }
  return flipped;
}

function unflipMarkers(
  markers: DetectedArUcoMarker[],
  width: number,
  height: number,
  axis: 'horizontal' | 'vertical',
): DetectedArUcoMarker[] {
  return markers.map((marker) => ({
    ...marker,
    corners: marker.corners.map((corner) => ({
      x: axis === 'horizontal' ? width - 1 - corner.x : corner.x,
      y: axis === 'vertical' ? height - 1 - corner.y : corner.y,
    })),
  }));
}

function expectedMarkerCount(
  markers: readonly DetectedArUcoMarker[],
  expectedIds: ReadonlySet<number>,
): number {
  return new Set(
    markers.map((marker) => marker.id).filter((id) => expectedIds.has(id)),
  ).size;
}

function convexArea(points: readonly ImagePoint[]): number {
  const centerPoint = center(points);
  return polygonArea(
    [...points].sort(
      (left, right) =>
        Math.atan2(left.y - centerPoint.y, left.x - centerPoint.x) -
        Math.atan2(right.y - centerPoint.y, right.x - centerPoint.x),
    ),
  );
}

function markerCombinations(
  markers: readonly VisibleMarker[],
): VisibleMarker[][] {
  const combinations: VisibleMarker[][] = [];
  for (let first = 0; first < markers.length - 3; first += 1) {
    for (let second = first + 1; second < markers.length - 2; second += 1) {
      for (let third = second + 1; third < markers.length - 1; third += 1) {
        for (let fourth = third + 1; fourth < markers.length; fourth += 1) {
          combinations.push([
            markers[first],
            markers[second],
            markers[third],
            markers[fourth],
          ]);
        }
      }
    }
  }
  return combinations;
}

export class MarkerCalibrationDetector {
  private readonly detector = new AR.Detector({
    dictionaryName: MARKER_CALIBRATION_DICTIONARY,
    maxHammingDistance: 5,
  });
  private readonly singleRasterCache = new WeakMap<
    Buffer,
    Promise<RasterImage>
  >();

  async detectFrame(
    jpeg: Buffer,
    layout: MarkerCalibrationLayout,
    options: MarkerDetectionOptions = {},
  ) {
    const expectedIds = new Set(layout.markers.map((marker) => marker.id));
    const decoded = await this.decodeFrame(
      jpeg,
      expectedIds,
      [expectedIds],
      [layout],
      options,
    );
    return this.detectDecodedFrame(decoded, layout);
  }

  async decodeFrame(
    jpeg: Buffer,
    expectedIds: ReadonlySet<number>,
    groups: readonly ReadonlySet<number>[] = [expectedIds],
    layouts: readonly MarkerCalibrationLayout[] = [],
    options: MarkerDetectionOptions = {},
  ): Promise<DecodedMarkerFrame> {
    const prepare = async (mode: 'plain' | 'enhanced' | 'single') => {
      if (mode === 'single') {
        const cached = this.singleRasterCache.get(jpeg);
        if (cached) return cached;
      }
      const pending = (async () => {
        let pipeline: sharp.Sharp;
        if (mode === 'single') {
          const contrast = await sharp(jpeg, {
            limitInputPixels: 16_777_216,
          })
            .grayscale()
            .linear(1.8, -80)
            .normalise()
            .sharpen({ sigma: 1.2 })
            .toColourspace('srgb')
            .raw()
            .toBuffer({ resolveWithObject: true });
          pipeline = sharp(contrast.data, {
            raw: {
              width: contrast.info.width,
              height: contrast.info.height,
              channels: contrast.info.channels,
            },
          });
        } else {
          pipeline = sharp(jpeg, {
            limitInputPixels: 16_777_216,
          }).toColourspace('srgb');
        }
        // A second, contrast-normalised and sharpened pass recovers markers on
        // a dim, glossy or slightly defocused display. It only runs when the
        // plain pass cannot see enough markers, so normal captures are
        // unaffected.
        if (mode !== 'plain') pipeline = pipeline.normalise().sharpen();
        const decoded = await pipeline
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        return {
          width: decoded.info.width,
          height: decoded.info.height,
          data: new Uint8Array(
            decoded.data.buffer,
            decoded.data.byteOffset,
            decoded.data.byteLength,
          ),
        };
      })();
      if (mode === 'single') this.singleRasterCache.set(jpeg, pending);
      return pending;
    };
    const detectOn = (image: {
      width: number;
      height: number;
      data: Uint8Array;
    }) =>
      this.detector.detect({
        width: image.width,
        height: image.height,
        data: image.data,
      }) as DetectedArUcoMarker[];
    const merge = (
      left: readonly DetectedArUcoMarker[],
      right: readonly DetectedArUcoMarker[],
    ) => {
      const byId = new Map<number, DetectedArUcoMarker>();
      for (const marker of [...left, ...right]) {
        const existing = byId.get(marker.id);
        // Duplicate IDs are resolved by keeping the largest instance instead
        // of discarding the frame; reflections and false decodes are smaller.
        if (
          !existing ||
          markerSideFromCorners(marker.corners) >
            markerSideFromCorners(existing.corners)
        )
          byId.set(marker.id, marker);
      }
      return [...byId.values()];
    };
    const enough = (markers: readonly DetectedArUcoMarker[]) =>
      groups.every(
        (ids) =>
          expectedMarkerCount(markers, ids) >=
          MARKER_CALIBRATION_MIN_VISIBLE_MARKERS,
      );
    let source = await prepare('plain');
    let detected = detectOn(source);
    const baseCount = expectedMarkerCount(detected, expectedIds);
    let enhancedSource: RasterImage | undefined;
    if (!enough(detected)) {
      enhancedSource = await prepare('enhanced');
      const enhancedMarkers = detectOn(enhancedSource);
      detected = merge(detected, enhancedMarkers);
      if (expectedMarkerCount(enhancedMarkers, expectedIds) > baseCount)
        source = enhancedSource;
    }
    detected = recoverMarkersFromLayouts(source, layouts, detected, options);
    if (enhancedSource && source !== enhancedSource) {
      const enhancedRecovery = recoverMarkersFromLayouts(
        enhancedSource,
        layouts,
        detected,
        options,
      );
      if (
        expectedMarkerCount(enhancedRecovery, expectedIds) >
        expectedMarkerCount(detected, expectedIds)
      ) {
        detected = enhancedRecovery;
        source = enhancedSource;
      }
    }
    if (
      options.recoverFromSingleMarker &&
      !enough(detected) &&
      layouts.length
    ) {
      const singleSource = await prepare('single');
      const singleMarkers = detectOn(singleSource);
      const singleRecovery = recoverMarkersFromLayouts(
        singleSource,
        layouts,
        merge(detected, singleMarkers),
        options,
      );
      if (
        expectedMarkerCount(singleRecovery, expectedIds) >
        expectedMarkerCount(detected, expectedIds)
      ) {
        detected = singleRecovery;
        source = singleSource;
      }
    }
    if (!enough(detected)) {
      for (const axis of ['horizontal', 'vertical'] as const) {
        detected = merge(
          detected,
          unflipMarkers(
            detectOn({
              width: source.width,
              height: source.height,
              data: flipPixels(source.data, source.width, source.height, axis),
            }),
            source.width,
            source.height,
            axis,
          ),
        );
        // A mirrored capture only becomes comparable with the page layout
        // after its corners are mapped back into the source frame.
        detected = recoverMarkersFromLayouts(
          source,
          layouts,
          detected,
          options,
        );
        if (enough(detected)) break;
      }
    }
    return {
      imageWidth: source.width,
      imageHeight: source.height,
      markers: detected,
    };
  }

  detectDecodedFrame(
    decoded: DecodedMarkerFrame,
    layout: MarkerCalibrationLayout,
  ) {
    const expectedIds = new Set(layout.markers.map((marker) => marker.id));
    const byId = new Map<number, DetectedArUcoMarker>();
    for (const marker of decoded.markers) {
      if (!expectedIds.has(marker.id)) continue;
      if (
        !Array.isArray(marker.corners) ||
        marker.corners.length !== 4 ||
        markerSideFromCorners(marker.corners) < MIN_MARKER_SIDE_PX
      )
        continue;
      // A reflection or a duplicate decode of the same ID must not discard the
      // whole frame. Keep the largest instance; the plane fit still validates
      // every kept corner against the four-frame agreement.
      const existing = byId.get(marker.id);
      if (
        !existing ||
        markerSideFromCorners(marker.corners) >
          markerSideFromCorners(existing.corners)
      )
        byId.set(marker.id, marker);
    }
    const expectedMarkerIds = layout.markers.map((marker) => marker.id);
    const missing = expectedMarkerIds.filter((id) => !byId.has(id));
    if (byId.size < MARKER_CALIBRATION_MIN_VISIBLE_MARKERS)
      throw new RobotVisionError(
        'NO_SCREEN_DETECTED',
        `Only ${byId.size} calibration markers were visible; at least ${MARKER_CALIBRATION_MIN_VISIBLE_MARKERS} are required. Missing: ${missing.join(', ')}`,
        undefined,
        { missing, visibleMarkers: byId.size },
      );

    const visibleMarkers: VisibleMarker[] = layout.markers.flatMap(
      (layoutMarker) => {
        const detectedMarker = byId.get(layoutMarker.id);
        return detectedMarker
          ? [{ layout: layoutMarker, detected: detectedMarker }]
          : [];
      },
    );
    const candidates: Array<{
      points: ScreenQuad;
      reprojectionRmsePx: number;
      area: number;
      markerIds: number[];
      markerCorners: DetectedArUcoMarker[];
    }> = [];
    // Lens distortion and corner quantisation grow with capture resolution, so
    // the gate scales with the image diagonal instead of staying at a fixed 2 px.
    const limitPx = markerNoiseAllowancePx(
      decoded.imageWidth,
      decoded.imageHeight,
    );
    let bestRmse = Number.POSITIVE_INFINITY;
    const fitMarkers = (
      markers: readonly VisibleMarker[],
      initial: number[],
    ) => {
      const screenCorners: ImagePoint[] = [];
      const imageCorners: ImagePoint[] = [];
      for (const marker of markers) {
        const source = markerCornersInScreen(
          marker.layout.center,
          marker.layout.side * MARKER_BLACK_SQUARE_RATIO,
        );
        const projected = source.map((point) =>
          applyHomography(initial, point),
        );
        let shift = 0;
        let best = Number.POSITIVE_INFINITY;
        for (let offset = 0; offset < 4; offset++) {
          const squared = projected.reduce(
            (sum, point, index) =>
              sum +
              pointDistanceSquared(
                point,
                marker.detected.corners[(index + offset) % 4],
              ),
            0,
          );
          if (squared < best) {
            best = squared;
            shift = offset;
          }
        }
        screenCorners.push(...source);
        imageCorners.push(
          ...source.map(
            (_, index) => marker.detected.corners[(index + shift) % 4],
          ),
        );
      }
      // Fit every observed corner, rather than making four noisy centres exact.
      const homography = computeHomography(screenCorners, imageCorners);
      const points = {
        topLeft: applyHomography(homography, layout.points.topLeft),
        topRight: applyHomography(homography, layout.points.topRight),
        bottomRight: applyHomography(homography, layout.points.bottomRight),
        bottomLeft: applyHomography(homography, layout.points.bottomLeft),
      };
      const residuals = markers.map((marker) =>
        markerResidual(
          markerCornersInScreen(
            marker.layout.center,
            marker.layout.side * MARKER_BLACK_SQUARE_RATIO,
          ).map((point) => applyHomography(homography, point)),
          marker.detected.corners,
        ),
      );
      return {
        points,
        imageCorners,
        residuals,
        reprojectionRmsePx: Math.sqrt(
          residuals.reduce((sum, value) => sum + value ** 2, 0) /
            markers.length,
        ),
      };
    };
    for (const combination of markerCombinations(visibleMarkers)) {
      try {
        const imageCenters = combination.map((marker) =>
          markerCenter(marker.detected.corners),
        );
        const initial = computeHomography(
          combination.map((marker) => marker.layout.center),
          imageCenters,
        );
        let used = visibleMarkers;
        let fit = fitMarkers(used, initial);
        if (
          fit.reprojectionRmsePx > limitPx &&
          used.length > MARKER_CALIBRATION_MIN_VISIBLE_MARKERS
        ) {
          // One noisy, reflected or partly occluded marker must not sink the
          // whole frame. Drop the worst marker and refit while four remain.
          const worst = fit.residuals.indexOf(Math.max(...fit.residuals));
          used = used.filter((_, index) => index !== worst);
          fit = fitMarkers(used, initial);
        }
        bestRmse = Math.min(bestRmse, fit.reprojectionRmsePx);
        validateQuad(fit.points);
        if (
          quadToArray(fit.points).some(
            (p) =>
              p.x < 0 ||
              p.y < 0 ||
              p.x >= decoded.imageWidth ||
              p.y >= decoded.imageHeight,
          )
        )
          continue;
        // A transform needs four agreeing markers. An extra noisy marker can
        // raise the aggregate error without invalidating that correspondence.
        if (
          fit.residuals.filter((px) => px <= limitPx).length <
          MARKER_CALIBRATION_MIN_VISIBLE_MARKERS
        )
          continue;
        candidates.push({
          points: fit.points,
          reprojectionRmsePx: fit.reprojectionRmsePx,
          area: convexArea(imageCenters),
          markerIds: used.map((marker) => marker.layout.id),
          markerCorners: used.flatMap((marker, index) =>
            fit.residuals[index] <= limitPx
              ? [
                  {
                    id: marker.layout.id,
                    corners: fit.imageCorners.slice(index * 4, (index + 1) * 4),
                  },
                ]
              : [],
          ),
        });
      } catch {
        // Collinear combinations are expected when a redundant marker is hidden.
      }
    }
    const result = candidates.sort(
      (left, right) =>
        right.area - left.area ||
        left.reprojectionRmsePx - right.reprojectionRmsePx,
    )[0];
    if (!result)
      throw new RobotVisionError(
        'NO_SCREEN_DETECTED',
        `Calibration markers do not form a consistent screen plane (${visibleMarkers.length} visible; four agreeing markers required).`,
        undefined,
        {
          visibleMarkers: visibleMarkers.length,
          bestRmsePx: Number.isFinite(bestRmse) ? bestRmse : null,
          limitPx,
        },
      );
    return {
      points: result.points,
      imageWidth: decoded.imageWidth,
      imageHeight: decoded.imageHeight,
      reprojectionRmsePx: result.reprojectionRmsePx,
      markerIds: result.markerIds,
      markerCorners: result.markerCorners,
    };
  }
}
