import { Worker } from 'node:worker_threads';
import { solveLinearSystem } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  type CalibrationMarkerDiagnostics,
  calibrationMarkerBlackCorners,
  detectCalibrationMarkers,
  screenMarkerLayout,
} from '@midscene/robotics-vision/camera/calibration-markers';
import { jpegSize } from '@midscene/robotics-vision/camera/jpeg-size';
import type { CalibrationPageLayout } from '../assisted-contracts.js';
import {
  type StereoCameraModel,
  triangulateStereoPoint,
} from '../calibration/camera-stereo.js';
import { fitSamplePlane } from '../calibration/exploration/plane.js';
import type { ProbeMarkerView } from '../calibration/marker-probe.js';
import { pageOrderedQuad } from '../calibration/screen-position.js';
import type { CameraFrame } from '../camera/types.js';
import {
  applyHomography,
  isConvexQuad,
  quadToArray,
} from '../camera/vision-geometry.js';
import type {
  CameraCorrection,
  CameraProbeImage,
  ScreenPoint,
  Vector3,
} from '../contracts.js';
import { distance, dot } from '../domain.js';

const MAX_MARKER_ERROR_MM = 5;
const MAX_MAPPING_DRIFT_RATIO = 0.03;

export function cameraProbeImage(
  frame: CameraFrame,
): CameraProbeImage | undefined {
  if (!frame.capture) return;
  try {
    return {
      ...jpegSize(frame.jpeg),
      verticalFlip: frame.capture.verticalFlip,
      horizontalFlip: frame.capture.horizontalFlip,
    };
  } catch {
    return undefined;
  }
}

interface ScreenMarkerFrames {
  overhead: CameraFrame;
  side: CameraFrame;
  overheadSize: CameraProbeImage;
  sideSize: CameraProbeImage;
}

type MarkerDetection = Awaited<ReturnType<typeof detectCalibrationMarkers>>;
type MarkerPair = [MarkerDetection, MarkerDetection];

interface MarkerDecodeResult {
  pair: [MarkerDetection | undefined, MarkerDetection | undefined];
  evidence?: [CalibrationMarkerDiagnostics, CalibrationMarkerDiagnostics];
}

export interface ScreenMarkerReadDiagnostics {
  overhead?: CalibrationMarkerDiagnostics;
  side?: CalibrationMarkerDiagnostics;
  failure?:
    | 'overhead-frame-size'
    | 'marker-decode'
    | 'marker-decode-timeout'
    | 'marker-reprojection-error'
    | 'overhead-mapping-drift';
}

async function decodeProbeMarkers(
  frames: ScreenMarkerFrames,
  layout: CalibrationPageLayout,
  signal: AbortSignal,
  collectDiagnostics: boolean,
): Promise<MarkerDecodeResult | undefined> {
  signal.throwIfAborted();
  const url = import.meta.url.endsWith('.ts')
    ? new URL(
        '../../dist/calibration-server/probe-marker-decode-worker.js',
        import.meta.url,
      )
    : new URL('./probe-marker-decode-worker.js', import.meta.url);
  const images = [frames.overhead, frames.side].map((frame) =>
    Uint8Array.from(frame.jpeg),
  );
  const worker = new Worker(url, {
    workerData: { images, markers: layout.markers, collectDiagnostics },
    transferList: images.map((image) => image.buffer),
  });
  let abort: (() => void) | undefined;
  try {
    return await new Promise<MarkerDecodeResult | undefined>(
      (resolve, reject) => {
        abort = () => resolve(undefined);
        signal.addEventListener('abort', abort, { once: true });
        worker.once('message', (result: MarkerPair | MarkerDecodeResult) =>
          resolve(Array.isArray(result) ? { pair: result } : result),
        );
        worker.once('error', reject);
        worker.once('exit', () => resolve(undefined));
      },
    );
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    void worker.terminate().catch(() => undefined);
  }
}

