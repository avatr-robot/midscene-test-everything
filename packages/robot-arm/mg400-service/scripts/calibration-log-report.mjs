#!/usr/bin/env node
/**
 * Aggregate the timing lines the calibration workflow writes.
 *
 * Sampling (one line per attempt):
 *   Automatic sampling timing {"attemptId":"...","deviceId":"...","timing":{
 *     "movl":{"count":47,"ms":16400},"phone-confirmation":{"count":43,...},...}}
 *
 * Reference positioning (one line per search):
 *   Reference positioning timing {"attemptId":"...","bootstrap":true,"ok":true,
 *     "totalMs":85700,"markerWaitMs":8000,
 *     "timing":{"observe":{"count":17,"ms":71800},"verify":{...},...},
 *     "servo":{"steps":13,"probeSteps":2,"servoSteps":11,"moveMs":8321,...},
 *     "steps":[{"index":1,"kind":"probe-x","moveMs":600,"observeMs":6455,...}]}
 *
 * Camera-side envelope (one line per search that enters this stage):
 *   Camera-side envelope timing {"attemptId":"...","path":"full-probe",
 *     "ok":true,"totalMs":8500,"phases":{"clearance":{"count":1,"ms":1500}},...}
 *
 * The sampling events are nested on purpose (`movl` contains probe moves and
 * point travel), so this report prints them as recorded and derives a sampling
 * total from the two disjoint buckets: motion (`movl`) and phone confirmations.
 * Reference positioning is reported separately: its `verify` bucket is the
 * model round trip that dominates the search, and `capture` is the camera work
 * around it. A failed search keeps the line and adds `ok:false` with `failure`.
 *
 * Usage:
 *   node scripts/calibration-log-report.mjs <log file> [more logs...]
 *   node scripts/calibration-log-report.mjs --json <log file>
 *   node scripts/calibration-log-report.mjs --marker-reference=<file.json> <log file>
 */
import { readFile } from 'node:fs/promises';
import { compareMarkerReference } from './marker-probe-reference.mjs';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const referencePath = args
  .find((arg) => arg.startsWith('--marker-reference='))
  ?.slice('--marker-reference='.length);
const files = args.filter((argument) => !argument.startsWith('--'));
if (!files.length) {
  console.error(
    'Usage: node scripts/calibration-log-report.mjs [--json] [--marker-reference=<file.json>] <log file>...',
  );
  process.exit(2);
}

/** Two disjoint buckets; every other event is nested inside one of them. */
const SAMPLING_EVENTS = ['movl', 'phone-confirmation'];
const SAMPLING_MARKER = 'Automatic sampling timing ';
const REFERENCE_MARKER = 'Reference positioning timing ';
const ENVELOPE_MARKER = 'Camera-side envelope timing ';
const SHADOW_MARKER = 'Camera-side marker shadow ';

