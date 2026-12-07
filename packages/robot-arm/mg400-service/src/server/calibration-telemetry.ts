import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CalibrationTechnicalModelReading,
  CalibrationTechnicalStageKey,
  CalibrationTechnicalStageReading,
  CalibrationTechnicalSummary,
} from '@midscene/robotics-shared/assisted-contracts';

interface Phase {
  row: CalibrationTechnicalStageReading;
  startedAt: number;
}

type ModelIdentity = Pick<
  CalibrationTechnicalModelReading,
  'provider' | 'modelName'
>;
type ModelRole = NonNullable<CalibrationTechnicalModelReading['role']>;

function countReasoningEffort(
  model: CalibrationTechnicalModelReading,
  effort: string | null,
  requests = 1,
) {
  model.reasoningEfforts ??= [];
  const efforts = model.reasoningEfforts;
  const existing = efforts.find((reading) => reading.effort === effort);
  if (existing) existing.requests += requests;
  else efforts.push({ effort, requests });
}

export class CalibrationTelemetry {
  private readonly startedAt = performance.now();
  private readonly rows = new Map<string, CalibrationTechnicalStageReading>();
  private readonly modelRows = new Map<
    string,
    CalibrationTechnicalModelReading
  >();
  private readonly modelRoles = new WeakMap<ModelIdentity, ModelRole>();
  private phase?: Phase;
  private foregroundElapsed: number;
  private backgroundElapsed?: number;
  private review?: Phase;
  private modelRequests: number;
  private modelTimeouts: number;
  private modelRetries: number;

  constructor(private readonly previous?: CalibrationTechnicalSummary) {
    this.foregroundElapsed = previous?.elapsedMs ?? 0;
    this.backgroundElapsed = previous?.backgroundMs;
    this.modelRequests = previous?.modelRequests ?? 0;
    this.modelTimeouts = previous?.modelTimeouts ?? 0;
    this.modelRetries = previous?.modelRetries ?? 0;
    for (const row of previous?.stages ?? [])
      this.rows.set(this.key(row.stage, row.screenId), { ...row });
    for (const prior of previous?.models ?? []) {
      const row = this.modelRow(prior, prior.role);
      row.requests += prior.requests;
      row.timeouts += prior.timeouts;
      row.retries += prior.retries;
      for (const reading of prior.reasoningEfforts ?? [])
        countReasoningEffort(row, reading.effort, reading.requests);
    }
    this.phase = { row: this.row('preparing'), startedAt: this.startedAt };
  }

  registerModel(model: ModelIdentity, role: ModelRole) {
    this.modelRoles.set(model, role);
  }

  transition(stage: CalibrationTechnicalStageKey, screenId?: string) {
    const phase = this.phase;
    if (
      !phase ||
      (stage === phase.row.stage && screenId === phase.row.screenId)
    )
      return;

    const now = performance.now();
    phase.row.durationMs += now - phase.startedAt;
    this.phase = { row: this.row(stage, screenId), startedAt: now };
  }

  finish() {
    if (!this.phase) return;

    const now = performance.now();
    this.phase.row.durationMs += now - this.phase.startedAt;
    this.foregroundElapsed += now - this.startedAt;
    this.phase = undefined;
  }

  startBoundaryReview() {
    if (this.review) return;

    this.finish();
    this.review = {
      row: this.row('boundary-review'),
      startedAt: performance.now(),
    };
  }

  finishBoundaryReview() {
    if (!this.review) return;

    const elapsed = performance.now() - this.review.startedAt;
    this.review.row.durationMs += elapsed;
    this.backgroundElapsed = (this.backgroundElapsed ?? 0) + elapsed;
    this.review = undefined;
  }

  snapshot(): CalibrationTechnicalSummary {
    const now = performance.now();
    const phase = this.phase;
    const review = this.review;
    const foreground =
      this.foregroundElapsed + (phase ? now - this.startedAt : 0);
    const background = review
      ? (this.backgroundElapsed ?? 0) + now - review.startedAt
      : this.backgroundElapsed;
    return {
      elapsedMs: Math.round(foreground),
      modelRequests: this.modelRequests,
      modelTimeouts: this.modelTimeouts,
      modelRetries: this.modelRetries,
      models: Array.from(this.modelRows.values(), (row) => ({
        ...row,
        ...(row.reasoningEfforts && {
          reasoningEfforts: row.reasoningEfforts.map((reading) => ({
            ...reading,
          })),
        }),
      })),
      ...(background !== undefined && { backgroundMs: Math.round(background) }),
      stages: Array.from(this.rows.values(), (row) => {
        const active =
          phase?.row === row ? phase : review?.row === row ? review : undefined;
        return {
          ...row,
          durationMs: Math.round(
            row.durationMs + (active ? now - active.startedAt : 0),
          ),
        };
      }),
      ...(this.previous?.cameras && { cameras: this.previous.cameras }),
    };
  }

  startModelRequest(
    model: ModelIdentity,
    retry: boolean,
    reasoningEffort: string | null,
  ): (() => void) | undefined {
    const phase = this.review ?? this.phase;
    if (!phase) return;

    const reading = this.modelRow(model, this.modelRoles.get(model));
    phase.row.modelRequests += 1;
    reading.requests += 1;
    countReasoningEffort(reading, reasoningEffort);
    this.modelRequests += 1;
    if (retry) {
      reading.retries += 1;
      this.modelRetries += 1;
    }

    let timedOut = false;
    return () => {
      if (timedOut) return;
      timedOut = true;
      reading.timeouts += 1;
      this.modelTimeouts += 1;
    };
  }

  private modelRow(model: ModelIdentity, role?: ModelRole) {
    const provider = model.provider.trim().toLowerCase();
    const modelName = model.modelName.trim();
    const key = JSON.stringify([provider, modelName, role]);
    let row = this.modelRows.get(key);
    if (!row) {
      row = { provider, modelName, role, requests: 0, timeouts: 0, retries: 0 };
      this.modelRows.set(key, row);
    }
    return row;
  }

  private key(stage: CalibrationTechnicalStageKey, screenId?: string) {
    return JSON.stringify([stage, screenId]);
  }

  private row(stage: CalibrationTechnicalStageKey, screenId?: string) {
    const key = this.key(stage, screenId);
    let row = this.rows.get(key);
    if (!row) {
      row = { stage, screenId, durationMs: 0, modelRequests: 0 };
      this.rows.set(key, row);
    }
    return row;
  }
}

const currentTelemetry = new AsyncLocalStorage<CalibrationTelemetry>();

export function runWithCalibrationTelemetry<T>(
  telemetry: CalibrationTelemetry,
  task: () => T,
): T {
  return currentTelemetry.run(telemetry, task);
}

export function startCalibrationModelRequest(
  model: ModelIdentity,
  retry: boolean,
  reasoningEffort: string | null,
) {
  return currentTelemetry
    .getStore()
    ?.startModelRequest(model, retry, reasoningEffort);
}
