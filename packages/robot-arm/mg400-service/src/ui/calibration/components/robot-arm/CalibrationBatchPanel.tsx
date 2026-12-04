import type {
  CalibrationBatchCommand,
  CalibrationBatchPlan,
  CalibrationBatchState,
  CalibrationBoundaryPreview,
  CalibrationMarkerProbeShadowSummary,
  CalibrationQualityReading,
  CalibrationReferenceGuidance,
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
  Tag,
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
import { focusEyeLevelCamera } from '../../../cameras';
import {
  loadBackupVlmModelSettings,
  loadVlmModelSettings,
} from '../../../components/robot-arm/vlm-model-settings';
import type { BatchClient as RobotArmApi } from '../../batch-client';
import { calibrationErrorText, t } from '../../i18n';
import { batchAnnouncements, speakCalibration } from '../../voice/calibration';
import { CalibrationQualityWarnings } from './CalibrationQualityWarnings';

const active = (batch: CalibrationBatchState | null | undefined) =>
  Boolean(batch && ['running', 'waiting', 'stopping'].includes(batch.status));
const boundaryPaths: Record<CalibrationBoundaryPreview['path'], string> = {
  'screen-geometry': 'First screen will use existing screen geometry',
  'stored-envelope': 'Saved boundary check planned for the first screen',
  'fixed-camera':
    'Camera geometry check and boundary recalculation planned for the first screen',
  'full-probe': 'Full boundary probe planned for the first screen',
  'missing-camera': 'Assign an eye-level camera to check the boundary',
};
function BoundaryPreview({
  plan,
  error,
}: { plan?: CalibrationBatchPlan; error?: string }) {
  const preview = plan?.boundaryPreview;
  const firstScreen = plan?.screens[0];
  let summary: string;
  let detail: ReactNode;
  if (error) {
    summary = t('Boundary preview unavailable');
    detail = calibrationErrorText(error);
  } else if (preview && firstScreen) {
    summary = t(boundaryPaths[preview.path]);
    detail = (
      <>
        <div>{t('First screen · {0}', [firstScreen.name])}</div>
        {preview.storedBoundaryReason && (
          <div>{t(preview.storedBoundaryReason)}</div>
        )}
        <div>{t(preview.reason)}</div>
        {preview.markerProbeCheck === 'pending' && (
          <div>
            {t(
              'The full probe will also check the page markers in both camera views.',
            )}
          </div>
        )}
        {preview.probeHeights && (
          <div>
            {t('Current tip Z {0} mm · Saved probe Z {1} mm', [
              preview.probeHeights.currentTipZmm.toFixed(1),
              preview.probeHeights.savedPlanesZmm
                .map((z) => z.toFixed(1))
                .join(' / '),
            ])}
          </div>
        )}
      </>
    );
  } else {
    return null;
  }
  return (
    <details
      key={firstScreen?.screenId}
      className={`robot-boundary-preview${error || preview?.path === 'missing-camera' ? ' needs-attention' : ''}`}
    >
      <summary>{summary}</summary>
      <div>{detail}</div>
    </details>
  );
}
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
    /** Screen selected in the workspace; it becomes the first batch screen. */
    firstScreenId?: string;
    /** Screens of the selected camera, already fetched by the workspace. */
    screens: readonly WorkstationScreenState[];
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
    onActiveChange?: (active: boolean) => void;
    /** Reference positioning progress for the live previews. */
    onReferenceGuidance?: (guidance?: CalibrationReferenceGuidance) => void;
    debugDrawing?: ReactNode;
    calibrationOptions?: ReactNode;
    /** Live robot Drag Mode state for the positioning switch. */
    dragMode?: boolean;
  }
