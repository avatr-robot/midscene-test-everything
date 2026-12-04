import type {
  AssistedCalibrationState,
  CalibrationBatchState,
  CalibrationMotionPreview,
  CalibrationReferenceGuidance,
} from '@midscene/robotics-shared/assisted-contracts';
import { useEffect, useState } from 'react';
import { captureOperationLabels } from './components/robot-arm/ExplorationProgress';
import { referenceGuidanceLabel } from './components/robot-arm/ReferenceModelReading';
import { t } from './i18n';

type Stage = NonNullable<CalibrationBatchState['stage']>;

const stages: Record<Stage, [string, string?]> = {
  preparing: ['Preparing screen', 'Locate the screen reference'],
  'locating-reference': ['Locating the screen reference'],
  transferring: ['Transferring to the next screen'],
  sampling: ['Sampling screen contact'],
  'verifying-screen': ['Verifying the screen fit'],
  'awaiting-acceptance': [
    'Waiting for screen acceptance',
    'Accept and save this screen',
  ],
  returning: ['Returning to the safe position', 'Check screen visibility'],
  'checking-visibility': ['Checking screen visibility'],
  'fitting-boundaries': ['Fitting camera-side boundaries'],
};

const samplingPhases: Record<
  NonNullable<AssistedCalibrationState['automaticPhase']>,
  string
> = {
  local: 'Measuring local contact {0} / {1}',
  height: 'Measuring contact height {0} / {1}',
  grid: 'Sampling contact point {0} / {1}',
};

const motions: Record<CalibrationMotionPreview['kind'], string> = {
  lift: 'Raise the stylus',
  traverse: 'Move across the screen plane',
  lower: 'Lower the stylus',
  approach: 'Approach the screen',
  sample: 'Move to the sampling point',
  return: 'Return to the safe position',
};

