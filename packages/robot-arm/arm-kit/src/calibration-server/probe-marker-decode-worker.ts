import { parentPort, workerData } from 'node:worker_threads';
import { detectCalibrationMarkers } from '@midscene/robotics-vision/camera/calibration-markers';
import type { CalibrationPageLayout } from '../assisted-contracts.js';

const { images, markers } = workerData as {
  images: Uint8Array[];
  markers: CalibrationPageLayout['markers'];
};
// The JS detector is CPU-bound. A single-use worker keeps it off the motion loop.
const pair = await Promise.all(
  images.map((image) =>
    detectCalibrationMarkers(
      Buffer.from(image.buffer, image.byteOffset, image.byteLength),
      markers,
    ),
  ),
);
parentPort!.postMessage(pair);
