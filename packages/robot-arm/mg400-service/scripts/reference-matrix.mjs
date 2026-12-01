#!/usr/bin/env node
/**
 * Read-only evidence collector for the reference-positioning search.
 *
 * Two halves, both read-only:
 *   snapshot  GETs /api/arm and /api/calibration-batch and appends the pose to
 *             work/reference-matrix/poses.jsonl, so a hand-placed start pose is
 *             on record before a search runs.
 *   report    Joins "Reference positioning timing" lines, the per-read
 *             reference-landing JSONs and the pose snapshots into one table, so
 *             a matrix of searches can be compared without re-reading logs by
 *             hand.
 *
 * No motion is commanded and no batch command is sent. `snapshot` performs GET
 * only; `report` touches the filesystem only.
 *
 * Usage:
 *   node scripts/reference-matrix.mjs snapshot [--url http://127.0.0.1:5173]
 *   node scripts/reference-matrix.mjs report [--since 2026-11-30T15:00] [--json]
 *   node scripts/reference-matrix.mjs report --out work/reference-matrix/r1.md
 */
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..');
const args = process.argv.slice(2);
const command = args.find((argument) => !argument.startsWith('--')) ?? 'report';
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(name);

const LOG_FILES = [
  path.join(here, '..', 'midscene_run', 'log', 'robot-arm-web-calibration.log'),
  path.join(repo, 'midscene_run', 'log', 'robot-arm-web-calibration.log'),
];
const LANDING_ROOTS = [
  path.join(repo, 'midscene_run', 'log', 'robot-arm'),
  path.join(here, '..', 'midscene_run', 'log', 'robot-arm'),
];
const WORK_DIR = path.join(repo, 'work', 'reference-matrix');
const POSES_FILE = path.join(WORK_DIR, 'poses.jsonl');

const REFERENCE_MARKER = 'Reference positioning timing ';
const LOG_STAMP = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+[+-]\d{2}:\d{2})\]/;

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

async function existing(files) {
  const found = [];
  for (const file of files) {
    try {
      await readFile(file, { encoding: 'utf8', flag: 'r' });
      found.push(file);
    } catch {
      // A missing log is normal: the service writes only what it ran.
    }
  }
  return found;
}