/** Reads the JSON object that follows a log marker on one line. */
function payloadAfter(line, marker) {
  const start = line.indexOf('{', line.indexOf(marker));
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(line.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const attempts = new Map();
const references = new Map();
const envelopeRows = [];
const markerShadows = new Map();
for (const file of files) {
  const text = await readFile(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (line.includes(SHADOW_MARKER)) {
      const shadow = payloadAfter(line, SHADOW_MARKER);
      if (shadow?.probeRunId) markerShadows.set(shadow.probeRunId, shadow);
      continue;
    }
    if (line.includes(SAMPLING_MARKER)) {
      const payload = payloadAfter(line, SAMPLING_MARKER);
      if (!payload?.attemptId || !payload.timing) continue;
      const existing = attempts.get(payload.attemptId) ?? {
        attemptId: payload.attemptId,
        deviceId: payload.deviceId,
        source: file,
        events: {},
      };
      for (const [event, reading] of Object.entries(payload.timing)) {
        const entry = existing.events[event] ?? { count: 0, ms: 0 };
        entry.count += Number(reading?.count) || 0;
        entry.ms += Number(reading?.ms) || 0;
        existing.events[event] = entry;
      }
      attempts.set(payload.attemptId, existing);
      continue;
    }
    if (line.includes(ENVELOPE_MARKER)) {
      const payload = payloadAfter(line, ENVELOPE_MARKER);
      if (payload?.attemptId && payload.path)
        envelopeRows.push({ ...payload, source: file });
      continue;
    }
    if (line.includes(REFERENCE_MARKER)) {
      const payload = payloadAfter(line, REFERENCE_MARKER);
      if (!payload?.attemptId) continue;
      // One search per attempt; a retry rewrites the reading.
      references.set(payload.attemptId, {
        attemptId: payload.attemptId,
        deviceId: payload.deviceId,
        bootstrap: payload.bootstrap === true,
        ok: payload.ok !== false,
        failure: payload.failure,
        source: file,
        totalMs: Number(payload.totalMs) || 0,
        markerWaitMs: Number(payload.markerWaitMs) || 0,
        timing: payload.timing ?? {},
        servo: payload.servo ?? {},
        steps: Array.isArray(payload.steps) ? payload.steps : [],
      });
    }
  }
}

for (const envelope of envelopeRows) {
  const shadow = markerShadows.get(envelope.probeRunId);
  if (shadow) envelope.markerShadow = shadow;
}
let independentReference;
if (referencePath !== undefined) {
  const reference = JSON.parse(await readFile(referencePath, 'utf8'));
  const matches = [...markerShadows.values()].filter(
    (shadow) =>
      shadow.attemptId === reference?.attemptId &&
      (!reference?.probeRunId || shadow.probeRunId === reference.probeRunId),
  );
  independentReference =
    matches.length === 1
      ? compareMarkerReference(matches[0], reference)
      : {
          status: 'unavailable',
          reason: matches.length
            ? 'ambiguous-probe-run'
            : 'probe-run-not-found',
        };
}

const rows = [...attempts.values()].map((attempt) => {
  const samplingMs = SAMPLING_EVENTS.reduce(
    (total, event) => total + (attempt.events[event]?.ms ?? 0),
    0,
  );
  return {
    ...attempt,
    samplingMs,
    moves: attempt.events.movl?.count ?? 0,
    phoneConfirmations: attempt.events['phone-confirmation']?.count ?? 0,
  };
});
const referenceRows = [...references.values()].map((reference) => ({
  ...reference,
  observeMs: reference.timing.observe?.ms ?? 0,
  verifyMs: reference.timing.verify?.ms ?? 0,
  captureMs: reference.timing.capture?.ms ?? 0,
}));
if (!rows.length && !referenceRows.length && !envelopeRows.length) {
  console.error(`No calibration timing lines found in ${files.join(', ')}`);
  process.exit(1);
}

if (asJson) {
  console.log(
    JSON.stringify(
      {
        sampling: rows,
        reference: referenceRows,
        cameraEnvelope: envelopeRows,
        independentReference,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (independentReference) {
  console.log('Independent marker probe reference');
  console.log(JSON.stringify(independentReference, null, 2));
}

const seconds = (ms) => (ms / 1000).toFixed(1);
const event = (row, name) => row.events[name] ?? { count: 0, ms: 0 };
const row = (cells, width = 12) =>
  cells.map((cell) => String(cell).padEnd(width)).join('');
const average = (values) =>
  values.length
    ? values.reduce((total, value) => total + value, 0) / values.length
    : 0;

if (rows.length) {
  console.log(
    row([
      'attempt',
      'moves',
      'motion s',
      'phone',
      'phone s',
      'travel n',
      'travel s',
      'initial s',
      'sampling s',
    ]),
  );
  for (const attempt of rows) {
    console.log(
      row([
        attempt.attemptId.slice(0, 10),
        attempt.moves,
        seconds(event(attempt, 'movl').ms),
        attempt.phoneConfirmations,
        seconds(event(attempt, 'phone-confirmation').ms),
        event(attempt, 'point-travel').count,
        seconds(event(attempt, 'point-travel').ms),
        seconds(event(attempt, 'initial-search').ms),
        seconds(attempt.samplingMs),
      ]),
    );
  }
  console.log('');
  console.log(
    `attempts: ${rows.length}  avg sampling: ${seconds(average(rows.map((attempt) => attempt.samplingMs)))} s  ` +
      `avg moves: ${average(rows.map((attempt) => attempt.moves)).toFixed(1)}  ` +
      `avg phone confirmations: ${average(rows.map((attempt) => attempt.phoneConfirmations)).toFixed(1)}`,
  );
}

if (referenceRows.length) {
  if (rows.length) console.log('');
  console.log('reference positioning (one search per attempt)');
  console.log(
    row([
      'attempt',
      'bootstrap',
      'steps',
      'probe',
      'servo',
      'motion s',
      'observe s',
      'model s',
      'frame s',
      'markers s',
      'total s',
    ]),
  );
  for (const reference of referenceRows) {
    console.log(
      row([
        reference.attemptId.slice(0, 10),
        reference.ok ? (reference.bootstrap ? 'yes' : 'no') : 'FAILED',
        reference.servo.steps ?? reference.steps.length,
        reference.servo.probeSteps ?? 0,
        reference.servo.servoSteps ?? 0,
        seconds(reference.servo.moveMs ?? 0),
        seconds(reference.observeMs),
        seconds(reference.verifyMs),
        seconds(reference.captureMs),
        seconds(reference.markerWaitMs),
        seconds(reference.totalMs),
      ]),
    );
    if (!reference.ok && reference.failure)
      console.log(`  ! ${reference.failure}`);
  }
  const perStep = (pick) =>
    referenceRows.flatMap((reference) =>
      reference.steps.map((step) => Number(step[pick]) || 0),
    );
  const servoSteps = perStep('observeMs');
  console.log('');
  console.log(
    `searches: ${referenceRows.length}  ` +
      `avg observe/step: ${seconds(average(servoSteps))} s  ` +
      `avg motion/step: ${Math.round(average(perStep('moveMs')))} ms  ` +
      `avg total: ${seconds(average(referenceRows.map((reference) => reference.totalMs)))} s`,
  );
}

if (envelopeRows.length) {
  if (rows.length || referenceRows.length) console.log('');
  console.log('camera-side envelope');
  console.log(
    row(['attempt', 'path', 'result', 'moves', 'rounds', 'total s'], 18),
  );
  for (const envelope of envelopeRows) {
    console.log(
      row(
        [
          envelope.attemptId.slice(0, 10),
          envelope.path,
          envelope.ok ? 'ok' : 'failed',
          envelope.moves ?? '-',
          envelope.attempts ?? '-',
          seconds(envelope.totalMs),
        ],
        18,
      ),
    );
    const phases = Object.entries(envelope.phases ?? {}).map(
      ([phase, { count, ms }]) => `${phase} ${seconds(ms)}s (${count})`,
    );
    if (phases.length) console.log(`  ${phases.join('  ')}`);
    if (envelope.modelRequests !== undefined)
      console.log(`  model requests: ${envelope.modelRequests}`);
    if (envelope.inwardSearch) {
      const { moves, initialMarginPct, bestMarginPct } = envelope.inwardSearch;
      console.log(
        `  inward search: ${moves} moves, frame margin ${initialMarginPct.toFixed(1)}% to ${bestMarginPct.toFixed(1)}%`,
      );
    }
    if (envelope.projectionSupplementalSamples !== undefined)
      console.log(
        `  supplemental samples: ${envelope.viewRecoverySamples ?? 0} for view recovery, ${envelope.projectionSupplementalSamples} for screen projection`,
      );
    const shadow = envelope.markerShadow;
    if (shadow) {
      console.log(
        `  marker shadow: ${shadow.status} (${shadow.reason}), ${shadow.stops} stops, ${shadow.holdoutCount} holdouts`,
      );
      if (shadow.initialMarkerStop !== undefined || shadow.initialMarkerSkips)
        console.log(
          `  initial markers accepted at stop ${shadow.initialMarkerStop ?? '-'}, incomplete initial stops skipped: ${shadow.initialMarkerSkips}`,
        );
      if (shadow.independentStops !== undefined)
        console.log(
          `  independent tip readings available at ${shadow.independentStops} stops, unavailable at ${shadow.pageRecheckStops}`,
        );
      if (shadow.skippedTipStops)
        console.log(
          `  independent tip stops skipped for incomplete marker coverage: ${shadow.skippedTipStops}`,
        );
      if (shadow.supplementalTipReads !== undefined)
        console.log(
          `  supplemental current-pair tip reads attempted: ${shadow.supplementalTipReads}`,
        );
      if (shadow.finalTipReads)
        console.log(
          `  final background tip reads attempted: ${shadow.finalTipReads}`,
        );
      const candidate = shadow.candidateCheckpoint;
      if (candidate)
        console.log(
          `  first candidate: stop ${candidate.stop}, ready at ${seconds(candidate.readyElapsedMs)} s${candidate.readyAfterProbe ? ' (after full probe)' : ''}`,
        );
      const checkpoint = shadow.verifiedCheckpoint;
      if (checkpoint)
        console.log(
          `  first local verification: stop ${checkpoint.stop}, ready at ${seconds(checkpoint.readyElapsedMs)} s${checkpoint.readyAfterProbe ? ' (after full probe)' : `, model requests ${checkpoint.readyModelRequests ?? '-'}`}`,
        );
    }
    if (!envelope.ok && envelope.failure)
      console.log(`  ! ${envelope.failure}`);
  }
  console.log('');
  for (const path of new Set(envelopeRows.map((envelope) => envelope.path))) {
    const group = envelopeRows.filter((envelope) => envelope.path === path);
    const succeeded = group.filter((envelope) => envelope.ok).length;
    const durations = group
      .map((envelope) => envelope.totalMs)
      .sort((a, b) => a - b);
    const percentile = (p) => durations[Math.ceil(p * durations.length) - 1];
    console.log(
      `${path}: ${succeeded}/${group.length} succeeded  ` +
        `P50 ${seconds(percentile(0.5))} s  P90 ${seconds(percentile(0.9))} s  P95 ${seconds(percentile(0.95))} s`,
    );
  }
}