function inferStage(session?: AssistedCalibrationState | null): Stage {
  switch (session?.stage) {
    case 'locating-reference':
    case 'positioning-boundary':
    case 'positioning':
      return 'locating-reference';
    case 'collecting':
    case 'reprobing':
      return 'sampling';
    case 'boundary-review':
    case 'returning':
    case 'verifying':
    case 'safety':
      return 'verifying-screen';
    case 'review':
      return 'awaiting-acceptance';
    case 'return-ready':
    case 'positioning-safe':
      return 'returning';
    default:
      return 'preparing';
  }
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function calibrationMotionText(motion: CalibrationMotionPreview) {
  const action = t(motions[motion.kind]);
  const amount = motion.heightChangeMm;
  const movement =
    amount !== undefined && Number.isFinite(amount)
      ? t('{0} · {1} mm', [action, Math.abs(amount).toFixed(1)])
      : action;
  return t(motion.status === 'moving' ? 'Moving · {0}' : 'Preflight · {0}', [
    movement,
  ]);
}

export function CalibrationRunningStatus({
  batch,
  session,
  guidance,
  motion,
  connectionError,
  statusStale,
  stopping,
}: {
  batch?: CalibrationBatchState;
  session?: AssistedCalibrationState | null;
  guidance?: CalibrationReferenceGuidance;
  motion?: CalibrationMotionPreview;
  connectionError?: string;
  statusStale?: boolean;
  stopping?: boolean;
}) {
  const recovery = guidance?.visionRecovery;
  const request = guidance?.visionRequest;
  const modelSummary =
    !stopping &&
    batch?.status !== 'stopping' &&
    !connectionError &&
    guidance &&
    !['ready', 'failed', 'checking-transfer'].includes(guidance.phase)
      ? guidance.modelSummary
      : undefined;
  const priorSummary =
    guidance?.phase === 'manual-placement' ||
    guidance?.phase === 'tracking-landing' ||
    guidance?.phase === 'checking-tracking-scene' ||
    Boolean(recovery) ||
    (modelSummary &&
      request?.startedAt !== undefined &&
      (modelSummary.request !== undefined
        ? request.count > modelSummary.request
        : request.startedAt > Date.parse(modelSummary.at)));
  const [now, setNow] = useState(Date.now);
  const timed = Boolean(
    batch?.startedAt ||
      batch?.phaseStartedAt ||
      request?.startedAt ||
      recovery?.status === 'retrying',
  );
  useEffect(() => {
    if (!timed) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [timed]);

  const stage =
    batch?.stage ??
    (guidance?.phase === 'checking-transfer'
      ? 'transferring'
      : guidance && guidance.phase !== 'ready' && !session?.capture
        ? 'locating-reference'
        : inferStage(session));
  const item = batch?.items[batch.currentIndex];
  const waiting = batch?.status === 'waiting';
  const [stageLabel, followingStage] = stages[stage];
  let label = t(stageLabel);
  let next = followingStage ? t(followingStage) : undefined;
  let detail: string | undefined;
  let operation: string | undefined;
  if (stage === 'preparing' && item?.status === 'preparing' && item.note) {
    const preparation = t(item.note);
    if (preparation !== label && preparation !== next) detail = preparation;
  }
  const capture = session?.capture;
  if (stage === 'sampling' && capture && capture.total > 0) {
    const automaticPhase = session?.automaticPhase;
    const phase = automaticPhase && samplingPhases[automaticPhase];
    if (phase && capture.index > 0)
      label = t(phase, [Math.min(capture.index, capture.total), capture.total]);
    if (capture.operation === 'recover')
      detail = t('Retrying this contact point');
    else if (capture.heightRecheck) detail = t('Repeating validation heights');
    else if (capture.operation)
      operation = t(captureOperationLabels[capture.operation]);
  }
  if (guidance && (stage === 'locating-reference' || stage === 'transferring'))
    label = referenceGuidanceLabel(guidance);
  if (stage === 'locating-reference' && guidance?.entryPreview) {
    detail = t(
      guidance.entryPreview.status === 'selected'
        ? 'Selected screen entrance'
        : 'Candidate screen entrance',
    );
  }
  if (stage === 'verifying-screen') {
    next = t(
      batch?.acceptance === 'manual'
        ? 'Review the screen result'
        : batch && batch.currentIndex + 1 < batch.items.length
          ? 'Move to the next screen'
          : 'Return to the safe position',
    );
  }
  if (stage === 'checking-visibility' && batch?.postponeBoundary)
    next = t('Fitting camera-side boundaries');

  let action = motion
    ? calibrationMotionText(motion)
    : (operation ?? (next && t('Next · {0}', [next])));
  if (stopping || batch?.status === 'stopping') {
    label = t('Stopping');
    action = t('Waiting for the robot to stop');
    detail = undefined;
  } else if (connectionError && (statusStale || (!recovery && !waiting))) {
    label = t('Screen status unavailable');
    action = t('Waiting for updated screen status');
    detail = undefined;
  } else if (recovery) {
    label = t(
      recovery.reason === 'timeout'
        ? 'The vision model timed out'
        : 'The vision model connection was interrupted',
    );
    action = t(
      recovery.status === 'waiting'
        ? 'Continue waiting for vision'
        : recovery.usingBackup
          ? 'Retrying with the backup vision model'
          : 'Retrying the vision model',
    );
    detail = t('Vision recovery attempt {0}', [recovery.attempt]);
  } else if (waiting) {
    if (batch?.postponeBoundary && item?.status === 'awaiting-placement') {
      const landingUnconfirmed = item.placementFallback === 'reference';
      label = t(
        landingUnconfirmed
          ? 'Landing unconfirmed'
          : 'Travel clearance unconfirmed',
      );
      action = t(
        landingUnconfirmed
          ? 'Retry reference positioning'
          : 'Retry the two-camera clearance check',
      );
    } else {
      label = t(stage === 'awaiting-acceptance' ? stageLabel : 'Waiting');
      action = t(item?.note ?? followingStage ?? 'Review the available action');
    }
    detail = undefined;
  }

  return (
    <div className="guided-running-status">
      <div className="guided-running-stage" aria-live="polite">
        <strong>{label}</strong>
        {detail && <span>{detail}</span>}
        {action && <span>{action}</span>}
      </div>
      {modelSummary?.text && (
        <p className="guided-running-model-summary">
          <strong>
            {t(
              priorSummary ? 'Previous model observation' : 'Model observation',
            )}
          </strong>
          <span>{modelSummary.text}</span>
        </p>
      )}
      {(timed || Boolean(request?.count)) && (
        <div className="guided-running-clock">
          {batch?.startedAt && (
            <span>{t('Elapsed {0}', [duration(now - batch.startedAt)])}</span>
          )}
          {batch?.phaseStartedAt && (
            <span>
              {t('This stage {0}', [duration(now - batch.phaseStartedAt)])}
            </span>
          )}
          {recovery?.status === 'retrying' ? (
            <span>
              {t('{0} seconds left to recover vision', [
                Math.max(0, Math.ceil((recovery.deadlineAt - now) / 1000)),
              ])}
            </span>
          ) : (
            request &&
            request.count > 0 && (
              <span>
                {request.startedAt
                  ? t('Vision check {0} · Waiting {1}', [
                      request.count,
                      duration(now - request.startedAt),
                    ])
                  : t('Vision requests {0}', [request.count])}
              </span>
            )
          )}
        </div>
      )}
    </div>
  );
}
