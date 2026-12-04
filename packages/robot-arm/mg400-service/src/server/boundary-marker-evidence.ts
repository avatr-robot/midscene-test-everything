import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ScreenMarkerReadDiagnostics,
  createScreenMarkerReader,
} from '@midscene/arm-kit/internal/calibration-server/camera-stereo-observation';
import { atomicJson } from '@midscene/arm-kit/internal/storage/layout';
import type { CalibrationPageLayout } from '@midscene/robotics-shared/assisted-contracts';
import {
  applyHomography,
  isConvexQuad,
  pointDistance,
} from '@midscene/robotics-shared/camera/vision-geometry';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';

export type BoundaryMarkerFrames = Parameters<
  typeof createScreenMarkerReader
>[0];

export interface BoundaryMarkerPage {
  screenId: string;
  layout: CalibrationPageLayout;
  correction: CameraCorrection;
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
      const readerEvidence = {
        screenId,
        diagnostics,
        pageCorners: reading?.displayCorners,
        overheadMapping: reading?.overhead.webToImage,
        sideMapping: reading?.side.webToImage,
      };
      if (!reading || !reading.side.accuracy.validation.count)
        return {
          ...readerEvidence,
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
          ...readerEvidence,
          failure: 'invalid-side-screen-quad',
          sideCorners: undefined,
        };
      return {
        ...readerEvidence,
        failure: undefined,
        sideCorners: pixels.map(({ x, y }) => ({
          x: (1000 * x) / frames.sideSize.width,
          y: (1000 * y) / frames.sideSize.height,
        })),
      };
    }),
  );
}

type MarkerPageReading = Awaited<ReturnType<typeof readBoundaryMarkerPages>>;

export async function archiveBoundaryMarkers(
  directory: string,
  pages: readonly BoundaryMarkerPage[],
  primary: BoundaryMarkerFrames,
  primaryReadings: MarkerPageReading,
  repeat?: BoundaryMarkerFrames,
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
    repeat &&
      readBoundaryMarkerPages(
        repeat,
        pages,
        AbortSignal.timeout(2500),
        true,
      ).catch(() => undefined),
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
  });
}
