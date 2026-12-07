import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ScreenMarkerReadDiagnostics,
  createScreenMarkerReader,
  validateScreenMarkerPair,
} from '@midscene/arm-kit/internal/calibration-server/camera-stereo-observation';
import { atomicJson } from '@midscene/arm-kit/internal/storage/layout';
import type { CalibrationPageLayout } from '@midscene/robotics-shared/assisted-contracts';
import {
  applyHomography,
  isConvexQuad,
  pointDistance,
} from '@midscene/robotics-shared/camera/vision-geometry';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import {
  type CalibrationMarkerDiagnostics,
  fitCalibrationMarkerMapping,
} from '@midscene/robotics-vision/camera/calibration-markers';

export type BoundaryMarkerFrames = Parameters<
  typeof createScreenMarkerReader
>[0];

export interface BoundaryMarkerPage {
  screenId: string;
  layout: CalibrationPageLayout;
  correction: CameraCorrection;
}

function boundaryMarkerReading(
  screenId: string,
  reading: ReturnType<typeof validateScreenMarkerPair>,
  diagnostics: ScreenMarkerReadDiagnostics | undefined,
  sideSize: BoundaryMarkerFrames['sideSize'],
) {
  const evidence = {
    screenId,
    diagnostics,
    pageCorners: reading?.displayCorners,
    overheadMapping: reading?.overhead.webToImage,
    sideMapping: reading?.side.webToImage,
  };
  if (!reading || !reading.side.accuracy.validation.count)
    return {
      ...evidence,
      failure: diagnostics?.overhead?.failure
        ? 'overhead-marker-dependency'
        : (diagnostics?.failure ?? 'missing-side-validation-marker'),
      sideCorners: undefined,
    };
  const pixels = reading.displayCorners.map((point) =>
    applyHomography(reading.side.webToImage, point),
  );
  if (!isConvexQuad(pixels))
    return {
      ...evidence,
      failure: 'invalid-side-screen-quad',
      sideCorners: undefined,
    };
  return {
    ...evidence,
    failure: undefined,
    sideCorners: pixels.map(({ x, y }) => ({
      x: (1000 * x) / sideSize.width,
      y: (1000 * y) / sideSize.height,
    })),
  };
}

export async function readBoundaryMarkerPages(
  frames: BoundaryMarkerFrames,
  pages: readonly BoundaryMarkerPage[],
  signal: AbortSignal,
  collectDiagnostics: boolean,
) {
  const readMarkers = createScreenMarkerReader(frames);
  return Promise.all(
    pages.map(async ({ screenId, layout, correction }) => {
      const diagnostics: ScreenMarkerReadDiagnostics | undefined =
        collectDiagnostics ? {} : undefined;
      const reading = await readMarkers(
        layout,
        correction,
        signal,
        diagnostics,
      );
      return boundaryMarkerReading(
        screenId,
        reading,
        diagnostics,
        frames.sideSize,
      );
    }),
  );
}

export type BoundaryMarkerReading = ReturnType<typeof boundaryMarkerReading>;
type ObservedMarkers = NonNullable<
  CalibrationMarkerDiagnostics['detectedCorners']
>;

function mergeStationaryMarkers(
  primary: ObservedMarkers,
  repeat: ObservedMarkers,
): ObservedMarkers | undefined {
  const primaryIds = new Set(primary.map(({ id }) => id));
  const repeatIds = new Set(repeat.map(({ id }) => id));
  if (primaryIds.size !== primary.length || repeatIds.size !== repeat.length)
    return;

  const repeatById = new Map(repeat.map(({ id, corners }) => [id, corners]));
  const shared = primary.filter(({ id }) => repeatById.has(id));
  // Require independent anchors on the same screen. Keep the primary corner
  // measurements for shared IDs instead of averaging two camera frames.
  if (
    shared.length < 2 ||
    shared.some(({ id, corners }) => {
      const next = repeatById.get(id)!;
      return (
        corners.length !== 4 ||
        next.length !== 4 ||
        !corners.every((point, i) => pointDistance(point, next[i]) <= 2.5)
      );
    })
  )
    return;
  return [...primary, ...repeat.filter(({ id }) => !primaryIds.has(id))];
}

