import type {
  CalibrationBatchCommand,
  CalibrationBatchPlan,
  CalibrationBatchState,
  CalibrationMarkerProbeShadowSummary,
  CalibrationQualityReading,
  WorkstationScreenState,
} from '@midscene/robotics-shared/assisted-contracts';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Modal,
  Popconfirm,
  Popover,
  Space,
  Switch,
  Table,
  Typography,
} from 'antd';
import {
  type ReactNode,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  focusEyeLevelCamera,
  isTransientCameraRequestError,
} from '../../../cameras';
import {
  loadBackupVlmModelSettings,
  loadVlmModelSettings,
} from '../../../components/robot-arm/vlm-model-settings';
import type { BatchClient as RobotArmApi } from '../../batch-client';
import { calibrationErrorText, t } from '../../i18n';
import { batchAnnouncements, speakCalibration } from '../../voice/calibration';
import { CalibrationQualityWarnings } from './CalibrationQualityWarnings';
import { CalibrationTechnicalDetails } from './CalibrationTechnicalDetails';

const active = (batch: CalibrationBatchState | null | undefined) =>
  Boolean(batch && ['running', 'waiting', 'stopping'].includes(batch.status));
const markerProbeReasons: Record<string, string> = {
  'incomplete-screen-mappings': 'The full screen group has not been mapped',
  'capture-changed':
    'The two-camera capture settings or tool orientation changed',
  'marker-read-failed': 'Page marker detection failed',
  'last-marker-frame-unchecked': 'The final camera pair could not be checked',
  'probe-incomplete': 'The boundary probe ended before the comparison finished',
  'fixed-camera-reused':
    'The existing fixed-camera geometry was verified and reused',
  'waiting-for-markers': 'Waiting for fresh markers in both views',
  'markers-unavailable':
    'A usable marker reading is unavailable for this camera pair',
  'marker-coverage':
    'The visible markers do not cover enough of the page for an independent check',
  'marker-fit': 'The marker projection failed the page check',
  'marker-drift': 'The camera view of the page shifted',
  'context-changed': 'The camera settings or screen mapping changed',
  'invalid-observation': 'The camera frame or tip coordinates are unusable',
  'anchor-coverage': 'Three well-spaced tip positions are needed',
  'height-changed': 'The tip moved off the probe plane',
  'awaiting-holdouts': 'Waiting for independent tip positions',
  'holdout-error': 'The prediction missed an independent tip reading',
  'unstable-direction': 'The direction toward a camera is unstable',
  'unstable-screen-projection': 'The projected screen corners are unstable',
  'unstable-boundary': 'The candidate boundary is unstable',
  'outside-candidate-envelope':
    'The measured tip is outside the candidate boundary',
  'singular-geometry': 'The observed geometry cannot define a projection',
};

function MarkerProbeNote({
  result,
}: { result?: CalibrationMarkerProbeShadowSummary }) {
  if (!result) return null;
  const reason = result.reason && markerProbeReasons[result.reason];
  let message: string;
  if (result.reason === 'fixed-camera-reused')
    message = t(markerProbeReasons['fixed-camera-reused']);
  else if (result.status === 'verified')
    message = t(
      'Marker candidate passed local checks. The normal probe determines the boundary.',
    );
  else if (result.status === 'candidate')
    message = t('Marker projection fitted · Independent tip checks {0}/2', [
      result.holdoutCount ?? 0,
    ]);
  else if (result.status === 'rejected')
    message = t('Marker candidate unavailable · {0}', [
      t(reason ?? 'The independent checks did not pass'),
    ]);
  else
    message = t('Checking marker geometry · {0}', [
      t(reason ?? 'Waiting for fresh markers in both views'),
    ]);
  return <div className="robot-batch-note">{message}</div>;
}
const recoveryLabels: Record<string, string> = {
  'recovering-phone': 'Reconnecting to the calibration page…',
  'retrying-verification': 'Resuming boundary verification…',
  'retrying-point': 'Resuming fast sampling at the interrupted point…',
  'retrying-height': 'Repeating fast height measurement…',
  'retrying-screen': 'Restarting fast sampling from the reference position…',
};
const itemLabels: Record<string, string> = {
  pending: 'Pending',
  preparing: 'Preparing screen',
  transferring: 'Transferring to screen',
  exploring: 'Exploring screen',
  'awaiting-mapping': 'Waiting for page mapping',
  'awaiting-placement': 'Waiting for stylus placement',
  'awaiting-acceptance': 'Waiting for calibration acceptance',
  'awaiting-boundary-review': 'Review calibration measurements',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
  skipped: 'Skipped',
  running: 'Running',
  waiting: 'Waiting',
  stopping: 'Stopping',
};
const describeCause = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
const visibilityPercent = (fraction: number | undefined) =>
  fraction === undefined ? '—' : `${Math.floor(fraction * 1000) / 10}%`;
type ParkingVisibility = NonNullable<
  CalibrationBatchState['sharedParkingFailureVisibility']
>;
function visibilityAssessment(screen: ParkingVisibility['screens'][number]) {
  if (screen.clear) return t('Screen visibility passed');
  if (screen.reason === 'glare') return t('Possible glare');
  if (screen.assessment === 'insufficient-evidence')
    return t('Unreliable screen pattern');
  if (screen.assessment === 'suspected-occlusion')
    return t('Possible obstruction');
  return t('Screen visibility did not pass');
}

