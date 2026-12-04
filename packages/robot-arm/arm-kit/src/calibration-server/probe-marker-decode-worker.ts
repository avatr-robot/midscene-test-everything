import { parentPort, workerData } from 'node:worker_threads';
import {
  type CalibrationMarkerDiagnostics,
  detectCalibrationMarkers,
} from '@midscene/robotics-vision/camera/calibration-markers';
import type { CalibrationPageLayout } from '../assisted-contracts.js';

const { images, markers, collectDiagnostics } = workerData as {
  images: Uint8Array[];
  markers: CalibrationPageLayout['markers'];
  collectDiagnostics?: boolean;
};
// The JS detector is CPU-bound. A single-use worker keeps it off the motion loop.
const evidence: CalibrationMarkerDiagnostics[] = [];
const pair = await Promise.all(
  images.map((image, index) => {
    const diagnostics: CalibrationMarkerDiagnostics | undefined =
      collectDiagnostics ? {} : undefined;
    const result = detectCalibrationMarkers(
      Buffer.from(image.buffer, image.byteOffset, image.byteLength),
      markers,
      diagnostics,
    );
    if (!diagnostics) return result;
    evidence[index] = diagnostics;
    return result.catch((error: unknown) => {
      diagnostics.failure =
        error instanceof Error
          ? error.message.slice(0, 240)
          : 'Marker detection failed';
      return undefined;
    });
  }),
);
parentPort!.postMessage(collectDiagnostics ? { pair, evidence } : pair);