async function landingFiles(roots) {
  const files = [];
  for (const root of roots) {
    let sessions;
    try {
      sessions = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const landing = path.join(root, session.name, 'reference-landing');
      let attempts;
      try {
        attempts = await readdir(landing, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const attempt of attempts) {
        if (!attempt.isDirectory()) continue;
        const dir = path.join(landing, attempt.name);
        for (const entry of await readdir(dir)) {
          if (entry.endsWith('.json'))
            files.push({
              attemptId: attempt.name,
              file: path.join(dir, entry),
            });
        }
      }
    }
  }
  return files;
}

/** Per-read numbers that explain why a search stopped where it did. */
async function readAttempt(attemptId, files) {
  const reads = [];
  for (const { file } of files) {
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const landing = record?.reading?.landing;
    if (!landing?.point) continue;
    const diagnostics = landing.diagnostics ?? {};
    reads.push({
      capturedAt: Number(record.capturedAt) || 0,
      error: Math.hypot(landing.point.x - 500, landing.point.y - 500),
      sigma: landing.sigma
        ? 2 * Math.sqrt(Math.max(landing.sigma.xx, landing.sigma.yy))
        : undefined,
      radius: landing.measurementRadius,
      bias: landing.biasBound,
      degraded: landing.degraded === true,
      rejectedBy: diagnostics.rejectedBy,
      angle: diagnostics.angleDeg,
      sideMarkers: diagnostics.sideMarkerIds?.length,
      elevation: diagnostics.placement?.elevationDeg,
      ok: record?.reading?.ok === true,
    });
  }
  reads.sort((a, b) => a.capturedAt - b.capturedAt);
  const last = reads.at(-1);
  return {
    attemptId,
    reads: reads.length,
    last,
    rejected: [
      ...new Set(reads.map((read) => read.rejectedBy).filter(Boolean)),
    ],
  };
}

function failureClass(entry) {
  const failure = String(entry.failure ?? '');
  if (!failure) return 'ok';
  if (/distinguish the robot X and Y/i.test(failure)) return 'xy-degenerate';
  if (/travel clearance/i.test(failure)) return 'clearance';
  if (/camera.*marker|markers visible/i.test(failure)) return 'markers-lost';
  if (/did not move closer/i.test(failure)) return 'no-progress';
  if (/estimated landing range/i.test(failure)) return 'range-unfitted';
  if (/could not estimate where/i.test(failure)) return 'uncertain-abort';
  if (/could not confirm a hover/i.test(failure)) return 'hover-unconfirmed';
  const rejected = entry.read?.rejected?.at(-1);
  return rejected ? `rejected:${rejected}` : 'other';
}

async function poses() {
  try {
    const text = await readFile(POSES_FILE, 'utf8');
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

async function report() {
  const since = option('--since');
  const cutoff = since ? Date.parse(since) : 0;
  const logs = await existing(LOG_FILES);
  if (!logs.length) {
    console.error('No calibration log found.');
    process.exit(2);
  }
  const landingByAttempt = new Map();
  for (const file of await landingFiles(LANDING_ROOTS)) {
    if (!landingByAttempt.has(file.attemptId))
      landingByAttempt.set(file.attemptId, []);
    landingByAttempt.get(file.attemptId).push(file);
  }
  const recorded = await poses();

  const searches = [];
  for (const file of logs) {
    const text = await readFile(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes(REFERENCE_MARKER)) continue;
      const payload = payloadAfter(line, REFERENCE_MARKER);
      if (!payload?.attemptId) continue;
      const at = LOG_STAMP.exec(line)?.[1];
      const endedAt = at ? Date.parse(at) : 0;
      if (cutoff && endedAt && endedAt < cutoff) continue;
      searches.push({ ...payload, endedAt, source: file });
    }
  }
  searches.sort((a, b) => a.endedAt - b.endedAt);

  const rows = [];
  for (const entry of searches) {
    const files = landingByAttempt.get(entry.attemptId) ?? [];
    const attempt = await readAttempt(entry.attemptId, files);
    const startedAt = entry.endedAt - (Number(entry.totalMs) || 0);
    const pose = recorded
      .filter((sample) => sample.at <= startedAt)
      .sort((a, b) => b.at - a.at)[0];
    rows.push({
      attemptId: entry.attemptId,
      endedAt: entry.endedAt,
      at: new Date(entry.endedAt).toLocaleString('sv-SE'),
      ok: entry.ok !== false,
      quality: entry.quality,
      class: failureClass({ ...entry, read: attempt.last }),
      steps: entry.servo?.steps ?? entry.steps?.length ?? 0,
      probeSteps: entry.servo?.probeSteps,
      landingProbeSteps: entry.servo?.landingProbeSteps,
      seconds: Math.round((Number(entry.totalMs) || 0) / 1000),
      evidence: [
        ...new Set((entry.steps ?? []).map((step) => step.evidence)),
      ].filter(Boolean),
      pose: pose?.pose,
      read: attempt.last
        ? {
            error: Math.round(attempt.last.error * 10) / 10,
            spread:
              attempt.last.sigma === undefined
                ? undefined
                : Math.round(attempt.last.sigma * 10) / 10,
            radius:
              attempt.last.radius === undefined
                ? undefined
                : Math.round(attempt.last.radius * 10) / 10,
            bias: attempt.last.bias,
            angle:
              attempt.last.angle === undefined
                ? undefined
                : Math.round(attempt.last.angle * 10) / 10,
            sideMarkers: attempt.last.sideMarkers,
            elevation:
              attempt.last.elevation === undefined
                ? undefined
                : Math.round(attempt.last.elevation * 10) / 10,
            degraded: attempt.last.degraded,
            rejected: attempt.last.rejectedBy,
          }
        : undefined,
      reads: attempt.reads,
    });
  }

  const summary = {
    runs: rows.length,
    precise: rows.filter((row) => row.quality === 'precise').length,
    approximate: rows.filter((row) => row.quality === 'approximate').length,
    failed: rows.filter((row) => row.ok === false).length,
    medianSeconds: median(rows.map((row) => row.seconds)),
    failureClasses: countBy(
      rows.filter((row) => !row.ok),
      (row) => row.class,
    ),
  };

  if (flag('--json')) {
    console.log(JSON.stringify({ summary, rows }, null, 2));
    return;
  }
  const table = [
    '| 结束时间 | 起点位姿 (x, y, z) | 结果 | 质量 | 失败分类 | 步数 | 秒 | 末次误差 | 2σ | bias | 夹角 | 平视mk | 俯角 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) =>
      [
        row.at,
        row.pose
          ? `${fmt(row.pose.x)}, ${fmt(row.pose.y)}, ${fmt(row.pose.z)}`
          : '—',
        row.ok ? 'ok' : 'fail',
        row.quality ?? '—',
        row.class,
        `${row.steps}${row.landingProbeSteps ? ` (probe ${row.landingProbeSteps})` : ''}`,
        row.seconds,
        fmt(row.read?.error),
        fmt(row.read?.spread ?? row.read?.radius),
        fmt(row.read?.bias),
        row.read?.angle === undefined ? '—' : `${row.read.angle}°`,
        row.read?.sideMarkers ?? '—',
        row.read?.elevation === undefined ? '—' : `${row.read.elevation}°`,
      ].join(' | '),
    ),
  ].map((line, index) =>
    index < 2
      ? line
      : `| ${line.replace(/^\|\s?/, '').replace(/\s?\|$/, '')} |`,
  );

  const output = [
    '# Reference positioning matrix',
    '',
    `runs ${summary.runs} · precise ${summary.precise} · approximate ${summary.approximate} · failed ${summary.failed} · median ${summary.medianSeconds}s`,
    '',
    ...table,
    '',
    '## Failure classes',
    '',
    ...Object.entries(summary.failureClasses).map(
      ([name, count]) => `- ${name}: ${count}`,
    ),
    '',
    '## Attempt ids',
    '',
    ...rows.map((row) => `- ${row.attemptId} · ${row.class}`),
    '',
  ].join('\n');

  const out = option('--out');
  if (out) {
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeFile(path.resolve(out), `${output}\n`);
    console.log(`wrote ${path.resolve(out)}`);
  }
  console.log(output);
}

function fmt(value) {
  return value === undefined || value === null
    ? '—'
    : `${Math.round(value * 10) / 10}`;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

function countBy(items, pick) {
  const counts = {};
  for (const item of items) {
    const key = pick(item) ?? 'other';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** GET only: the pose is read from the controller, nothing is commanded. */
async function snapshot() {
  const url = option('--url', 'http://127.0.0.1:5173').replace(/\/$/, '');
  const read = async (pathname) => {
    const response = await fetch(`${url}${pathname}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`${pathname} → ${response.status}`);
    return response.json();
  };
  const [arm, batch] = await Promise.all([
    read('/api/arm'),
    read('/api/calibration-batch').catch(() => ({ batch: null })),
  ]);
  const state = arm?.runtime?.state ?? arm?.state ?? {};
  const pose = state.pose?.positionMm;
  if (!pose) throw new Error('The controller did not report a pose.');
  const row = {
    at: Date.now(),
    pose: {
      x: Number(pose.x),
      y: Number(pose.y),
      z: Number(pose.z),
    },
    moving: state.moving === true,
    paused: state.paused === true,
    dragMode: state.dragMode === true,
    emergencyStop: state.status?.emergencyStop,
    batchId: batch?.batch?.id,
    batchStatus: batch?.batch?.status,
    currentIndex: batch?.batch?.currentIndex,
  };
  await mkdir(WORK_DIR, { recursive: true });
  await appendFile(POSES_FILE, `${JSON.stringify(row)}\n`);
  console.log(
    `pose ${row.pose.x.toFixed(2)}, ${row.pose.y.toFixed(2)}, ${row.pose.z.toFixed(2)} · moving ${row.moving} · batch ${row.batchStatus ?? 'none'}`,
  );
}

if (command === 'snapshot') await snapshot();
else if (command === 'report') await report();
else if (command === 'poses') {
  console.log(JSON.stringify(await poses(), null, 2));
} else {
  console.error(
    'Usage: reference-matrix.mjs <snapshot|report|poses> [options]',
  );
  process.exit(2);
}
