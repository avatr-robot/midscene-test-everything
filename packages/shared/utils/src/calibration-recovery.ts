/** Structured recovery decisions for unattended screen calibration. */

export const CALIBRATION_RECOVERY_STRATEGIES = [
  'reobserve',
  'retry-point',
  'retry-height',
  'retry-screen',
  'switch-standard',
  'abort',
] as const;

export type CalibrationRecoveryStrategy =
  (typeof CALIBRATION_RECOVERY_STRATEGIES)[number];

export interface CalibrationRecoveryFailure {
  code: string;
  message: string;
  status?: number;
  details?: Record<string, unknown>;
}

export interface CalibrationRecoveryHistoryEntry {
  strategy: CalibrationRecoveryStrategy;
  outcome: 'success' | 'failure';
  failureCode?: string;
  at: string;
}

export interface CalibrationRecoveryStrategyStats {
  successes: number;
  failures: number;
}

export interface CalibrationRecoveryEvidence {
  version: 1;
  observedAt: string;
  calibrationSessionId?: string;
  deviceId?: string;
  robotProfileId: string;
  toolProfileId: string;
  stage: string;
  failure: CalibrationRecoveryFailure;
  progress: {
    phase?: string;
    targetId?: string;
    directionSamples: number;
    heightSamples: number;
    gridSamples: number;
  };
  measurements?: {
    progress?: {
      mode?: string;
      index?: number;
      total?: number;
      target?: { id: string; point: { x: number; y: number } };
      operation?: string;
    };
    recentPoints?: Array<{
      point?: { x: number; y: number };
      positionMm?: { x: number; y: number; z: number };
      purpose?: string;
      readings?: number;
      tipSpreadMm?: number;
      touchSpreadPx?: number;
    }>;
    slideRecoveries?: Array<{
      targetId?: string;
      phase?: string;
      cause?: string;
      predictedPressZMm?: number;
      predictedSurfaceZMm?: number;
      measuredContactZMm?: number;
      measuredHeightIntervalMm?: [number, number];
      measuredPressZMm?: number;
      moves?: number;
      switchedToVertical?: boolean;
    }>;
  };
  budgets: {
    recoveryAttempts: number;
    maxRecoveryAttempts: number;
    sameStrategyAttempts: number;
    maxSameStrategyAttempts: number;
  };
  history: CalibrationRecoveryHistoryEntry[];
  strategyStats?: Partial<
    Record<CalibrationRecoveryStrategy, CalibrationRecoveryStrategyStats>
  >;
}

export interface CalibrationRecoveryDecision {
  strategy: CalibrationRecoveryStrategy;
  reason: string;
  confidence?: number;
}

export interface CalibrationRecoveryOutcome {
  evidence: CalibrationRecoveryEvidence;
  decision: CalibrationRecoveryDecision;
  outcome: 'success' | 'failure';
  failure?: CalibrationRecoveryFailure;
}

const strategies = new Set<string>(CALIBRATION_RECOVERY_STRATEGIES);

/**
 * Validate one model-authored recovery decision.
 * @param value - untrusted parsed model output.
 * @returns a detached decision with a bounded explanation and confidence.
 */
export function normalizeCalibrationRecoveryDecision(
  value: unknown,
): CalibrationRecoveryDecision | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const strategy = record.strategy;
  const reason = record.reason;
  if (
    typeof strategy !== 'string' ||
    !strategies.has(strategy) ||
    typeof reason !== 'string' ||
    !reason.trim()
  )
    return undefined;
  const confidence =
    typeof record.confidence === 'number' && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : undefined;
  return {
    strategy: strategy as CalibrationRecoveryStrategy,
    reason: reason.trim().slice(0, 600),
    ...(confidence === undefined ? {} : { confidence }),
  };
}

/**
 * List strategies that cannot risk making the observed failure worse.
 * @param failureCode - stable calibration failure code.
 * @returns strategies allowed for the failure class.
 */
export function calibrationRecoveryStrategiesFor(
  failureCode: string,
): readonly CalibrationRecoveryStrategy[] {
  if (failureCode === 'TOUCH_SAFETY_LIMIT')
    return ['switch-standard', 'retry-screen', 'abort'];
  if (failureCode === 'SCREEN_TILT_UNSUPPORTED')
    return ['retry-height', 'switch-standard', 'retry-screen', 'abort'];
  if (failureCode === 'CALIBRATION_QUALITY')
    return ['retry-height', 'switch-standard', 'retry-screen', 'abort'];
  if (failureCode === 'VISION_UNAVAILABLE')
    return ['reobserve', 'retry-point', 'retry-screen', 'abort'];
  return CALIBRATION_RECOVERY_STRATEGIES;
}
