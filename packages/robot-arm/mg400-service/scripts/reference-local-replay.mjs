import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { applyHomography } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  readSideLandingMarkers,
  referenceLandingMarkerIds,
  seedReferenceLocalMapping,
} from '../dist/server/reference-landing.js';
import {
  referenceLocalAxes,
  trackReferenceLocally,
} from '../dist/server/reference-local-tracking.js';

const attempts = process.argv.slice(2);
if (!attempts.length) {
  process.stderr.write(
    'Usage: node scripts/reference-local-replay.mjs <reference-landing attempt directory> [...]\n',
  );
  process.exitCode = 1;
}

function readFrame(directory, name) {
  if (typeof name !== 'string' || basename(name) !== name)
    throw new Error('Invalid frame name in reference observation');
  return readFile(join(directory, name));
}

function approximateAxes(check, mapping, anchor) {
  if (!check.prediction || !mapping?.screen) return undefined;
  const shift = (view) => {
    const { toImage } = mapping.screen[view].projection;
    const before = applyHomography(toImage, anchor.landingPoint);
    const next = applyHomography(toImage, check.prediction.point);
    const translate = ({ x, y }) => ({
      x: x + next.x - before.x,
      y: y + next.y - before.y,
    });
    return {
      tip: translate(anchor.axes[view].tip),
      shaft: translate(anchor.axes[view].shaft),
    };
  };
  return { overhead: shift('overhead'), side: shift('side') };
}

for (const directory of attempts) {
  const files = (await readdir(directory)).filter((file) =>
    /^\d+\.json$/.test(file),
  );
  const records = await Promise.all(
    files.map(async (file) =>
      JSON.parse(await readFile(join(directory, file), 'utf8')),
    ),
  );
  records.sort((a, b) => a.capturedAt - b.capturedAt);
  let anchor;
  let mapping;
  let clearObservations = 0;
  let evaluated = 0;
  let approximatedHints = 0;
  let accepted = 0;
  let disagree = 0;
  let modelUnclear = 0;
  let modelEpochChanged = 0;
  let lastModelEpoch;
  let maxLandingDifference;
  const rejected = {};
  const rejection = (reason) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  for (const record of records) {
    const { reading, landingCheck: check, capturedAt, sideCapturedAt } = record;
    if (!check || !record.files?.side || !Number.isFinite(sideCapturedAt))
      continue;
    const [overheadJpeg, sideJpeg] = await Promise.all([
      readFrame(directory, record.files.overhead),
      readFrame(directory, record.files.side),
    ]);
    const detected = await readSideLandingMarkers(
      sideJpeg,
      referenceLandingMarkerIds(check, mapping),
      undefined,
      check.detail,
    );
    const landing = reading?.landing;
    const clear =
      reading?.ok === true &&
      reading.targetVisible === true &&
      reading.tipVisible === true &&
      reading.viewClear === true &&
      reading.obstructionVisible !== true &&
      landing?.recoveryClear === true &&
      landing.point &&
      !landing.issue &&
      !landing.degraded &&
      landing.predictionRadius === undefined;
    if (reading?.viewClear === false) modelUnclear++;
    if (landing?.mappingEpoch !== undefined) {
      if (
        lastModelEpoch !== undefined &&
        landing.mappingEpoch !== lastModelEpoch
      )
        modelEpochChanged++;
      lastModelEpoch = landing.mappingEpoch;
    }

    if (
      anchor &&
      clearObservations >= 4 &&
      !check.detail &&
      !check.confirmHover
    ) {
      evaluated++;
      if (
        Math.abs(capturedAt - sideCapturedAt) > 300 ||
        capturedAt <= anchor.capturedAt ||
        sideCapturedAt <= anchor.sideCapturedAt ||
        Math.min(capturedAt, sideCapturedAt) -
          Math.min(anchor.capturedAt, anchor.sideCapturedAt) >
          20_000
      ) {
        rejection('stale-or-changed-frames');
      } else {
        // Older recordings lack the robot's image-space motion hints. Shift
        // the last accepted axes by the projected change in its page prediction.
        const hints = check.localTracking?.hints;
        if (!hints) approximatedHints++;
        const outcome = await trackReferenceLocally({
          overheadJpeg,
          sideJpeg,
          check,
          detected,
          session: mapping,
          anchor,
          axisHints: hints ?? approximateAxes(check, mapping, anchor),
        });
        if (outcome.ok) {
          accepted++;
          if (!clear || landing.mappingEpoch !== anchor.mappingEpoch)
            disagree++;
        } else rejection(outcome.reason);
        if (
          outcome.landing?.point &&
          clear &&
          landing.mappingEpoch === anchor.mappingEpoch
        ) {
          const { x, y } = outcome.landing.point;
          const difference = Math.hypot(
            x - landing.point.x,
            y - landing.point.y,
          );
          maxLandingDifference = Math.max(
            maxLandingDifference ?? 0,
            difference,
          );
        }
      }
    } else if (!clear && reading?.viewClear === false) {
      rejection('no-eligible-model-anchor');
    }

    // Only after evaluating this frame may its logged model result seed
    // a later frame. No new requests are made during replay.
    const axes = clear && referenceLocalAxes(landing);
    if (axes && landing.mappingEpoch !== undefined) {
      if (mapping && mapping.epoch !== landing.mappingEpoch)
        clearObservations = 0;
      mapping = seedReferenceLocalMapping(
        check,
        detected,
        landing.mappingEpoch,
      );
      anchor = mapping
        ? {
            overheadJpeg,
            sideJpeg,
            axes,
            landingPoint: landing.point,
            mappingEpoch: landing.mappingEpoch,
            capturedAt,
            sideCapturedAt,
          }
        : undefined;
      clearObservations = anchor ? clearObservations + 1 : 0;
    } else {
      anchor = undefined;
      mapping = undefined;
      clearObservations = 0;
    }
  }
  process.stdout.write(
    `${JSON.stringify({
      attempt: basename(directory),
      frames: records.length,
      evaluated,
      approximatedHints,
      accepted,
      disagree,
      modelUnclear,
      modelEpochChanged,
      maxLandingDifference,
      rejected,
    })}\n`,
  );
}