/** Share completed raw corners. A foreground stereo check never waits on optional background work. */
export function createScreenMarkerReader(frames: ScreenMarkerFrames) {
  const decoded = new Map<string, MarkerPair>();
  const foreground = new Map<string, Promise<MarkerDecodeResult | undefined>>();
  const background = new Map<string, Promise<MarkerDecodeResult | undefined>>();
  return async (
    layout: CalibrationPageLayout,
    correction?: CameraCorrection,
    shadowSignal?: AbortSignal,
    diagnostics?: ScreenMarkerReadDiagnostics,
  ) => {
    const { overheadSize } = frames;
    if (
      correction &&
      (correction.sourceWidth !== overheadSize.width ||
        correction.sourceHeight !== overheadSize.height)
    ) {
      if (diagnostics) diagnostics.failure = 'overhead-frame-size';
      return;
    }
    const key = JSON.stringify(layout.markers);
    let readings = decoded.get(key);
    if (!readings) {
      const cache = shadowSignal ? background : foreground;
      let pending = cache.get(key);
      if (!pending) {
        pending = shadowSignal
          ? decodeProbeMarkers(
              frames,
              layout,
              shadowSignal,
              Boolean(diagnostics),
            )
          : Promise.all([
              detectCalibrationMarkers(frames.overhead.jpeg, layout.markers),
              detectCalibrationMarkers(frames.side.jpeg, layout.markers),
            ]).then((pair) => ({ pair }));
        cache.set(key, pending);
      }
      const result = await pending.catch((error: unknown) => {
        if (!correction) throw error;
        return undefined;
      });
      if (diagnostics && result?.evidence)
        [diagnostics.overhead, diagnostics.side] = result.evidence;
      const [overhead, side] = result?.pair ?? [];
      if (!overhead || !side) {
        if (diagnostics)
          diagnostics.failure = shadowSignal?.aborted
            ? 'marker-decode-timeout'
            : 'marker-decode';
        return;
      }
      readings = [overhead, side];
      decoded.set(key, readings);
    }
    const [overhead, side] = readings;
    if (diagnostics) {
      const evidence = (reading: MarkerDetection) => ({
        expectedMarkerCount: layout.markers.length,
        markerCount: reading.markerCorners.length,
        fitMarkerCount: reading.accuracy.fit.count,
        checkMarkerCount: reading.accuracy.validation.count,
        markerErrorPx: reading.markerErrorPx,
        detectedCorners: reading.markerCorners,
      });
      diagnostics.overhead ??= evidence(overhead);
      diagnostics.side ??= evidence(side);
    }
    return validateScreenMarkerPair(
      layout,
      overhead,
      side,
      correction,
      diagnostics,
    );
  };
}

export function validateScreenMarkerPair(
  layout: CalibrationPageLayout,
  overhead: MarkerDetection,
  side: MarkerDetection,
  correction?: CameraCorrection,
  diagnostics?: ScreenMarkerReadDiagnostics,
) {
  const markerError = ({ markerErrorPx }: MarkerDetection) =>
    !Number.isFinite(markerErrorPx) || markerErrorPx > 8;
  if (markerError(overhead) || markerError(side)) {
    if (diagnostics) {
      diagnostics.failure = 'marker-reprojection-error';
      if (diagnostics.overhead && markerError(overhead))
        diagnostics.overhead.failure = 'marker-reprojection-error';
      if (diagnostics.side && markerError(side))
        diagnostics.side.failure = 'marker-reprojection-error';
    }
    return;
  }
  const { width, height } = layout;
  const displayCorners = correction
    ? quadToArray(screenMarkerLayout(layout).points)
    : [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: width, y: height },
        { x: 0, y: height },
      ];
  if (
    correction &&
    !matchesCurrentScreen(overhead.webToImage, displayCorners, correction)
  ) {
    if (diagnostics) {
      diagnostics.failure = 'overhead-mapping-drift';
      if (diagnostics.overhead)
        diagnostics.overhead.failure = 'overhead-mapping-drift';
    }
    return;
  }
  return { overhead, side, displayCorners };
}

/** Preserve the independently observed raw image corners, including held-out markers. */
export function probeMarkerView(
  layout: CalibrationPageLayout,
  reading: MarkerDetection,
  size: CameraProbeImage,
  capturedAt: number,
): ProbeMarkerView {
  return {
    width: size.width,
    height: size.height,
    capturedAt,
    markers: layout.markers.flatMap((marker) => {
      const decoded = reading.markerCorners.find(
        ({ id }) => id === marker.code,
      );
      return decoded
        ? [
            {
              id: marker.code,
              purpose: marker.purpose,
              page: calibrationMarkerBlackCorners(marker),
              image: decoded.corners,
            },
          ]
        : [];
    }),
  };
}

