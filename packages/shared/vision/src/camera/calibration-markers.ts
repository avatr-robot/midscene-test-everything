import { setTimeout as delay } from 'node:timers/promises';
import type { CalibrationPageLayout } from '@midscene/robotics-shared/assisted-contracts';
import { markerNoiseAllowancePx } from '@midscene/robotics-shared/marker-contracts';
import sharp from 'sharp';
import {
  decodeArucoMarkers,
  decodeArucoMarkersAtScale,
} from './aruco-markers.js';
import { RobotVisionError } from './errors.js';
import { MarkerCalibrationDetector } from './screen-marker-detector.js';
import {
  applyHomography,
  computeHomography,
  destinationCorners,
  invertHomography,
  pointDistance,
  quadFromArray,
  quadMedian,
  quadToArray,
} from './vision-geometry.js';
import type {
  ImagePoint,
  PerspectiveTransformOptions,
} from './vision-types.js';

export { markerSvg } from './aruco-markers.js';
type Markers = CalibrationPageLayout['markers'];
type ArucoMarkers = Awaited<ReturnType<typeof decodeArucoMarkers>>;

export function calibrationMarkerBlackCorners(
  marker: Pick<Markers[number], 'x' | 'y' | 'size'>,
) {
  // The SVG leaves a one-cell quiet zone around its 8 × 8 black square.
  const radius = marker.size * 0.4;
  return [
    { x: marker.x - radius, y: marker.y - radius },
    { x: marker.x + radius, y: marker.y - radius },
    { x: marker.x + radius, y: marker.y + radius },
    { x: marker.x - radius, y: marker.y + radius },
  ];
}

export function hasMappingMarkerCoverage(fit: number, check: number) {
  return (
    Number.isInteger(fit) &&
    fit >= 0 &&
    fit <= 4 &&
    Number.isInteger(check) &&
    check >= 0 &&
    check <= 2 &&
    fit + check >= 4
  );
}

function uniqueContours(found: ArucoMarkers) {
  // A sharp, front-facing border can decode twice, from its outer and inner contours.
  // Use the outside corners for fitting and keep spatially distinct copies ambiguous.
  const diagonal = (m: ArucoMarkers[number]) =>
    pointDistance(m.corners[0], m.corners[2]);
  const unique: ArucoMarkers = [];
  for (const marker of found.sort((a, b) => diagonal(b) - diagonal(a))) {
    if (
      !unique.some(
        (other) =>
          other.id === marker.id &&
          marker.corners.every(
            (p, i) =>
              pointDistance(p, other.corners[i]) <= 0.08 * diagonal(other),
          ),
      )
    )
      unique.push(marker);
  }
  return unique;
}

function markerIdsToRetry(
  observed: ArucoMarkers,
  expectedIds: readonly number[],
) {
  const counts = expectedIds.map(
    (id) => observed.filter((marker) => marker.id === id).length,
  );
  // A spatially ambiguous ID cannot be resolved by another pass of this frame.
  if (counts.some((count) => count > 1)) return new Set<number>();
  return new Set(expectedIds.filter((_, index) => counts[index] === 0));
}