>(function CalibrationBatchPanel(
  {
    api,
    cameraId,
    firstScreenId,
    screens,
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
    onActiveChange,
    onReferenceGuidance,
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
    const previous = latestBatch.current;
    if (
      result &&
      previous?.id === result.id &&
      result.revision < previous.revision
    )
      return false;
    latestBatch.current = result;
    setBatch(result);
    return true;
  };
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const debug =
    batch?.cameraId === cameraId ? batch?.sharedParkingDebug : undefined;
  const debugging = debug?.status === 'running' || debug?.status === 'stopping';
  const [plan, setPlan] = useState<CalibrationBatchPlan>();
  const preflight = useRef<AbortController>();
  const submittingStart = useRef(false);
  const [isSubmittingStart, setIsSubmittingStart] = useState(false);
  useEffect(() => () => preflight.current?.abort(), [api, cameraId]);
  const [previewPlan, setPreviewPlan] = useState<{
    cameraId: string;
    firstScreenId?: string;
    plan?: CalibrationBatchPlan;
    error?: string;
  }>();
  const [deletedCalibrations, setDeletedCalibrations] = useState<string[]>([]);
  const [horizontalConfirmed, setHorizontalConfirmed] = useState(false);
  const [manualAcceptance, setManualAcceptance] = useState(false);
  const currentPreviewContext = {
    api,
    cameraId,
    firstScreenId,
    onChanged,
    onBoundaryPreviewChanged,
    onActiveChange,
    onReferenceGuidance,
  };
  const latest = useRef(currentPreviewContext);
  latest.current = currentPreviewContext;
  const refreshedPreview = useRef<{
    api: RobotArmApi;
    cameraId: string;
    firstScreenId?: string;
    envelopeFingerprint?: string;
  }>();
  const signature = useRef('');
  const guidanceSignature = useRef('');
  const mounted = useRef(true);
  const focusedPlanCamera = useRef<string>();
  const busyBatch = active(batch) || debugging;
  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let pending = false;
    const announce = batchAnnouncements();
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.calibrationBatch();
        if (disposed || !applyBatch(result)) return;
        announce(result);
        latest.current.onActiveChange?.(
          active(result) ||
            result?.sharedParkingDebug?.status === 'running' ||
            result?.sharedParkingDebug?.status === 'stopping',
        );
        const guidance =
          result?.cameraId === cameraId ? result?.referenceGuidance : undefined;
        const nextGuidance = JSON.stringify(guidance ?? null);
        if (guidanceSignature.current !== nextGuidance) {
          guidanceSignature.current = nextGuidance;
          latest.current.onReferenceGuidance?.(guidance);
        }
        const current = result?.items[result.currentIndex];
        const next = `${result?.id}:${current?.screenProfileId}:${current?.calibrationProfileId}:${result?.status}:${result?.sharedParkingDebug?.status}`;
        if (signature.current !== next) {
          signature.current = next;
          await latest.current.onChanged?.();
        }
      } catch (cause) {
        if (!disposed) setError(describeCause(cause));
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => {
      disposed = true;
      mounted.current = false;
      clearInterval(timer);
    };
  }, [api, cameraId]);
  /*
   * The order is what tells the operator which screen the taught reference
   * belongs to. Read the same plan the start dialog uses, but never while a
   * batch owns the workstation.
   */
  useEffect(() => {
    if (
      !cameraId ||
      busyBatch ||
      typeof api.calibrationBatchPlan !== 'function'
    )
      return;
    let disposed = false;
    let loading = false;
    const load = () => {
      if (loading) return;
      loading = true;
      void api
        .calibrationBatchPlan(cameraId, firstScreenId)
        .then(
          (next) => {
            if (
              disposed ||
              latest.current.api !== api ||
              latest.current.cameraId !== cameraId ||
              latest.current.firstScreenId !== firstScreenId
            )
              return;
            setPreviewPlan({ cameraId, firstScreenId, plan: next });
            const refreshed = refreshedPreview.current;
            if (
              refreshed?.api !== api ||
              refreshed.cameraId !== cameraId ||
              refreshed.firstScreenId !== firstScreenId ||
              refreshed.envelopeFingerprint !== next.envelopeFingerprint
            ) {
              refreshedPreview.current = {
                api,
                cameraId,
                firstScreenId,
                envelopeFingerprint: next.envelopeFingerprint,
              };
              latest.current.onBoundaryPreviewChanged?.();
            }
            const first = next.screens[0];
            if (!first || focusedPlanCamera.current === cameraId) return;
            focusedPlanCamera.current = cameraId;
            void focusEyeLevelCamera(cameraId, first.screenId, true).catch(
              (cause) => {
                focusedPlanCamera.current = undefined;
                if (!disposed)
                  setError(
                    t('Eye-level focus adjustment failed: {0}', [
                      describeCause(cause),
                    ]),
                  );
              },
            );
          },
          (cause) => {
            if (!disposed)
              setPreviewPlan({
                cameraId,
                firstScreenId,
                error: describeCause(cause),
              });
          },
        )
        .finally(() => {
          loading = false;
        });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [api, cameraId, firstScreenId, busyBatch]);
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
  const openPlan = () =>
    void perform(async () => {
      if (!cameraId) throw new Error(t('Select the main camera first.'));
      const next = await api.calibrationBatchPlan(cameraId, firstScreenId);
      if (!mounted.current) return;
      setPlan(next);
      setHorizontalConfirmed(false);
      setManualAcceptance(false);
    });
  useImperativeHandle(
    ref,
    () => ({
      open: () => {
        if (disabled || working || debugging || !cameraId) return;
        openPlan();
      },
    }),
    [disabled, working, debugging, cameraId, firstScreenId],
  );
  const closePlan = () => {
    if (submittingStart.current) return;
    preflight.current?.abort();
    setPlan(undefined);
  };
  const start = () =>
    void perform(async () => {
      if (preflight.current) return;
      if (!plan || !cameraId)
        throw new Error(
          t('Review the calibration plan again before starting.'),
        );
      const referenceModel = loadVlmModelSettings();
      if (!referenceModel)
        throw new Error(t('Complete the VLM model settings first.'));
      const backup = loadBackupVlmModelSettings();
      const abort = new AbortController();
      preflight.current = abort;
      try {
        const checked = await api.checkReferenceModel(
          referenceModel,
          backup,
          abort.signal,
        );
        if (abort.signal.aborted || !mounted.current) return;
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
        submittingStart.current = true;
        setIsSubmittingStart(true);
        speakCalibration('batchNext', 2);
        await api.startCalibrationBatch({
          planVersion: plan.version,
          cameraId,
          firstScreenId,
          auto: true,
          horizontalConfirmed: true,
          compliantSetupConfirmed: true,
          samplingMode: 'slide',
          drawLogo,
          referenceModel,
          referenceBackupModel: checked.backupReady ? backup : undefined,
          startWithBackup: checked.usingBackup,
          ...(manualAcceptance ? { acceptance: 'manual' as const } : {}),
        });
        setPlan(undefined);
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
  const visionRecovery =
    isActive &&
    batch?.status !== 'stopping' &&
    batch?.referenceGuidance?.screenId === row?.deviceId
      ? batch?.referenceGuidance?.visionRecovery
      : undefined;
  const waitingForBatchOperatorInput =
    batch?.status === 'waiting' && !visionRecovery;
  const compactQueue = isActive && Boolean(actionTarget);
  const parkingInProgress = parkingOnly && batch?.status === 'running';
  const runningNote = parkingInProgress
    ? t('Checking phone pages and finding the shared Safe Position')
    : compactQueue &&
        batch?.referenceGuidance?.screenId === row?.deviceId &&
        row?.note === 'Finding the screen reference position'
      ? undefined
      : row?.note && t(row.note);
  const stopButton = isActive && (
    <Button danger className="calib-danger" onClick={() => command('stop')}>
      {t('Stop batch')}
    </Button>
  );
  const showQueue = Boolean(batch && (busyBatch || showBatchResults));
  const canChooseFirstScreen = Boolean(selectableScreenIds?.length);
  const currentPreview =
    previewPlan?.cameraId === cameraId &&
    previewPlan?.firstScreenId === firstScreenId
      ? previewPlan
      : undefined;
  const plannedScreens = currentPreview?.plan?.screens;
  const plannedPositions = new Map<string, number>(
    plannedScreens?.map((screen, index) => [screen.screenId, index]),
  );
  if (!plannedScreens && canChooseFirstScreen && firstScreenId)
    plannedPositions.set(firstScreenId, 0);
  const plannedPosition = (id: string) =>
    plannedPositions.get(id) ?? plannedPositions.size;
  const orderedScreens = [...screens].sort(
    (a, b) => plannedPosition(a.screenId) - plannedPosition(b.screenId),
  );
  const batchItems = batch?.items ?? [];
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
        const status = screenStatus(effective);
        const position = plannedPositions.get(screen.screenId);
        const startsHere =
          position !== undefined && plannedScreens?.[position]?.startsHere;
        const selected = screen.screenId === firstScreenId;
        return (
          <div
            className={`robot-calibration-screen${selected ? ' is-current' : ''}`}
            key={screen.screenId}
          >
            <div className="robot-calibration-screen-heading">
              {(canChooseFirstScreen || plannedPositions.size > 1) &&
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
            {startsHere && plannedPositions.size > 1 && (
              <Typography.Text type="secondary">
                {t('Starts here')}
              </Typography.Text>
            )}
            {effective.expectedCenterMm && (
              <details>
                <summary>{t('Start Position')}</summary>
                <Typography.Text type="secondary">
                  {t('Expected stylus start: X {0} mm / Y {1} mm', [
                    effective.expectedCenterMm.x.toFixed(1),
                    effective.expectedCenterMm.y.toFixed(1),
                  ])}
                  {effective.expectedSource === 'estimate'
                    ? ` · ${t('Estimate')}`
                    : ''}
                </Typography.Text>
              </details>
            )}
            {!deleted &&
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
        <Typography.Text>
          {canChooseFirstScreen && !showQueue
            ? t('Calibration order')
            : t('{0} screens detected', [String(screens.length)])}
        </Typography.Text>
        {showQueue && !isActive && (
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
        )}
      </div>
      {batch && showQueue && (
        <div className="robot-calibration-batch-queue">
          <div className="robot-batch-head">
            <strong>
              {t(isActive ? 'Calibration batch' : 'Batch results')}
            </strong>
            <span className={`calib-tag calib-tag--${itemTone(batch.status)}`}>
              {t(batch.samplingMode === 'slide' ? 'Fast' : 'Regular')} ·{' '}
              {t(
                parkingOnly && batch.status === 'failed'
                  ? 'Screen calibration results saved'
                  : (itemLabels[batch.status] ?? batch.status),
              )}
            </span>
          </div>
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
                    item.progress?.message && (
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
          {parkingInProgress && !compactQueue && <output>{runningNote}</output>}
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
            {compactQueue && runningNote && (
              <Typography.Paragraph className="robot-batch-action-note">
                {runningNote}
              </Typography.Paragraph>
            )}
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
                <Button
                  disabled={working}
                  onClick={() => command('manual-vision-reference')}
                >
                  {t('Place stylus manually')}
                </Button>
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
              (row.placementFallback === 'clearance' ? (
                <Button
                  type="primary"
                  className="calib-primary"
                  disabled={working}
                  onClick={() => command('retry')}
                >
                  {t('Retry current screen and continue')}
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
              ['awaiting-placement', 'awaiting-acceptance'].includes(
                row.status,
              ) && (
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
                  <Button
                    type={!isActive && !parkingOnly ? 'primary' : 'default'}
                    className={
                      !isActive && !parkingOnly ? 'calib-primary' : undefined
                    }
                    disabled={working || disabled}
                    onClick={() => command('retry')}
                  >
                    {t(parkingOnly ? 'Retry parking' : 'Retry This Screen')}
                  </Button>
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
      {!busyBatch && (
        <BoundaryPreview
          plan={currentPreview?.plan}
          error={currentPreview?.error}
        />
      )}
      {compactQueue ? null : showQueue ? (
        <details>
          <summary>
            {t(canChooseFirstScreen ? 'Calibration order' : 'Screen Details')}
          </summary>
          {screenList}
        </details>
      ) : (
        screenList
      )}
      {error &&
        !(
          showQueue &&
          (batch?.error === error ||
            batch?.items.some((item) => item.error === error))
        ) && (
          <Typography.Paragraph type="danger" role="alert">
            {calibrationErrorText(error)}
          </Typography.Paragraph>
        )}
      <details hidden={compactQueue}>
        <summary>{t('More options')}</summary>
        {calibrationOptions}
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
              disabled={!horizontalConfirmed || working}
              loading={working}
              onClick={start}
            >
              {t('Start automatic calibration')}
            </Button>
          </Space>
        }
        keyboard={!isSubmittingStart}
        maskClosable={!isSubmittingStart}
        onCancel={closePlan}
        open={Boolean(plan)}
        title={t('Review batch plan')}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {error && (
            <Alert
              type="error"
              showIcon
              message={calibrationErrorText(error)}
            />
          )}
          <Typography.Text strong>
            {t('Batch plan · {0} screens', [plan?.screens.length ?? 0])}
          </Typography.Text>
          <BoundaryPreview plan={plan} />
          {plan?.screens.some(({ screenId }) =>
            screens.some(
              (screen) =>
                screen.screenId === screenId &&
                screen.status === 'mapping-required',
            ),
          ) && (
            <Alert
              type="warning"
              showIcon
              message={t(
                'Open all calibration pages and keep them fullscreen before starting.',
              )}
            />
          )}
          <ol>
            {plan?.screens.map((screen) => {
              const liveScreen = screens.find(
                ({ screenId }) => screenId === screen.screenId,
              );
              const status =
                liveScreen?.status === 'mapping-required'
                  ? screenStatus(liveScreen)
                  : calibrationStatus(
                      screen.calibrated,
                      screen.cameraMappingChanged,
                    );
              return (
                <li key={screen.screenId}>
                  <Typography.Text strong={screen.startsHere}>
                    {screen.name}
                  </Typography.Text>{' '}
                  <span className={`calib-tag calib-tag--${status.tone}`}>
                    {status.label}
                  </span>
                  {screen.startsHere && (
                    <Tag color="blue">{t('Starts here')}</Tag>
                  )}
                  {screen.expectedCenterMm && (
                    <div>
                      <Typography.Text type="secondary">
                        {t('Expected stylus start: X {0} mm / Y {1} mm', [
                          screen.expectedCenterMm.x.toFixed(1),
                          screen.expectedCenterMm.y.toFixed(1),
                        ])}
                      </Typography.Text>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          <Checkbox
            checked={horizontalConfirmed}
            onChange={(event) => setHorizontalConfirmed(event.target.checked)}
          >
            {t(
              'All screens are fixed horizontally and the tool has elastic compliance.',
            )}
          </Checkbox>
          <Checkbox
            checked={manualAcceptance}
            onChange={(event) => setManualAcceptance(event.target.checked)}
          >
            {t('Pause for acceptance on each screen')}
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