/** Recover a screen in the probe's coordinate frame from shared markers. */
export async function observeStereoScreen(
  input: ScreenMarkerFrames & {
    model: StereoCameraModel;
    layout: CalibrationPageLayout;
    /** Require the fresh overhead markers to agree with this screen's mapping. */
    correction?: CameraCorrection;
    readMarkers?: ReturnType<typeof createScreenMarkerReader>;
  },
) {
  const { model, layout, correction, overheadSize, sideSize } = input;
  const readMarkers = input.readMarkers ?? createScreenMarkerReader(input);
  const pair = await readMarkers(layout, correction);
  if (!pair) return;
  const { overhead, side, displayCorners } = pair;
  const { width, height } = layout;
  const normalizedPage = ({ x, y }: ScreenPoint) => ({
    x: x / width - 0.5,
    y: y / height - 0.5,
  });
  const normalized = ({ x, y }: ScreenPoint, size: CameraProbeImage) => ({
    x: (1000 * x) / size.width,
    y: (1000 * y) / size.height,
  });
  const markers = layout.markers.flatMap((marker) => {
    const top = overhead.markerCorners.find(({ id }) => id === marker.code);
    const eye = side.markerCorners.find(({ id }) => id === marker.code);
    if (!top || !eye) return [];
    const observations = calibrationMarkerBlackCorners(marker).flatMap(
      ({ x, y }, index) => {
        if (!top.corners[index] || !eye.corners[index]) return [];
        const hit = triangulateStereoPoint(model, {
          overhead: normalized(top.corners[index], overheadSize),
          side: normalized(eye.corners[index], sideSize),
        });
        return hit ? [{ ...hit, page: normalizedPage({ x, y }) }] : [];
      },
    );
    return observations.length >= 3 ? [observations] : [];
  });
  if (markers.length < 3) return;
  const observations = markers.flat();
  const surface = fitScreen(observations);
  // Holding out whole markers keeps nearby corners from validating a
  // projection that does not agree across the screen.
  const maximumMarkerErrorMm = Math.max(
    ...markers.map((heldOut) => {
      const fit = fitScreen(
        markers.filter((group) => group !== heldOut).flat(),
      );
      return Math.max(
        ...heldOut.map(({ page, point }) => distance(fit(page), point)),
      );
    }),
  );
  if (!(maximumMarkerErrorMm <= MAX_MARKER_ERROR_MM)) return;
  const corners = displayCorners.map((point) => surface(normalizedPage(point)));
  if (
    !isConvexQuad(corners) ||
    corners.some((point, i) => distance(point, corners[(i + 1) % 4]) < 20)
  )
    return;
  const plane = fitSamplePlane(corners, { x: 0, y: 0, z: 1 });
  const maximumPlaneErrorMm = Math.max(
    ...observations.map(({ point }) =>
      Math.abs(dot(plane.normal, point) - plane.offset),
    ),
  );
  if (maximumPlaneErrorMm > 4) return;
  const [first, , opposite] = displayCorners;
  return {
    center: surface(
      normalizedPage({
        x: (first.x + opposite.x) / 2,
        y: (first.y + opposite.y) / 2,
      }),
    ),
    corners,
    plane,
    sharedMarkers: markers.length,
    maximumMarkerErrorMm,
    maximumPlaneErrorMm,
    minimumRayAngleDeg: Math.min(
      ...observations.map(({ angleDeg }) => angleDeg),
    ),
  };
}

function matchesCurrentScreen(
  pageToImage: number[],
  displayCorners: readonly ScreenPoint[],
  correction: CameraCorrection,
) {
  const expected = pageOrderedQuad(correction.points, correction.rotation);
  if (!isConvexQuad(expected)) return false;
  const shortEdge = Math.min(
    ...expected.map(({ x, y }, i) => {
      const next = expected[(i + 1) % expected.length];
      return Math.hypot(x - next.x, y - next.y);
    }),
  );
  // Small marker/correction differences are expected, but no corner may drift
  // far enough for a nearby or rotated screen to supply this screen's geometry.
  const tolerancePx = Math.max(
    4,
    Math.min(16, shortEdge * MAX_MAPPING_DRIFT_RATIO),
  );
  try {
    const seen = displayCorners.map((point) =>
      applyHomography(pageToImage, point),
    );
    return (
      isConvexQuad(seen) &&
      seen.every(
        ({ x, y }, i) =>
          Math.hypot(x - expected[i].x, y - expected[i].y) <= tolerancePx,
      )
    );
  } catch {
    return false;
  }
}

function fitScreen(
  observations: readonly { page: ScreenPoint; point: Vector3 }[],
) {
  const rows = observations.map(({ page }) => [page.x, page.y, 1]);
  const transpose = [0, 1, 2].map((i) => rows.map((row) => row[i]));
  const multiply = (a: number[], b: number[]) =>
    a.reduce((sum, value, i) => sum + value * b[i], 0);
  const normal = transpose.map((a) => transpose.map((b) => multiply(a, b)));
  const axis = (name: keyof Vector3) =>
    solveLinearSystem(
      normal,
      transpose.map((row) =>
        multiply(
          row,
          observations.map(({ point }) => point[name]),
        ),
      ),
    );
  const [x, y, z] = [axis('x'), axis('y'), axis('z')];
  return (page: ScreenPoint): Vector3 => {
    const apply = ([u, v, origin]: number[]) =>
      u * page.x + v * page.y + origin;
    return { x: apply(x), y: apply(y), z: apply(z) };
  };
}