export async function readCalibrationMarkerCorners(
  jpeg: Buffer,
  expectedIds: readonly number[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const raw = uniqueContours(await decodeArucoMarkers(jpeg));
  signal?.throwIfAborted();
  if (!markerIdsToRetry(raw, expectedIds).size) return raw;

  const enhanced = await decodeArucoMarkers(jpeg, true).catch(() => []);
  signal?.throwIfAborted();
  const observed = uniqueContours([...raw, ...enhanced]);
  // Try a larger scale as well for the short edges of an oblique marker.
  for (const scale of [0.5, 2 / 3]) {
    const missing = markerIdsToRetry(observed, expectedIds);
    if (!missing.size) break;
    const smaller = await decodeArucoMarkersAtScale(jpeg, scale).catch(
      () => [],
    );
    signal?.throwIfAborted();
    // Keep the earlier corner measurements for IDs we already read.
    observed.push(
      ...uniqueContours(smaller.filter(({ id }) => missing.has(id))),
    );
  }
  return observed;
}

export interface CalibrationMarkerDiagnostics {
  expectedMarkerCount?: number;
  markerCount?: number;
  fitMarkerCount?: number;
  checkMarkerCount?: number;
  markerErrorPx?: number;
  /** Expected IDs observed in the unwarped frame, including ambiguous copies. */
  detectedCorners?: { id: number; corners: ImagePoint[] }[];
  failure?: string;
}

export async function detectCalibrationMarkers(
  jpeg: Buffer,
  markers: Markers,
  diagnostics?: CalibrationMarkerDiagnostics,
) {
  if (diagnostics) diagnostics.expectedMarkerCount = markers.length;
  const expected = markers.map(({ code }) => code);
  const observed = await readCalibrationMarkerCorners(jpeg, expected);
  if (diagnostics) {
    diagnostics.detectedCorners = observed.filter(({ id }) =>
      expected.includes(id),
    );
    const unique = markers.filter(
      ({ code }) => observed.filter(({ id }) => id === code).length === 1,
    );
    diagnostics.markerCount = unique.length;
    diagnostics.fitMarkerCount = unique.filter(
      ({ purpose }) => purpose === 'fit',
    ).length;
    diagnostics.checkMarkerCount = unique.length - diagnostics.fitMarkerCount;
  }
  const result = fitCalibrationMarkerMapping(observed, markers);
  if (diagnostics) diagnostics.markerErrorPx = result.markerErrorPx;
  return result;
}

export function fitCalibrationMarkerMapping(
  observed: readonly { id: number; corners: ImagePoint[] }[],
  markers: Markers,
) {
  const pairs = markers.flatMap((m) => {
    const matches = observed.filter((o) => o.id === m.code);
    if (!matches.length) return [];
    if (matches.length > 1)
      throw new RobotVisionError(
        'NO_SCREEN_DETECTED',
        `Calibration marker ${m.code} could not be decoded uniquely (${matches.length} matches).`,
      );
    const page = calibrationMarkerBlackCorners(m);
    return [{ m, page, image: matches[0].corners }];
  });
  const fit = pairs.filter((p) => p.m.purpose === 'fit');
  if (!hasMappingMarkerCoverage(fit.length, pairs.length - fit.length))
    throw new RobotVisionError(
      'NO_SCREEN_DETECTED',
      'Keep at least four of the six calibration markers visible and in focus.',
    );
  const transform = (observations: typeof pairs) =>
    computeHomography(
      observations.flatMap((p) => p.page),
      observations.flatMap((p) => p.image),
    );
  const webToImage = transform(pairs);
  // Score the inner markers against a fit that has never seen their corners.
  // The published mapping can still use all uniquely observed corners.
  const fitInverse = invertHomography(
    fit.length === pairs.length ? webToImage : transform(fit),
  );
  const points = pairs.map(({ m, page, image }) => ({
    code: m.code,
    purpose: m.purpose,
    errorCssPx: Math.max(
      ...page.map((p, i) =>
        pointDistance(p, applyHomography(fitInverse, image[i])),
      ),
    ),
  }));
  function quality(purpose: 'fit' | 'check') {
    const errors = points
      .filter((p) => p.purpose === purpose)
      .map((p) => p.errorCssPx);
    if (!errors.length)
      return { count: 0, meanErrorCssPx: 0, maxErrorCssPx: 0 };
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length;
    const max = Math.max(...errors);
    if (!Number.isFinite(mean) || !Number.isFinite(max))
      throw new RobotVisionError(
        'CALIBRATION_MISMATCH',
        'Page markers did not produce finite corner measurements.',
      );
    return { count: errors.length, meanErrorCssPx: mean, maxErrorCssPx: max };
  }
  const squared = pairs.flatMap(({ page, image }) =>
    page.map(
      (p, i) => pointDistance(applyHomography(webToImage, p), image[i]) ** 2,
    ),
  );
  return {
    webToImage,
    markerCorners: pairs.map(({ m, image }) => ({
      id: m.code,
      corners: image,
    })),
    markerErrorPx: Math.sqrt(
      squared.reduce((a, b) => a + b, 0) / squared.length,
    ),
    accuracy: { fit: quality('fit'), validation: quality('check'), points },
  };
}

/** Avoid decoding resampled marker pixels when the corrected JPEG loses detail. */
export async function detectCalibrationMarkersInSource(
  jpeg: Buffer,
  layout: CalibrationPageLayout,
  {
    points,
    targetWidth,
    targetHeight,
    rotation = 0,
  }: PerspectiveTransformOptions,
) {
  const problem = screenBoundsProblem(layout);
  if (problem) throw new RobotVisionError('NO_SCREEN_DETECTED', problem);
  const detection = await new MarkerCalibrationDetector().detectFrame(
    jpeg,
    screenMarkerLayout(layout),
  );
  const toCorrected = invertHomography(
    computeHomography(
      destinationCorners(targetWidth, targetHeight, rotation),
      quadToArray(points),
    ),
  );
  const observed = detection.markerCorners
    .map(({ id, corners }) => ({
      id,
      corners: corners.map((point) => applyHomography(toCorrected, point)),
    }))
    .filter(({ corners }) =>
      corners.every(
        ({ x, y }) => x >= 0 && x < targetWidth && y >= 0 && y < targetHeight,
      ),
    );
  return fitCalibrationMarkerMapping(observed, layout.markers);
}

/** Also serialized into the phone page; use only the supplied layout. */
export function screenBoundsProblem(
  layout: CalibrationPageLayout,
): string | undefined {
  const { screen, width, height } = layout;
  const gap = screen.height - height;
  const horizontalGap = screen.width - width;
  if (
    horizontalGap < -3 ||
    horizontalGap > screen.width * 0.25 ||
    gap < -3 ||
    gap > screen.height * 0.25
  )
    return 'Open the phone helper at normal zoom with the entire screen visible.';
  // A toolbar gap alone cannot tell us how much chrome lies above the page.
  if (gap > 3 && layout.topInset === undefined)
    return 'The browser did not report the page position within the screen. Automatic screen boundary detection is unavailable.';
}
function screenCorners(width: number, top: number, bottom: number) {
  return [
    { x: 0, y: top },
    { x: width, y: top },
    { x: width, y: bottom },
    { x: 0, y: bottom },
  ];
}

export function screenMarkerLayout(layout: CalibrationPageLayout) {
  const top = -(layout.topInset ?? 0);
  const bottom = top + Math.max(layout.screen.height, layout.height);
  return {
    points: quadFromArray(
      screenCorners(Math.max(layout.width, layout.screen.width), top, bottom),
    ),
    markers: layout.markers.map((marker) => ({
      id: marker.code,
      center: { x: marker.x, y: marker.y },
      side: marker.size,
    })),
  };
}
export const MARKER_CAPTURE_ATTEMPTS = 3;
class UnstableMarkerCapture extends RobotVisionError {}

export async function captureScreenMarkers(
  rawFrame: () => Promise<Buffer>,
  layout: CalibrationPageLayout,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await recognizeScreenMarkers(rawFrame, layout);
    } catch (error) {
      if (
        !(error instanceof UnstableMarkerCapture) ||
        attempt >= MARKER_CAPTURE_ATTEMPTS
      )
        throw error;
      await delay(300);
    }
  }
}