function ParkingVisibilityFailure({
  evidence,
  items,
}: {
  evidence: ParkingVisibility;
  items: CalibrationBatchState['items'];
}) {
  const name = (id: string) =>
    items.find((item) => item.deviceId === id)?.name ?? id;
  return (
    <>
      <ul>
        {evidence.screens
          .filter((screen) => !screen.clear)
          .map((screen) => (
            <li key={screen.id}>
              {name(screen.id)} · {visibilityAssessment(screen)} ·{' '}
              {visibilityPercent(screen.visibleFraction)}
            </li>
          ))}
      </ul>
      {!!evidence.attempts?.length && (
        <details>
          <summary>{t('Visibility check attempts')}</summary>
          <ol>
            {evidence.attempts.map(({ pattern, exposure, screens }, index) => (
              <li key={index}>
                {t(
                  pattern === 'checkerboard'
                    ? 'Checkerboard'
                    : 'Offset contrast',
                )}
                {exposure &&
                  ` · ${t('Exposure {0} → {1}', [exposure.previous, exposure.reduced])}`}
                <ul>
                  {screens.map((screen) => (
                    <li key={screen.id}>
                      {name(screen.id)} · {visibilityAssessment(screen)} ·{' '}
                      {visibilityPercent(screen.visibleFraction)}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </details>
      )}
    </>
  );
}
type CalibrationTone = 'wait' | 'idle' | 'ok' | 'warn' | 'error';

function calibrationStatus(
  calibrated: boolean,
  cameraMappingChanged = false,
): {
  tone: CalibrationTone;
  label: string;
} {
  if (cameraMappingChanged)
    return {
      tone: 'warn',
      label: t('Camera mapping changed · Recalibration required'),
    };
  return calibrated
    ? { tone: 'ok', label: t('Calibrated') }
    : { tone: 'idle', label: t('Not calibrated') };
}
/** Compact per-screen state for the detected-screen cards. */
function screenStatus(screen: WorkstationScreenState): {
  tone: CalibrationTone;
  label: string;
} {
  switch (screen.status) {
    case 'unavailable':
      return { tone: 'error', label: t('Unavailable') };
    case 'mapping-required':
      return { tone: 'warn', label: t('Page mapping required') };
    case 'acceptance-required':
      return { tone: 'warn', label: t('Acceptance required') };
    case 'unconfigured':
      return { tone: 'idle', label: t('Not configured') };
    default:
      return calibrationStatus(
        screen.status === 'ready' && Boolean(screen.calibrationProfileId),
        screen.status === 'camera-mapping-changed',
      );
  }
}

function itemTone(status: string): CalibrationTone {
  if (status === 'completed') return 'ok';
  if (['failed', 'stopped'].includes(status)) return 'error';
  if (['pending', 'skipped'].includes(status)) return 'idle';
  if (['awaiting-acceptance', 'awaiting-boundary-review'].includes(status))
    return 'warn';
  return 'wait';
}

function BatchQualityPopover({
  warnings,
}: {
  warnings: CalibrationQualityReading[];
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <Popover
      trigger="click"
      placement="right"
      open={open}
      onOpenChange={setOpen}
      content={
        <div className="robot-batch-quality-popover">
          <CalibrationQualityWarnings
            warnings={warnings}
            advisory
            onDismiss={dismiss}
          />
        </div>
      }
    >
      <button
        ref={trigger}
        type="button"
        className="robot-batch-quality"
        aria-expanded={open}
      >
        {t('Quality warning')} · {warnings.length}
      </button>
    </Popover>
  );
}

export interface CalibrationBatchPanelHandle {
  /** Opens the batch confirmation for the current camera. */
  open: () => void;
}

/**
 * Multi-screen automatic calibration.
 *
 * The section is informational plus the running queue: the primary action lives
 * in the workspace footer, and the confirmation dialog carries the safety
 * acknowledgements. The server plans the screen order.
 */
export const CalibrationBatchPanel = forwardRef<
  CalibrationBatchPanelHandle,
  {
    api: RobotArmApi;
    cameraId?: string;
    /** Dual-camera batches verify a VLM reference model before starting. */
    dualCameraMode: boolean;
    /** Screen selected in the workspace; it becomes the first batch screen. */
    firstScreenId?: string;
    /** Screens of the selected camera, already fetched by the workspace. */
    screens: readonly WorkstationScreenState[];
    /** Batch that had completed before the current screen list was read. */
    screenStatesBatchId?: string;
    selectableScreenIds?: readonly string[];
    pendingScreenId?: string;
    screenSelectionDisabled: boolean;
    onSelectScreen(screenId: string): void;
    showBatchResults: boolean;
    stopTarget?: HTMLElement | null;
    actionTarget?: HTMLElement | null;
    drawLogo: boolean;
    disabled: boolean;
    onChanged?: () => void | Promise<void>;
    onBoundaryPreviewChanged?: () => void;
    /** Undefined leaves the last snapshot in place while a read is unavailable. */
    onBatchSnapshot?: (
      snapshot: CalibrationBatchState | null | undefined,
      readError?: string,
    ) => void;
    debugDrawing?: ReactNode;
    calibrationOptions?: ReactNode;
    /** Live robot Drag Mode state for the positioning switch. */
    dragMode?: boolean;
  }
>(function CalibrationBatchPanel(
  {
    api,
    cameraId,
    dualCameraMode,
    firstScreenId,
    screens,
    screenStatesBatchId,
    selectableScreenIds,
    pendingScreenId,
    screenSelectionDisabled,
    onSelectScreen,
    showBatchResults,
    stopTarget,
    actionTarget,
    drawLogo,
    disabled,
    onChanged,
    onBoundaryPreviewChanged,
    onBatchSnapshot,
    debugDrawing,
    calibrationOptions,
    dragMode,
  },
  ref,
) {
  const { message } = App.useApp();
  const [batch, setBatch] = useState<CalibrationBatchState | null>();
  const latestBatch = useRef<CalibrationBatchState | null>();
  const applyBatch = (result: CalibrationBatchState | null) => {
    if (latest.current.api !== api || latest.current.cameraId !== cameraId)
      return false;
    const previous = latestBatch.current;
    if (
      result &&
      previous?.id === result.id &&
      result.revision < previous.revision
    )
      return false;
    latestBatch.current = result;
    setBatch(result);
    latest.current.onBatchSnapshot?.(result);
    return true;
  };
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const debug =
    batch?.cameraId === cameraId ? batch?.sharedParkingDebug : undefined;
  const debugging = debug?.status === 'running' || debug?.status === 'stopping';
  const [review, setReview] = useState<{
    plan: CalibrationBatchPlan;
    api: RobotArmApi;
    firstScreenId?: string;
  }>();
  const plan =
    review &&
    review.api === api &&
    review.firstScreenId === firstScreenId &&
    review.plan.cameraId === cameraId
      ? review.plan
      : undefined;
  const planRequest = useRef<AbortController>();
  const preflight = useRef<AbortController>();
  const submittingStart = useRef(false);
  const [isSubmittingStart, setIsSubmittingStart] = useState(false);
  const [deletedCalibrations, setDeletedCalibrations] = useState<string[]>([]);
  const [confirmedPlan, setConfirmedPlan] = useState<CalibrationBatchPlan>();
  const setupConfirmed = plan !== undefined && confirmedPlan === plan;
  const [manualAcceptance, setManualAcceptance] = useState(false);
  useEffect(() => {
    setReview(undefined);
    setConfirmedPlan(undefined);
    return () => {
      preflight.current?.abort();
      planRequest.current?.abort();
    };
  }, [api, cameraId, firstScreenId]);
  const currentContext = {
    api,
    cameraId,
    firstScreenId,
    disabled,
    onChanged,
    onBatchSnapshot,
  };
  const latest = useRef(currentContext);
  latest.current = currentContext;
  const signature = useRef('');
  const mounted = useRef(true);
  const landingRetries = useRef<{ batchId: string; count: number }>({
    batchId: '',
    count: 0,
  });
  useEffect(() => {
    const item = batch?.items[batch.currentIndex];
    if (
      !batch ||
      batch.status !== 'waiting' ||
      !batch.postponeBoundary ||
      item?.status !== 'awaiting-placement' ||
      item.placementFallback !== 'reference'
    )
      return;
    if (landingRetries.current.batchId !== batch.id)
      landingRetries.current = { batchId: batch.id, count: 0 };
    if (landingRetries.current.count >= 2) return;
    landingRetries.current.count += 1;
    void api
      .calibrationBatchCommand(
        batch.id,
        { action: 'retry', revision: batch.revision },
        batch.automaticReference ? loadVlmModelSettings() : undefined,
      )
      .then((next) => {
        if (mounted.current) applyBatch(next);
      })
      .catch((cause) => {
        if (mounted.current) setError(describeCause(cause));
      });
  }, [
    api,
    applyBatch,
    batch?.automaticReference,
    batch?.currentIndex,
    batch?.id,
    batch?.items,
    batch?.postponeBoundary,
    batch?.revision,
    batch?.status,
  ]);
  const focusedCamera = useRef<string>();
  const busyBatch = active(batch) || debugging;
  const completedPostCalibrationBoundary =
    batch?.cameraId === cameraId &&
    batch.postponeBoundary &&
    batch.status === 'completed'
      ? batch.postCalibrationBoundary
      : undefined;
  useEffect(() => {
    if (completedPostCalibrationBoundary) onBoundaryPreviewChanged?.();
  }, [batch?.id, completedPostCalibrationBoundary, onBoundaryPreviewChanged]);
  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let pending = false;
    const polling = new AbortController();
    const announce = batchAnnouncements();
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.calibrationBatch(
          AbortSignal.any([polling.signal, AbortSignal.timeout(6000)]),
        );
        if (disposed || !applyBatch(result)) return;
        setReadError(undefined);
        announce(result);
        const current = result?.items[result.currentIndex];
        const next = `${result?.id}:${current?.deviceId}:${current?.screenProfileId}:${current?.calibrationProfileId}:${result?.status}:${result?.sharedParkingDebug?.status}`;
        if (signature.current !== next) {
          signature.current = next;
          const refreshWorkspace = latest.current.onChanged;
          if (refreshWorkspace)
            void Promise.resolve()
              .then(refreshWorkspace)
              .catch((cause) => {
                if (!disposed) setError(describeCause(cause));
              });
        }
      } catch (cause) {
        if (!disposed) {
          const reason = describeCause(cause);
          setReadError(reason);
          latest.current.onBatchSnapshot?.(undefined, reason);
        }
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => {
      disposed = true;
      mounted.current = false;
      polling.abort();
      clearInterval(timer);
    };
  }, [api, cameraId]);
  const focusScreenId =
    screens.find(({ screenId }) => screenId === firstScreenId)?.screenId ??
    screens[0]?.screenId;
  useEffect(() => {
    if (
      !cameraId ||
      !focusScreenId ||
      disabled ||
      busyBatch ||
      focusedCamera.current === cameraId
    )
      return;
    let disposed = false;
    focusedCamera.current = cameraId;
    void focusEyeLevelCamera(cameraId, focusScreenId, true).catch((cause) => {
      if (focusedCamera.current === cameraId) focusedCamera.current = undefined;
      if (disposed || isTransientCameraRequestError(cause)) return;
      setError(
        t('Eye-level focus adjustment failed: {0}', [describeCause(cause)]),
      );
    });
    return () => {
      disposed = true;
    };
  }, [cameraId, focusScreenId, disabled, busyBatch]);
  const perform = async (work: () => Promise<unknown>) => {
    setWorking(true);
    setError(undefined);
    try {
      await work();
      if (mounted.current) {
        const result = await api.calibrationBatch();
        if (mounted.current && applyBatch(result))
          await latest.current.onChanged?.();
      }
    } catch (cause) {
      if (mounted.current) setError(describeCause(cause));
    } finally {
      if (mounted.current) setWorking(false);
    }
  };
  const openPlan = () => {
    if (!cameraId || disabled || busyBatch || working || planRequest.current)
      return;
    const request = new AbortController();
    planRequest.current = request;
    setError(undefined);
    const current = () =>
      mounted.current &&
      !request.signal.aborted &&
      latest.current.api === api &&
      latest.current.cameraId === cameraId &&
      latest.current.firstScreenId === firstScreenId;
    void (async () => {
      try {
        const next = await api.calibrationBatchPlan(
          cameraId,
          dualCameraMode ? firstScreenId : undefined,
          request.signal,
          dualCameraMode,
        );
        if (!current()) return;
        if (dualCameraMode && !next.postponeBoundary)
          throw new Error(t('The requested batch plan is unavailable.'));
        setReview({ plan: next, api, firstScreenId });
        setConfirmedPlan(undefined);
        setManualAcceptance(false);
      } catch (cause) {
        if (current()) setError(describeCause(cause));
      } finally {
        if (planRequest.current === request) planRequest.current = undefined;
      }
    })();
  };
  useImperativeHandle(ref, () => ({ open: openPlan }), [
    api,
    disabled,
    working,
    busyBatch,
    cameraId,
    dualCameraMode,
    firstScreenId,
  ]);
  const closePlan = () => {
    if (submittingStart.current) return;
    planRequest.current?.abort();
    preflight.current?.abort();
    setReview(undefined);
    setConfirmedPlan(undefined);
  };
  const start = () =>
    void perform(async () => {
      if (preflight.current) return;
      if (
        !plan ||
        !cameraId ||
        plan.cameraId !== cameraId ||
        disabled ||
        busyBatch ||
        !setupConfirmed ||
        plan.motionBlockedReason ||
        planRequest.current
      )
        throw new Error(
          t('Review the calibration plan again before starting.'),
        );
      let referenceModel: ReturnType<typeof loadVlmModelSettings> = undefined;
      let backup: ReturnType<typeof loadBackupVlmModelSettings> = undefined;
      let checked:
        | Awaited<ReturnType<RobotArmApi['checkReferenceModel']>>
        | undefined;
      let backupReady = false;
      let usingBackup = false;
      const abort = new AbortController();
      preflight.current = abort;
      try {
        if (dualCameraMode) {
          referenceModel = loadVlmModelSettings();
          if (!referenceModel)
            throw new Error(t('Complete the VLM model settings first.'));
          backup = loadBackupVlmModelSettings();
          checked = await api.checkReferenceModel(
            referenceModel,
            backup,
            abort.signal,
          );
          if (
            abort.signal.aborted ||
            !mounted.current ||
            latest.current.api !== api ||
            latest.current.cameraId !== cameraId ||
            latest.current.firstScreenId !== firstScreenId ||
            latest.current.disabled
          )
            return;
          if (!checked.ok)
            throw new Error(
              t(
                'Both models failed their checks. Primary model {0} Backup model {1}',
                [
                  calibrationErrorText(checked.primaryError),
                  calibrationErrorText(checked.backupError),
                ],
              ),
            );
          if (checked.backupError)
            void message.warning(
              t('Backup model unavailable for this batch. {0}', [
                calibrationErrorText(checked.backupError),
              ]),
            );
          if (checked.usingBackup)
            void message.info(
              t(
                'The primary model failed its check. Starting with the backup model.',
              ),
            );
          backupReady = Boolean(checked.backupReady);
          usingBackup = Boolean(checked.usingBackup);
        }
        submittingStart.current = true;
        setIsSubmittingStart(true);
        speakCalibration('batchNext', 2);
        await api.startCalibrationBatch({
          planVersion: plan.version,
          cameraId,
          auto: true as const,
          horizontalConfirmed: true,
          compliantSetupConfirmed: true,
          samplingMode: 'slide' as const,
          postponeBoundary: dualCameraMode,
          drawLogo,
          ...(dualCameraMode
            ? {
                firstScreenId,
                routeClearConfirmed: true,
                referenceModel,
                referenceBackupModel: backupReady ? backup : undefined,
                startWithBackup: usingBackup,
              }
            : {}),
          ...(manualAcceptance ? { acceptance: 'manual' as const } : {}),
        });
        setReview(undefined);
        setConfirmedPlan(undefined);
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      } finally {
        submittingStart.current = false;
        if (mounted.current) setIsSubmittingStart(false);
        preflight.current = undefined;
      }
    });
  const command = (
    action: CalibrationBatchCommand['action'],
    assertedClearance = false,
  ) => {
    if (!batch) return;
    void perform(() => {
      if (action === 'enter-drag') speakCalibration('beforeDrag', 2);
      if (
        action === 'continue' &&
        batch.items[batch.currentIndex]?.status === 'awaiting-boundary-review'
      )
        speakCalibration('autoVerifying', 2);
      else if (
        (action === 'retry' && !parkingOnly) ||
        action === 'skip' ||
        (action === 'continue' &&
          batch.items[batch.currentIndex]?.status === 'awaiting-placement')
      )
        speakCalibration('batchNext', 2);
      return api.calibrationBatchCommand(
        batch.id,
        {
          action,
          revision: batch.revision,
          ...(assertedClearance && { assertedClearance }),
        },
        batch.automaticReference && (action === 'retry' || action === 'skip')
          ? loadVlmModelSettings()
          : undefined,
      );
    });
  };
  const row = batch?.items[batch.currentIndex];
  const parkingOnly = Boolean(
    batch?.usesSharedSafePosition &&
      batch.items.some((item) => item.status === 'completed') &&
      batch.items.every((item) =>
        ['completed', 'skipped'].includes(item.status),
      ),
  );
  const isActive = active(batch);
  const visibleError = error ?? (isActive ? undefined : readError);
  const visionRecovery =
    isActive &&
    batch?.status !== 'stopping' &&
    batch?.referenceGuidance?.screenId === row?.deviceId
      ? batch?.referenceGuidance?.visionRecovery
      : undefined;
  const waitingForBatchOperatorInput =
    batch?.status === 'waiting' && !visionRecovery;
  const compactQueue = isActive && Boolean(actionTarget || stopTarget);
  const parkingInProgress = parkingOnly && batch?.status === 'running';
  const retryNeedsParkingConfirmation = batch?.parkingRetryNeedsConfirmation;
  const retryButton = (
    <Button
      type={!isActive && !parkingOnly ? 'primary' : 'default'}
      className={!isActive && !parkingOnly ? 'calib-primary' : undefined}
      disabled={working || disabled}
      onClick={
        retryNeedsParkingConfirmation ? undefined : () => command('retry')
      }
    >
      {t(parkingOnly ? 'Retry parking' : 'Retry This Screen')}
    </Button>
  );
  const stopButton = isActive && (
    <Button danger className="calib-danger" onClick={() => command('stop')}>
      {t('Stop batch')}
    </Button>
  );
  const showQueue = Boolean(batch && (busyBatch || showBatchResults));
  const showCompleted =
    batch?.status === 'completed' && batch.cameraId === cameraId && showQueue;
  const refreshingCompletedScreens =
    showCompleted && screenStatesBatchId !== batch?.id;
  const canChooseFirstScreen = Boolean(selectableScreenIds?.length);
  const modelConfigured = dualCameraMode
    ? Boolean(plan && loadVlmModelSettings())
    : Boolean(plan);
  const mappingRequiredIds = new Set(
    screens
      .filter(({ status }) => status === 'mapping-required')
      .map(({ screenId }) => screenId),
  );
  const batchItems = batch?.items ?? [];
  const technicalResult =
    showQueue &&
    batch &&
    batch.cameraId === cameraId &&
    (batch.status === 'completed' ||
      batch.status === 'stopped' ||
      batch.status === 'failed')
      ? { batch, status: batch.status }
      : undefined;
  const completedItems = new Map(
    (showCompleted ? batchItems : []).map((item) => [item.screenId, item]),
  );
  const order = plan?.screens ?? (showQueue ? batchItems : []);
  const plannedPositions = new Map<string, number>(
    order.map((screen, index) => [screen.screenId, index]),
  );
  if (!order.length && canChooseFirstScreen && firstScreenId)
    plannedPositions.set(firstScreenId, 0);
  const plannedPosition = (id: string) =>
    plannedPositions.get(id) ?? plannedPositions.size;
  const orderedScreens = [...screens].sort(
    (a, b) => plannedPosition(a.screenId) - plannedPosition(b.screenId),
  );
  const recordedItems = batchItems.filter(
    (item) => item.runIds.length > 0 || Boolean(item.qualityWarnings?.length),
  );
  const qualityWarningCount = recordedItems.reduce(
    (count, item) => count + (item.qualityWarnings?.length ?? 0),
    0,
  );
  const runHistory = (item: CalibrationBatchState['items'][number]) => (
    <>
      <div>{t('Attempts: {0}', [String(item.attempts)])}</div>
      {item.note && !item.status.startsWith('awaiting-') && (
        <div>{t(item.note)}</div>
      )}
      {item.runIds.map((id) => (
        <div key={id}>
          <code>{id}</code>
        </div>
      ))}
    </>
  );
  const completedRunDetails = (
    item: CalibrationBatchState['items'][number],
  ) => {
    const hasHistory =
      item.attempts > 0 ||
      item.runIds.length > 0 ||
      Boolean(item.note && !item.status.startsWith('awaiting-'));
    if (
      !hasHistory &&
      !item.qualityWarnings?.length &&
      !item.markerProbeShadow &&
      !item.error
    )
      return null;
    return (
      <>
        <MarkerProbeNote result={item.markerProbeShadow} />
        {item.error && (
          <div className="robot-batch-error">
            {calibrationErrorText(item.error)}
          </div>
        )}
        {item.qualityWarnings && item.qualityWarnings.length > 0 && (
          <BatchQualityPopover warnings={item.qualityWarnings} />
        )}
        {hasHistory && (
          <div className="robot-batch-history">
            <strong>{t('Run history')}</strong>
            {runHistory(item)}
          </div>
        )}
      </>
    );
  };
  const savedCount = batchItems.filter(
    (item) => item.status === 'completed',
  ).length;
  const failedCount = batchItems.filter(
    (item) => item.status === 'failed',
  ).length;
  const skippedCount = batchItems.filter(
    (item) => item.status === 'skipped',
  ).length;
  const unfinishedCount =
    batchItems.length - savedCount - failedCount - skippedCount;
  const sharedParkingPending =
    parkingOnly &&
    !isActive &&
    batch?.status !== 'completed' &&
    !batch?.sharedSafePositionVerified;
  const screenList = (
    <div
      className="robot-calibration-screen-list"
      aria-busy={pendingScreenId !== undefined}
    >
      {orderedScreens.map((screen) => {
        const calibrationProfileId = screen.calibrationProfileId;
        const deleted =
          Boolean(calibrationProfileId) &&
          deletedCalibrations.includes(calibrationProfileId!);
        const effective = deleted
          ? {
              ...screen,
              calibrationProfileId: undefined,
              expectedCenterMm: undefined,
              expectedSource: undefined,
            }
          : screen;
        const item = completedItems.get(screen.screenId);
        const history = item && completedRunDetails(item);
        const awaitingScreenState =
          item?.status === 'completed' && refreshingCompletedScreens;
        const calibrationSaved =
          item?.status === 'completed' &&
          (awaitingScreenState ||
            (effective.status === 'ready' &&
              effective.calibrationProfileId &&
              effective.calibrationProfileId === item.calibrationProfileId));
        const status =
          item?.status === 'skipped'
            ? { tone: 'idle', label: t('Skipped') }
            : calibrationSaved
              ? { tone: 'ok', label: t('Calibration saved') }
              : screenStatus(effective);
        const position = plannedPositions.get(screen.screenId);
        const selected = screen.screenId === firstScreenId;
        const startPosition = !awaitingScreenState &&
          effective.expectedCenterMm && (
            <Typography.Text type="secondary">
              {t('Expected stylus start: X {0} mm / Y {1} mm', [
                effective.expectedCenterMm.x.toFixed(1),
                effective.expectedCenterMm.y.toFixed(1),
              ])}
              {effective.expectedSource === 'estimate'
                ? ` · ${t('Estimate')}`
                : ''}
            </Typography.Text>
          );
        const deleteCalibration = !awaitingScreenState &&
          !deleted &&
          calibrationProfileId &&
          !busyBatch &&
          !working &&
          !disabled && (
            <Popconfirm
              cancelText={t('Cancel')}
              description={t(
                'The record stays in history but stops being active; the screen returns to uncalibrated.',
              )}
              okButtonProps={{ danger: true }}
              okText={t('Delete')}
              onConfirm={() =>
                void perform(async () => {
                  await api.deleteCalibration(calibrationProfileId);
                  setDeletedCalibrations((previous) => [
                    ...previous,
                    calibrationProfileId,
                  ]);
                  await latest.current.onChanged?.();
                })
              }
              title={t('Delete this calibration?')}
            >
              <Button danger size="small" type="link">
                {t('Delete calibration')}
              </Button>
            </Popconfirm>
          );
        return (
          <div
            className={`robot-calibration-screen${selected ? ' is-current' : ''}`}
            key={screen.screenId}
          >
            <div className="robot-calibration-screen-heading">
              {!showCompleted &&
                (canChooseFirstScreen || plannedPositions.size > 1) &&
                position !== undefined && (
                  <span className="robot-batch-index">{position + 1}</span>
                )}
              <div className="robot-calibration-screen-identity">
                <Typography.Text strong title={screen.name}>
                  {screen.name}
                </Typography.Text>
                <span className={`calib-tag calib-tag--${status.tone}`}>
                  {status.label}
                </span>
              </div>
              {canChooseFirstScreen &&
                selectableScreenIds?.includes(screen.screenId) &&
                (selected ? (
                  <span className="robot-calibration-screen-first">
                    {t('First screen')}
                  </span>
                ) : (
                  <Button
                    size="small"
                    type="link"
                    aria-label={t('Set as first ({0})', [screen.name])}
                    disabled={screenSelectionDisabled || busyBatch || working}
                    loading={pendingScreenId === screen.screenId}
                    onClick={() => onSelectScreen(screen.screenId)}
                  >
                    {t('Set as first')}
                  </Button>
                ))}
            </div>
            {showCompleted ? (
              (history || startPosition || deleteCalibration) && (
                <details>
                  <summary>{t('Screen Details')}</summary>
                  <div className="robot-calibration-screen-details">
                    {history}
                    {startPosition}
                    {deleteCalibration}
                  </div>
                </details>
              )
            ) : (
              <>
                {startPosition && (
                  <details>
                    <summary>{t('Start Position')}</summary>
                    {startPosition}
                  </details>
                )}
                {deleteCalibration}
              </>
            )}
          </div>
        );
      })}
      {[...completedItems.values()]
        .filter(
          (item) => !screens.some(({ screenId }) => screenId === item.screenId),
        )
        .map((item) => {
          const history = completedRunDetails(item);
          return (
            <div className="robot-calibration-screen" key={item.screenId}>
              <div className="robot-calibration-screen-heading">
                <div className="robot-calibration-screen-identity">
                  <Typography.Text strong title={item.name}>
                    {item.name}
                  </Typography.Text>
                  <span
                    className={`calib-tag calib-tag--${itemTone(item.status)}`}
                  >
                    {t(
                      item.status === 'completed'
                        ? 'Calibration saved'
                        : (itemLabels[item.status] ?? item.status),
                    )}
                  </span>
                </div>
              </div>
              {history && (
                <details>
                  <summary>{t('Screen Details')}</summary>
                  <div className="robot-calibration-screen-details">
                    {history}
                  </div>
                </details>
              )}
            </div>
          );
        })}
    </div>
  );
  return (
    <section
      className={`robot-calibration-batch${compactQueue ? ' is-compact-queue' : ''}`}
      aria-label={t('Multi-screen calibration')}
    >
      {stopTarget && stopButton && createPortal(stopButton, stopTarget)}
      <div className="robot-calibration-batch-summary">
        <Typography.Text strong={showCompleted}>
          {showCompleted
            ? t('Batch results')
            : canChooseFirstScreen && !showQueue
              ? t('Calibration order')
              : t('{0} screens detected', [String(screens.length)])}
        </Typography.Text>
        {showQueue && !isActive && (
          <Space size={8} wrap>
            {technicalResult && (
              <CalibrationTechnicalDetails
                key={technicalResult.batch.id}
                summary={technicalResult.batch.technicalSummary}
                screenNames={
                  new Map(
                    batchItems.map(({ deviceId, name }) => [deviceId, name]),
                  )
                }
                status={technicalResult.status}
                boundary={
                  technicalResult.batch.postCalibrationBoundaryReview ??
                  technicalResult.batch.postCalibrationBoundary
                }
              />
            )}
            <Button
              disabled={working || debugging}
              onClick={() =>
                void perform(async () => {
                  await api.clearCalibrationBatches();
                })
              }
              size="small"
              type="link"
            >
              {t('Clear batch record')}
            </Button>
          </Space>
        )}
      </div>
      {batch && showQueue && !showCompleted && (
        <div className="robot-calibration-batch-queue">
          <div className="robot-batch-head">
            <strong>
              {t(isActive ? 'Calibration batch' : 'Batch results')}
            </strong>
            {!compactQueue && (
              <span
                className={`calib-tag calib-tag--${itemTone(batch.status)}`}
              >
                {t(batch.samplingMode === 'slide' ? 'Fast' : 'Regular')} ·{' '}
                {t(
                  parkingOnly && batch.status === 'failed'
                    ? 'Screen calibration results saved'
                    : (itemLabels[batch.status] ?? batch.status),
                )}
              </span>
            )}
          </div>
          {isActive && !compactQueue && batch.postponeBoundary && (
            <Typography.Text type="secondary">
              {t(
                'Camera-side boundaries will be fitted after screen calibration.',
              )}
            </Typography.Text>
          )}
          {isActive && row && !parkingOnly && !stopTarget && (
            <Typography.Text aria-live="polite">
              {t('Screen {0} of {1}', [
                batch.currentIndex + 1,
                batch.items.length,
              ])}
            </Typography.Text>
          )}
          {!isActive && (
            <output className="robot-batch-result-summary">
              <span
                className={`calib-tag calib-tag--${savedCount > 0 ? 'ok' : 'idle'}`}
              >
                {t('{0} screens saved', [savedCount])}
              </span>
              {failedCount > 0 && (
                <span className="calib-tag calib-tag--error">
                  {t('{0} screens failed', [failedCount])}
                </span>
              )}
              {skippedCount > 0 && (
                <span className="calib-tag calib-tag--idle">
                  {t('{0} screens skipped', [skippedCount])}
                </span>
              )}
              {unfinishedCount > 0 && (
                <span className="calib-tag calib-tag--idle">
                  {t('{0} screens unfinished', [unfinishedCount])}
                </span>
              )}
            </output>
          )}
          <ul className="robot-batch-list">
            {batch.items.map((item, index) => (
              <li
                className={`robot-batch-row${index === batch.currentIndex ? ' is-current' : ''}`}
                key={item.screenId}
              >
                <span className="robot-batch-index" aria-hidden="true">
                  {index + 1}
                </span>
                <div className="robot-batch-main">
                  <div className="robot-batch-name">{item.name}</div>
                  <MarkerProbeNote
                    result={
                      item.markerProbeShadow ??
                      (batch.status === 'running' &&
                      index === batch.currentIndex &&
                      batch.referenceGuidance?.screenId === item.deviceId
                        ? batch.referenceGuidance.markerProbeShadow
                        : undefined)
                    }
                  />
                  {index === batch.currentIndex &&
                    item.status === 'exploring' &&
                    item.progress?.message &&
                    (!compactQueue ||
                      item.progress.phase.startsWith('recovering') ||
                      item.progress.phase.startsWith('retrying')) && (
                      <div className="robot-batch-note">
                        {recoveryLabels[item.progress.phase] &&
                          `${t(recoveryLabels[item.progress.phase])} `}
                        {calibrationErrorText(item.progress.message)}
                      </div>
                    )}
                  {!compactQueue &&
                    index === batch.currentIndex &&
                    (item.status.startsWith('awaiting-') ||
                      item.status === 'preparing') &&
                    item.note && (
                      <div className="robot-batch-note">{t(item.note)}</div>
                    )}
                  {item.error && (
                    <div className="robot-batch-error">
                      {calibrationErrorText(item.error)}
                    </div>
                  )}
                  {!compactQueue &&
                    item.status === 'completed' &&
                    item.qualityWarnings &&
                    item.qualityWarnings.length > 0 && (
                      <BatchQualityPopover
                        key={batch.id}
                        warnings={item.qualityWarnings}
                      />
                    )}
                  {!compactQueue && item.runIds.length > 0 && (
                    <details className="robot-batch-history">
                      <summary>{t('Run history')}</summary>
                      {runHistory(item)}
                    </details>
                  )}
                </div>
                <span
                  className={`calib-tag calib-tag--${itemTone(item.status)}`}
                >
                  {t(
                    item.status === 'completed'
                      ? 'Calibration saved'
                      : item.status === 'awaiting-placement' &&
                          batch.postponeBoundary
                        ? item.placementFallback === 'reference'
                          ? 'Landing unconfirmed'
                          : 'Travel clearance unconfirmed'
                        : (itemLabels[item.status] ?? item.status),
                  )}
                </span>
              </li>
            ))}
          </ul>
          {compactQueue && recordedItems.length > 0 && (
            <Popover
              trigger="click"
              content={
                <div className="robot-batch-run-records">
                  {recordedItems.map((item) => (
                    <section
                      key={item.screenId}
                      className="robot-batch-history"
                    >
                      <strong>{item.name}</strong>
                      {item.runIds.length > 0 && runHistory(item)}
                      {Boolean(item.qualityWarnings?.length) && (
                        <CalibrationQualityWarnings
                          warnings={item.qualityWarnings}
                          advisory
                        />
                      )}
                    </section>
                  ))}
                </div>
              }
            >
              <Button
                type="link"
                size="small"
                className="robot-batch-record-trigger"
              >
                {t('Run history')}
                {qualityWarningCount > 0 && (
                  <span className="robot-batch-record-warning">
                    {t('Quality warning')} · {qualityWarningCount}
                  </span>
                )}
              </Button>
            </Popover>
          )}
          {parkingInProgress && !compactQueue && (
            <output>
              {t('Checking phone pages and finding the shared Safe Position')}
            </output>
          )}
          {sharedParkingPending && (
            <Typography.Text type="warning" strong>
              {t('Shared Safe Position pending')}
            </Typography.Text>
          )}
          {batch.error &&
            !batch.items.some((item) => item.error === batch.error) && (
              <Typography.Paragraph type={parkingOnly ? 'warning' : 'danger'}>
                {calibrationErrorText(batch.error)}
              </Typography.Paragraph>
            )}
          {batch.sharedParkingFailureVisibility && (
            <ParkingVisibilityFailure
              evidence={batch.sharedParkingFailureVisibility}
              items={batch.items}
            />
          )}
          <BatchActions target={isActive ? actionTarget : null}>
            {!stopTarget && stopButton}
            {visionRecovery?.status === 'waiting' && (
              <>
                <Button
                  type="primary"
                  className="calib-primary"
                  disabled={working}
                  onClick={() => command('extend-vision-recovery')}
                >
                  {t('Continue waiting for vision')}
                </Button>
                {!batch.postponeBoundary && (
                  <Button
                    disabled={working}
                    onClick={() => command('manual-vision-reference')}
                  >
                    {t('Place stylus manually')}
                  </Button>
                )}
              </>
            )}
            {waitingForBatchOperatorInput &&
              row &&
              ['awaiting-mapping', 'awaiting-boundary-review'].includes(
                row.status,
              ) && (
                <Button
                  type="primary"
                  className="calib-primary"
                  disabled={working}
                  onClick={() => command('continue')}
                >
                  {t(
                    row.status === 'awaiting-boundary-review'
                      ? 'Continue to boundary verification'
                      : 'Continue this screen',
                  )}
                </Button>
              )}
            {waitingForBatchOperatorInput &&
              row?.status === 'awaiting-placement' &&
              (batch.postponeBoundary ||
              row.placementFallback === 'clearance' ? (
                <Button
                  type="primary"
                  className="calib-primary"
                  disabled={working}
                  onClick={() => command('retry')}
                >
                  {t(
                    batch.postponeBoundary
                      ? row.placementFallback === 'reference'
                        ? 'Retry reference positioning'
                        : 'Retry the two-camera clearance check'
                      : 'Retry current screen and continue',
                  )}
                </Button>
              ) : (
                <Button
                  type="primary"
                  className="calib-primary"
                  disabled={working}
                  onClick={() => command('continue')}
                >
                  {t('Confirm Placement')}
                </Button>
              ))}
            {!visionRecovery &&
              !batch.postponeBoundary &&
              row?.placementFallback === 'clearance' &&
              !parkingOnly &&
              !debugging &&
              (row.status === 'awaiting-placement' ||
                ['stopped', 'failed'].includes(batch.status)) && (
                <Button
                  disabled={working || disabled}
                  onClick={() => command('retry', true)}
                >
                  {t('Confirm travel clearance at this pose and retry')}
                </Button>
              )}
            {waitingForBatchOperatorInput &&
              row &&
              (row.status === 'awaiting-acceptance' ||
                (row.status === 'awaiting-placement' &&
                  (!batch.postponeBoundary || dragMode))) && (
                <div className="robot-drag-switch">
                  <span>{t('Drag Mode')}</span>
                  <Switch
                    size="small"
                    aria-label={t('Drag Mode')}
                    checked={Boolean(dragMode)}
                    disabled={working}
                    onChange={(checked) =>
                      command(checked ? 'enter-drag' : 'exit-drag')
                    }
                  />
                </div>
              )}
            {waitingForBatchOperatorInput &&
              row?.status === 'awaiting-acceptance' && (
                <>
                  {row.progress?.phase === 'awaiting-safe-position' && (
                    <>
                      {batch.usesSharedSafePosition && (
                        <Typography.Text>
                          {t(
                            'Teach one shared Safe Position clear of all screens and the space between them. Check clearance for the full arm.',
                          )}
                        </Typography.Text>
                      )}
                      <Button
                        disabled={working}
                        onClick={() => command('record-safe-position')}
                      >
                        {t(
                          batch.usesSharedSafePosition
                            ? 'Confirm and record shared Safe Position'
                            : 'Record current safe position',
                        )}
                      </Button>
                    </>
                  )}
                  <Button
                    type="primary"
                    className="calib-primary"
                    disabled={
                      working ||
                      row.progress?.phase === 'awaiting-safe-position'
                    }
                    onClick={() => command('accept')}
                  >
                    {t('Accept and save this screen')}
                  </Button>
                </>
              )}
            {!debugging &&
              (!isActive || row?.status === 'awaiting-boundary-review') &&
              batch.status !== 'completed' && (
                <>
                  {retryNeedsParkingConfirmation ? (
                    <Popconfirm
                      title={t('Confirm the parking path')}
                      description={t(
                        'Confirm the installation is unchanged and the full arm can lift and move from its current position to a parking position just beyond the nearest edge of the screen group. The saved screen calibrations are kept.',
                      )}
                      okText={t('Retry parking')}
                      cancelText={t('Cancel')}
                      onConfirm={() => command('retry', true)}
                    >
                      {retryButton}
                    </Popconfirm>
                  ) : (
                    retryButton
                  )}
                  {parkingOnly &&
                    !batch.sharedSafePositionVerified &&
                    ['failed', 'stopped'].includes(batch.status) && (
                      <Popconfirm
                        title={t('Confirm current shared Safe Position')}
                        description={t(
                          'Confirm the arm is stationary, clear of the camera and all screens, and does not block any screen in the live view.',
                        )}
                        okText={t('Confirm')}
                        cancelText={t('Cancel')}
                        onConfirm={() => command('confirm-shared-parking')}
                      >
                        <Button type="primary" disabled={working || disabled}>
                          {t('Confirm current shared Safe Position')}
                        </Button>
                      </Popconfirm>
                    )}
                  {!parkingOnly && (
                    <Button
                      disabled={working || disabled}
                      onClick={() => command('skip')}
                    >
                      {t('Skip This Screen')}
                    </Button>
                  )}
                </>
              )}
          </BatchActions>
        </div>
      )}
      {compactQueue ? null : showCompleted ? (
        screenList
      ) : showQueue ? (
        <details>
          <summary>
            {t(canChooseFirstScreen ? 'Calibration order' : 'Screen Details')}
          </summary>
          {screenList}
        </details>
      ) : (
        screenList
      )}
      {!compactQueue && calibrationOptions}
      {visibleError &&
        !(
          showQueue &&
          !showCompleted &&
          (batch?.error === visibleError ||
            batch?.items.some((item) => item.error === visibleError))
        ) && (
          <Typography.Paragraph type="danger" role="alert">
            {calibrationErrorText(visibleError)}
          </Typography.Paragraph>
        )}
      <details hidden={compactQueue}>
        <summary>{t('More options')}</summary>
        {debugDrawing}
        {(
          [
            [
              'debug-shared-parking',
              'Debug shared Safe Position search',
              'Start search',
            ],
            [
              'recheck-shared-parking',
              'Recheck historical Safe Position',
              'Start recheck',
            ],
          ] as const
        ).map(([action, label, confirmation]) => (
          <Popconfirm
            key={action}
            title={t('Confirm the motion area is clear. The robot will move.')}
            okText={t(confirmation)}
            cancelText={t('Cancel')}
            onConfirm={() => command(action)}
          >
            <Button
              disabled={
                disabled ||
                working ||
                busyBatch ||
                !parkingOnly ||
                batch?.cameraId !== cameraId
              }
              size="small"
              type="link"
            >
              {t(label)}
            </Button>
          </Popconfirm>
        ))}
        {debugging && (
          <Space wrap>
            <output>
              {t(
                debug.status === 'stopping'
                  ? 'Stopping'
                  : 'Checking phone pages and finding the shared Safe Position',
              )}
            </output>
            <Button
              danger
              size="small"
              disabled={debug.status === 'stopping'}
              onClick={() => command('stop')}
            >
              {t('Stop search')}
            </Button>
          </Space>
        )}
        {!batch?.sharedParkingFailureVisibility &&
        batch?.visibilityMissingScreens?.length ? (
          <Typography.Paragraph type="secondary">
            {t('Unverified screens in last Safe Position check')} ·{' '}
            {batch.visibilityMissingScreens.join(' · ')}
          </Typography.Paragraph>
        ) : null}
        {debug?.error && (
          <Alert type="error" message={calibrationErrorText(debug.error)} />
        )}
        {debug?.status === 'stopped' && <output>{t('Stopped')}</output>}
        {debug?.status === 'completed' && debug.pose && (
          <Typography.Paragraph type="success">
            {t('Found shared Safe Position: X {0} mm / Y {1} mm / Z {2} mm', [
              debug.pose.positionMm.x.toFixed(1),
              debug.pose.positionMm.y.toFixed(1),
              debug.pose.positionMm.z.toFixed(1),
            ])}
          </Typography.Paragraph>
        )}
        {debug && !debugging && batch?.status === 'completed' && (
          <Button
            disabled={working || disabled}
            onClick={() => command('retry')}
            size="small"
          >
            {t('Retry parking')}
          </Button>
        )}
        {debug?.visibility && !debugging && (
          <div aria-live="polite">
            <Typography.Text
              type={debug.visibility.clear ? 'success' : 'warning'}
            >
              {t(
                debug.visibility.clear
                  ? 'Screen visibility passed'
                  : debug.visibility.screens.some(
                        (screen) =>
                          screen.assessment === 'insufficient-evidence',
                      )
                    ? 'Insufficient image evidence'
                    : 'Screen visibility did not pass',
              )}
            </Typography.Text>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={debug.visibility.screens}
              columns={[
                {
                  title: t('Screen name'),
                  render: (_, screen) =>
                    screens.find(({ screenId }) => screenId === screen.id)
                      ?.name ?? screen.id,
                },
                {
                  title: t('Visibility assessment'),
                  render: (_, screen) => visibilityAssessment(screen),
                },
                {
                  title: t('Whole screen'),
                  dataIndex: 'visibleFraction',
                  render: visibilityPercent,
                },
                {
                  title: t('Screen interior'),
                  dataIndex: 'interiorVisibleFraction',
                  render: visibilityPercent,
                },
                {
                  title: t('Largest unresponsive region (samples)'),
                  dataIndex: 'largestUnresponsiveRegion',
                  render: (samples: number | undefined) => samples ?? '—',
                },
              ]}
            />
          </div>
        )}
      </details>
      <Modal
        closable={!isSubmittingStart}
        destroyOnClose
        footer={
          <Space>
            <Button disabled={isSubmittingStart} onClick={closePlan}>
              {t('Cancel')}
            </Button>
            <Button
              type="primary"
              disabled={
                !setupConfirmed ||
                !modelConfigured ||
                disabled ||
                busyBatch ||
                working ||
                Boolean(plan?.motionBlockedReason)
              }
              loading={working}
              onClick={start}
            >
              {t('Start calibration')}
            </Button>
          </Space>
        }
        keyboard={!isSubmittingStart}
        maskClosable={!isSubmittingStart}
        onCancel={closePlan}
        open={Boolean(plan)}
        title={t('Calibrate multiple screens')}
        width={440}
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {error && (
            <Alert
              type="error"
              showIcon
              message={calibrationErrorText(error)}
            />
          )}
          {plan?.motionBlockedReason && (
            <Alert
              type="warning"
              showIcon
              message={t(plan.motionBlockedReason)}
            />
          )}
          {!modelConfigured && (
            <Alert
              type="warning"
              showIcon
              message={t('Complete the VLM model settings first.')}
            />
          )}
          {plan?.screens.some(({ screenId }) =>
            mappingRequiredIds.has(screenId),
          ) && (
            <Alert
              type="warning"
              showIcon
              message={t('Open the calibration pages fullscreen.')}
            />
          )}
          <div>
            <Typography.Text strong>{t('Calibration order')}</Typography.Text>
            <ol className="robot-batch-plan-order">
              {plan?.screens.map(({ screenId, name }) => (
                <li key={screenId}>
                  {name}
                  {mappingRequiredIds.has(screenId) && (
                    <span className="calib-tag calib-tag--warn">
                      {t('Page mapping required')}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </div>
          <Checkbox
            disabled={working || Boolean(plan?.motionBlockedReason)}
            checked={setupConfirmed}
            onChange={(event) =>
              setConfirmedPlan(event.target.checked ? plan : undefined)
            }
          >
            {t(
              'I confirm the screens are level and fixed, the stylus tip is compliant, and the full-arm paths for approach, transfer and return are clear, including parking just beyond the screen group on the starting side.',
            )}
          </Checkbox>
          <Checkbox
            disabled={working}
            checked={manualAcceptance}
            onChange={(event) => setManualAcceptance(event.target.checked)}
          >
            {t('Review each screen')}
          </Checkbox>
        </Space>
      </Modal>
    </section>
  );
});

function BatchActions({
  target,
  children,
}: {
  target?: HTMLElement | null;
  children: ReactNode;
}) {
  const actions = <div className="robot-batch-actions">{children}</div>;
  return target ? createPortal(actions, target) : actions;
}