/** Fills missing side coverage from a second exposure of the same stationary pages. */
export function mergeBoundaryMarkerPages(
  pages: readonly BoundaryMarkerPage[],
  primary: readonly BoundaryMarkerReading[],
  repeat: readonly BoundaryMarkerReading[],
  sideSize: BoundaryMarkerFrames['sideSize'],
): BoundaryMarkerReading[] {
  return primary.map((first, i) => {
    const page = pages[i];
    const second = repeat[i];
    if (
      first.sideCorners ||
      !page ||
      page.screenId !== first.screenId ||
      second?.screenId !== first.screenId
    )
      return first;
    const firstSide = first.diagnostics?.side;
    const firstOverhead = first.diagnostics?.overhead;
    const repeatSide = second.diagnostics?.side;
    if (
      !firstSide?.detectedCorners ||
      !firstOverhead?.detectedCorners ||
      !repeatSide?.detectedCorners ||
      ((firstSide.markerCount ?? 0) >= 4 && firstSide.checkMarkerCount !== 0)
    )
      return first;
    const merged = mergeStationaryMarkers(
      firstSide.detectedCorners,
      repeatSide.detectedCorners,
    );
    if (!merged) return first;

    try {
      const { layout, correction, screenId } = page;
      const overhead = fitCalibrationMarkerMapping(
        firstOverhead.detectedCorners,
        layout.markers,
      );
      const side = fitCalibrationMarkerMapping(merged, layout.markers);
      const diagnostics: ScreenMarkerReadDiagnostics = {
        overhead: { ...firstOverhead },
        side: {
          expectedMarkerCount: layout.markers.length,
          markerCount: side.markerCorners.length,
          fitMarkerCount: side.accuracy.fit.count,
          checkMarkerCount: side.accuracy.validation.count,
          markerErrorPx: side.markerErrorPx,
          detectedCorners: side.markerCorners,
        },
      };
      const pair = validateScreenMarkerPair(
        layout,
        overhead,
        side,
        correction,
        diagnostics,
      );
      const reading = boundaryMarkerReading(
        screenId,
        pair,
        diagnostics,
        sideSize,
      );
      return reading.sideCorners ? reading : first;
    } catch {
      return first;
    }
  });
}

export async function archiveBoundaryMarkers(
  directory: string,
  pages: readonly BoundaryMarkerPage[],
  primary: BoundaryMarkerFrames,
  primaryReadings: BoundaryMarkerReading[],
  repeat?: BoundaryMarkerFrames,
  knownRepeatReadings?: BoundaryMarkerReading[],
  mergedReadings?: BoundaryMarkerReading[],
) {
  await mkdir(directory, { recursive: true });
  const save = async (frames: BoundaryMarkerFrames, name: string) => {
    const cameras = ['overhead', 'side'] as const;
    return Object.fromEntries(
      await Promise.all(
        cameras.map(async (camera) => {
          const { id, capturedAt, capture, jpeg } = frames[camera];
          const filename = `markers-${name}-${camera}.jpg`;
          await writeFile(join(directory, filename), jpeg, { mode: 0o600 });
          return [camera, { id, capturedAt, capture, filename }] as const;
        }),
      ),
    );
  };
  const [firstImages, repeatImages, repeatReadings] = await Promise.all([
    save(primary, 'primary'),
    repeat && save(repeat, 'repeat'),
    knownRepeatReadings ??
      (repeat &&
        readBoundaryMarkerPages(
          repeat,
          pages,
          AbortSignal.timeout(2500),
          true,
        ).catch(() => undefined)),
  ]);
  const sideCornerShift = primaryReadings.map(
    ({ screenId, sideCorners }, i) => {
      const second = repeatReadings?.[i]?.sideCorners;
      return {
        screenId,
        distances:
          sideCorners &&
          second &&
          sideCorners.map((point, index) =>
            pointDistance(point, second[index]),
          ),
      };
    },
  );
  await atomicJson(join(directory, 'marker-frames.json'), {
    version: 1,
    markerCornerUnit: 'source-image-pixels',
    sideCornerUnit: '0-1000-per-full-frame-axis',
    pages,
    primary: { images: firstImages, readings: primaryReadings },
    repeat: repeatImages && { images: repeatImages, readings: repeatReadings },
    sideCornerShift,
    mergedReadings,
  });
}