/** Optical preview uses the old workstation's four-visible-marker fit on eight fresh frames. */
export async function recognizeScreenMarkers(
  rawFrame: () => Promise<Buffer>,
  layout: CalibrationPageLayout,
  shared?: {
    detector: MarkerCalibrationDetector;
    frames: readonly (
      | Awaited<ReturnType<MarkerCalibrationDetector['decodeFrame']>>
      | undefined
    )[];
  },
) {
  const problem = screenBoundsProblem(layout);
  if (problem) throw new RobotVisionError('CALIBRATION_MISMATCH', problem);
  const target = screenMarkerLayout(layout);
  const detector = shared?.detector ?? new MarkerCalibrationDetector();
  const frames: Array<{
    detection: Awaited<ReturnType<typeof detector.detectFrame>>;
    frame: Buffer;
  }> = [];
  let lastFailure: unknown;
  const frameCount = 8;
  for (let i = 0; i < frameCount; i++) {
    const jpeg = await rawFrame();
    try {
      const decoded = shared?.frames[i];
      if (shared && !decoded) continue;
      const detection = decoded
        ? detector.detectDecodedFrame(decoded, target)
        : await detector.detectFrame(jpeg, target);
      const reference = frames[0]?.detection;
      if (
        reference &&
        (reference.imageWidth !== detection.imageWidth ||
          reference.imageHeight !== detection.imageHeight)
      )
        throw new RobotVisionError(
          'CALIBRATION_MISMATCH',
          'Camera dimensions changed during detection',
        );
      frames.push({ detection, frame: jpeg });
    } catch (error) {
      if (
        !(error instanceof RobotVisionError) ||
        error.code !== 'NO_SCREEN_DETECTED'
      )
        throw error;
      lastFailure = error;
    }
  }
  if (frames.length < frameCount / 2)
    throw new UnstableMarkerCapture(
      'NO_SCREEN_DETECTED',
      `Only ${frames.length} of ${frameCount} frames passed. ${lastFailure instanceof Error ? lastFailure.message : ''}`,
    );
  const points = quadMedian(frames.map(({ detection }) => detection.points));
  const corners = quadToArray(points);
  const deviations = frames.map(({ detection }) =>
    Math.max(
      ...quadToArray(detection.points).map((p, i) =>
        pointDistance(p, corners[i]),
      ),
    ),
  );
  const jitterPx = Math.max(...deviations);
  const allowance = markerNoiseAllowancePx(
    frames[0].detection.imageWidth,
    frames[0].detection.imageHeight,
  );
  const stable = frames.filter((_, i) => deviations[i] <= allowance);
  if (!shared && stable.length < frameCount / 2)
    throw new UnstableMarkerCapture(
      'CALIBRATION_MISMATCH',
      'Screen moved between frames. Keep the phone and camera fixed.',
    );
  const best = (stable.length ? stable : frames).reduce((best, next) => {
    const markerGain =
      next.detection.markerIds.length - best.detection.markerIds.length;
    return markerGain > 0 ||
      (markerGain === 0 &&
        next.detection.reprojectionRmsePx < best.detection.reprojectionRmsePx)
      ? next
      : best;
  });
  return {
    correction: {
      points,
      sourceWidth: best.detection.imageWidth,
      sourceHeight: best.detection.imageHeight,
      rotation: 0 as const,
    },
    jpeg: best.frame.toString('base64'),
    markerIds: best.detection.markerIds,
    validFrames: frames.length,
    frameCount,
    jitterPx,
    errorPx: best.detection.reprojectionRmsePx,
  };
}

export async function detectScreenFromMarkers(
  rawFrame: () => Promise<Buffer>,
  layout: CalibrationPageLayout,
) {
  return (await recognizeScreenMarkers(rawFrame, layout)).correction;
}
