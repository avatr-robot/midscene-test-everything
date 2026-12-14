import type {
  AssistedCalibrationState,
  CalibrationBatchState,
  CalibrationBoundaryOverlay,
  CalibrationMotionPreview,
  CalibrationPreviewPositions,
  CalibrationReferenceGuidance,
  CalibrationTechnicalSummary,
  DebugLogoDrawingStatus,
  WebPoint,
  WorkstationScreenState,
} from '@midscene/robotics-shared/assisted-contracts';
import { applyHomography } from '@midscene/robotics-shared/camera/vision-geometry';
import {
  type CameraCorrection,
  SCREEN_DRIFT_DETECTION_ENABLED,
  calibrationAccepted,
  isPayloadReadbackPending,
} from '@midscene/robotics-shared/contracts';
import { markerCaptureRecommended } from '@midscene/robotics-shared/marker-contracts';
import type {
  DetectionFrame,
  MarkerCalibrationCreateResult,
  MarkerCalibrationDetectionResponse,
  MarkerCalibrationTarget,
} from '@midscene/robotics-shared/marker-contracts';
import { supportsFlangeContact } from '@midscene/robotics-shared/setup-contracts';
import {
  Alert,
  App,
  Button,
  ConfigProvider,
  Dropdown,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Tabs,
  Typography,
} from 'antd';
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type CalibrationCameraMode,
  activateCameraImaging,
  calibrationCameraMode,
  focusEyeLevelCamera,
  isTransientCameraRequestError,
  useCameras,
} from '../cameras';
import { createRawProjection } from '../preview/projection';
import { useArmTheme } from '../theme';
import {
  CalibrationPowerButton,
  type Configuration,
} from './CalibrationPowerButton';
import {
  CalibrationRunningStatus,
  calibrationMotionText,
} from './CalibrationRunningStatus';
import { CalibrationSetup } from './CalibrationSetup';
import { CameraCornerEditor } from './CameraCornerEditor';
import { CorrectedPreview } from './CorrectedPreview';
import { BatchClient } from './batch-client';
import {
  calibrationNavigationSteps,
  showsTeachingPositions,
  stepAfterCameraMapping,
} from './calibration-flow';
import { clearCameraPerspective } from './clear-perspective';
import { createCalibrationClient } from './client';
import { MarkerCalibrationDialog } from './components/MarkerCalibrationDialog';
import { MultiScreenCalibrationReviewDialog } from './components/MultiScreenCalibrationReviewDialog';
import { PerspectiveObservationCard } from './components/PerspectiveObservationCard';
import {
  CalibrationBatchPanel,
  type CalibrationBatchPanelHandle,
} from './components/robot-arm/CalibrationBatchPanel';
import { previewBoundaries } from './components/robot-arm/CalibrationPositionMarkers';
import { ExplorationQualitySummary } from './components/robot-arm/CalibrationQualityWarnings';
import { CalibrationTechnicalDetails } from './components/robot-arm/CalibrationTechnicalDetails';
import { CameraMappingStep } from './components/robot-arm/CameraMappingStep';
import { ExplorationProgress } from './components/robot-arm/ExplorationProgress';
import { InstallationTeaching } from './components/robot-arm/InstallationTeaching';
import { PhoneConnectDialog } from './components/robot-arm/PhoneConnectDialog';
import { ProbeStartPreview } from './components/robot-arm/ProbeStartPreview';
import {
  ReferenceGuidanceProgress,
  ReferenceMotionReading,
  ReferencePreviewMarkers,
} from './components/robot-arm/ReferenceModelReading';
import { ScreenOutlines } from './components/robot-arm/ScreenOutlines';
import { SetupIllustration } from './components/robot-arm/SetupIllustration';
import { TeachingDiagram } from './components/robot-arm/TeachingDiagram';
import { WebCalibrationWorkspace } from './components/robot-arm/WebCalibrationWorkspace';
import { useAssistedCalibration } from './hooks/useAssistedCalibration';
import { useCameraPhoneReadiness } from './hooks/useCameraPhoneReadiness';
import { useDualCameraScreens } from './hooks/useDualCameraScreens';
import { usePerspectiveValidity } from './hooks/usePerspectiveValidity';
import { useSingleReferenceProgress } from './hooks/useSingleReferenceProgress';
import {
  CalibrationLanguageProvider,
  calibrationErrorText,
  t,
  useLanguage,
} from './i18n';
import {
  finishCameraImagingForScreen,
  screenImagingSwitchError,
  shouldSwitchScreenImaging,
} from './imaging-completion';
import {
  RobotVisionApiError,
  RobotVisionClient,
  ScreenCalibClient,
  identifyScreen,
  isTransientMarkerRequestError,
  markerRequest,
} from './marker-client';
import { hasMultipleCalibrationTargets } from './multi-screen-review';
import { selectOnlineCalibrationScreens } from './online-calibration-screens';
import { rawCameraPreviewUrl, sideScreenPreviewUrl } from './preview-url';
import {
  shouldHideSelectedScreenOutline,
  shouldShowScreenOutlines,
} from './screen-outline-visibility';
import { shouldShowScreenPicker } from './screen-picker';
import {
  calibrationTargetsAfterPairing,
  connectedCalibrationScreenId,
  needsPhoneConnectionBeforeAddScreen,
  selectableScreens,
} from './screen-selection';
import { singleReferenceGuidance } from './single-reference-guidance';
import { TeachingClient } from './teaching-client';
import { isRequiredPhonePage } from './utils/phone-readiness';
import './styles.less';
import './page.less';
import './migrated-calibration.less';
interface BoundScreen {
  id: string;
  cameraId: string;
  name: string;
  pageKey?: string;
  hasCorrection?: boolean;
  hasSavedPerspective?: boolean;
  markerSlot?: number;
  correction?: CameraCorrection;
  previewPositions?: CalibrationPreviewPositions;
}

function withBoundaryPreview(
  positions: CalibrationPreviewPositions | undefined,
  preview: CalibrationPreviewPositions | undefined,
): CalibrationPreviewPositions | undefined {
  if (
    !preview ||
    (!preview.boundaries?.length &&
      !preview.cameraBoundaryLine &&
      !preview.verifiedBoundaryPreviewKey &&
      !preview.boundaryPreviewDeferred)
  )
    return positions;
  return {
    ...positions,
    boundaries: preview.boundaries ?? positions?.boundaries,
    cameraBoundaryLine:
      preview.cameraBoundaryLine ?? positions?.cameraBoundaryLine,
    verifiedBoundaryPreviewKey: preview.verifiedBoundaryPreviewKey,
    boundaryPreviewDeferred: preview.boundaryPreviewDeferred,
  };
}

function withGeometryBoundaryFallback(
  positions: CalibrationPreviewPositions | undefined,
  preview: NonNullable<
    CalibrationBatchState['postCalibrationBoundaryPreviews']
  >['side'],
  cameraId: string | undefined,
  pairedCameraId: string | undefined,
  sourceWidth: number,
  sourceHeight: number,
): CalibrationPreviewPositions | undefined {
  if (
    !preview ||
    preview.cameraId !== cameraId ||
    preview.width !== sourceWidth ||
    preview.height !== sourceHeight ||
    !preview.lines.length
  )
    return positions;
  const existing = previewBoundaries(positions);
  const additional = preview.lines.filter(
    ({ cameraId: id }) =>
      id !== undefined &&
      (id === cameraId || id === pairedCameraId) &&
      !existing.some(
        (saved) => saved.cameraPositionVerified && saved.cameraId === id,
      ),
  );
  return additional.length
    ? { ...positions, boundaries: [...existing, ...additional] }
    : positions;
}

function mergeBoundaryPreviews(
  screens: BoundScreen[],
  latest: BoundScreen[],
  cameraId: string,
) {
  const latestById = new Map(
    latest
      .filter((screen) => screen.cameraId === cameraId)
      .map((screen) => [screen.id, screen]),
  );
  return screens.map((screen) => {
    const updated = latestById.get(screen.id);
    if (screen.cameraId !== cameraId) return screen;
    const mappingMatches =
      screen.correction &&
      updated?.correction &&
      JSON.stringify(updated.correction) === JSON.stringify(screen.correction);
    return {
      ...screen,
      previewPositions: withBoundaryPreview(
        screen.previewPositions,
        mappingMatches ? updated?.previewPositions : undefined,
      ),
    };
  });
}

function verifiedBoundaryLines(
  positions: CalibrationPreviewPositions | undefined,
  cameraId: string,
  sideCameraId?: string,
) {
  return (positions?.boundaries ?? []).filter(
    (line) =>
      line.cameraPositionVerified &&
      ((line.role === 'overhead' && line.cameraId === cameraId) ||
        (line.role === 'side' &&
          sideCameraId &&
          line.cameraId === sideCameraId)),
  );
}

function verifiedBoundaryPreview(
  screens: BoundScreen[],
  cameraId: string,
  sideCameraId?: string,
) {
  const mapped = screens
    .filter((screen) => screen.cameraId === cameraId && screen.correction)
    .sort((a, b) => a.id.localeCompare(b.id));
  const source = mapped.find(
    (screen) => screen.previewPositions?.verifiedBoundaryPreviewKey,
  );
  const key = source?.previewPositions?.verifiedBoundaryPreviewKey;
  const frame = source?.correction;
  const lines = new Map<string, CalibrationBoundaryOverlay>();
  for (const screen of mapped) {
    if (
      !frame ||
      !screen.correction ||
      screen.correction.sourceWidth !== frame.sourceWidth ||
      screen.correction.sourceHeight !== frame.sourceHeight ||
      screen.previewPositions?.verifiedBoundaryPreviewKey !== key
    )
      continue;
    for (const line of verifiedBoundaryLines(
      screen.previewPositions,
      cameraId,
      sideCameraId,
    )) {
      if (line.role && !lines.has(line.role)) lines.set(line.role, line);
    }
  }
  return {
    scope: JSON.stringify([
      cameraId,
      sideCameraId,
      key,
      mapped.map(({ id, correction }) => [id, correction]),
    ]),
    frame,
    boundaries: [...lines.values()],
  };
}

interface SingleStatus {
  phase: string;
  attemptId?: string;
  error?: string;
  technicalSummary?: CalibrationTechnicalSummary;
}

/** The camera mapping → screen calibration flow inside the host's wizard. */
export function GuidedCalibrationWorkspace({
  id,
  cameraId,
  onClose,
  onScreenChange,
  initialStep = 0,
}: {
  id: string;
  cameraId: string;
  onClose(screenId?: string): void;
  onScreenChange?(id: string): void;
  initialStep?: 0 | 1;
}) {
  const theme = useArmTheme();
  return (
    <ConfigProvider theme={theme}>
      <App className="guided-calibration-root">
        <CalibrationLanguageProvider>
          <GuidedContent
            id={id}
            cameraId={cameraId}
            onClose={onClose}
            onScreenChange={onScreenChange}
            initialStep={initialStep}
          />
        </CalibrationLanguageProvider>
      </App>
    </ConfigProvider>
  );
}
function GuidedContent({
  id,
  cameraId,
  onClose,
  onScreenChange,
  initialStep,
}: {
  id: string;
  cameraId: string;
  onClose(screenId?: string): void;
  onScreenChange?(id: string): void;
  initialStep: 0 | 1;
}) {
  const language = useLanguage();
  const { message, modal } = App.useApp();
  const workspaceCameras = useCameras((state) => state.cameras);
  const cameraMode: CalibrationCameraMode = useMemo(
    () => calibrationCameraMode(workspaceCameras),
    [workspaceCameras],
  );
  const dualCameraMode = cameraMode === 'dual';
  const [selectedId, setSelectedId] = useState(id);
  // Keep the displayed device until the requested device and its attempt are ready.
  const [requestedId, setRequestedId] = useState(id);
  const requestedScreen = useRef(id);
  const displayedScreen = useRef(id);
  const switching = requestedId !== selectedId;
  const requestScreen = useCallback((next: string) => {
    requestedScreen.current = next;
    setRequestedId(next);
  }, []);
  const [step, setStep] = useState<number>(initialStep);
  const [previewTab, setPreviewTab] = useState('camera');
  const initialStepPending = useRef(true);
  const resumeCalibration = useRef<string>();
  const restoringMapping = useRef<string>();
  const [loadedConfig, setConfig] = useState<Configuration>();
  const config =
    loadedConfig?.deviceId === selectedId ? loadedConfig : undefined;
  const camera =
    loadedConfig?.camera.id === cameraId ? loadedConfig.camera : undefined;
  const singleCameraTeachingReady =
    !dualCameraMode && Boolean(config?.installationTaught);
  const flow = useRef<HTMLDivElement>(null);
  const footerShell = useRef<HTMLElement>(null);
  const previousHeight = useRef({ flow: 0, footer: 0 });
  const [screens, setScreens] = useState<BoundScreen[]>([]);
  const [states, setStates] = useState<WorkstationScreenState[]>([]);
  const [screenStatesBatchId, setScreenStatesBatchId] = useState<string>();
  const [screenListError, setScreenListError] = useState<string>();
  const [error, setError] = useState<string>();
  const [mappingError, setMappingError] = useState<string>();
  const [singleTerminal, setSingleTerminal] = useState<
    SingleStatus & { screenId: string }
  >();
  const [teachingRevision, setTeachingRevision] = useState(0);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const [imagingSwitchError, setImagingSwitchError] = useState<string>();
  const [closing, setClosing] = useState(false);
  const [illustrationContainer, setIllustrationContainer] =
    useState<HTMLDivElement | null>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [batchStopTarget, setBatchStopTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const [batchActionTarget, setBatchActionTarget] =
    useState<HTMLDivElement | null>(null);
  const [phonesOpen, setPhonesOpen] = useState(false);
  const [claimedBeforePairing, setClaimedBeforePairing] =
    useState<ReadonlySet<string>>();
  /** Auto-create every connected page only for an explicit initial setup. */
  const [
    firstScreenCalibrationForConnection,
    setFirstScreenCalibrationForConnection,
  ] = useState(false);
  const [markerOpen, setMarkerOpen] = useState<boolean | string>(
    initialStep === 1,
  );
  /** Add Screen opened the marker session for explicit target IDs. */
  const [markerAdd, setMarkerAdd] = useState(false);
  const [detectionScreensOverride, setDetectionScreensOverride] =
    useState<ReadonlyArray<{ id: string; name: string; pageKey?: string }>>();
  /** The manual corner editor, handed over from a failed marker pass. */
  const [perspectiveEditor, setPerspectiveEditor] = useState(false);
  const [retryId, setRetryId] = useState<string>();
  const [markerSession, setMarkerSession] =
    useState<MarkerCalibrationCreateResult>();
  const [review, setReview] = useState<
    MarkerCalibrationDetectionResponse & {
      token: string;
      mappingErrors?: Record<string, string>;
    }
  >();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewing, setReviewing] = useState<{
    target: MarkerCalibrationTarget;
    frame?: DetectionFrame;
  }>();
  const [applying, setApplying] = useState(false);
  const [batch, setBatch] = useState<CalibrationBatchState | null>();
  const [batchPollError, setBatchPollError] = useState<string>();
  const batchPollSequence = useRef(0);
  const acceptBatchSnapshot = useCallback(
    (
      snapshot: CalibrationBatchState | null | undefined,
      readError?: string,
    ) => {
      batchPollSequence.current++;
      if (snapshot !== undefined) setBatch(snapshot);
      setBatchPollError(readError);
    },
    [],
  );
  const referenceGuidance =
    batch?.cameraId === cameraId ? batch?.referenceGuidance : undefined;
  const previousReferenceGuidance = useRef<CalibrationReferenceGuidance>();
  const boundaryPreviewRequest = useRef<AbortController>();
  const screensRequestSequence = useRef(0);
  const latestScreensSnapshot = useRef(0);
  const boundaryCamera = useRef(cameraId);
  boundaryCamera.current = cameraId;
  useEffect(() => () => boundaryPreviewRequest.current?.abort(), [cameraId]);
  const refreshBoundaryPreviews = useCallback(() => {
    if (boundaryCamera.current !== cameraId) return;
    boundaryPreviewRequest.current?.abort();
    const abort = new AbortController();
    boundaryPreviewRequest.current = abort;
    const sequence = ++screensRequestSequence.current;
    void markerRequest<{ screens: BoundScreen[] }>(
      '/api/screens',
      undefined,
      abort.signal,
    )
      .then(({ screens: latest }) => {
        if (
          abort.signal.aborted ||
          boundaryCamera.current !== cameraId ||
          sequence < latestScreensSnapshot.current
        )
          return;
        latestScreensSnapshot.current = sequence;
        setScreens((current) =>
          mergeBoundaryPreviews(current, latest, cameraId),
        );
      })
      .catch(() => undefined);
  }, [cameraId]);
  useEffect(() => {
    const previous = previousReferenceGuidance.current;
    previousReferenceGuidance.current = referenceGuidance;
    if (
      previous?.phase === 'probing-camera-sides' &&
      referenceGuidance?.screenId === previous.screenId &&
      !['probing-camera-sides', 'manual-placement', 'failed'].includes(
        referenceGuidance.phase,
      )
    )
      refreshBoundaryPreviews();
  }, [referenceGuidance, refreshBoundaryPreviews]);
  const batchRunning = Boolean(
    batch && ['running', 'waiting', 'stopping'].includes(batch.status),
  );
  const batchActive =
    batchRunning ||
    batch?.sharedParkingDebug?.status === 'running' ||
    batch?.sharedParkingDebug?.status === 'stopping';
  const [single, setSingle] = useState<SingleStatus & { screenId: string }>();
  const lease = single?.screenId === selectedId ? single : undefined;
  const singleActive =
    lease?.phase === 'running' || lease?.phase === 'completed';
  const singleQueued =
    lease?.phase === 'starting' ||
    lease?.phase === 'queued' ||
    lease?.phase === 'cancelling';
  const singleBusy = singleQueued || lease?.phase === 'running';
  const [drawLogo, setDrawLogo] = useState(false);
  const [logoDrawing, setLogoDrawing] = useState<DebugLogoDrawingStatus | null>(
    null,
  );
  const [startingLogo, setStartingLogo] = useState(false);
  const [stoppingLogo, setStoppingLogo] = useState(false);
  const logoDrawingBusy = startingLogo || logoDrawing?.status === 'running';
  const [checkedScreen, setCheckedScreen] = useState<string>();
  const autoOpened = useRef<string>();
  /** The target created by this wizard's current Add Screen operation. */
  const pendingAddedScreen = useRef<string>();
  /** One Add Screen request at a time; a double click must not open two. */
  const addingScreen = useRef<AbortController>();
  const startingSingle = useRef<Promise<SingleStatus>>();
  const cancellingSingle = useRef(false);
  const batchPanel = useRef<CalibrationBatchPanelHandle>(null);
  const batchClient = useMemo(() => new BatchClient(cameraId), [cameraId]);
  const markerClient = useMemo(
    () => new RobotVisionClient(cameraId),
    [cameraId],
  );
  const pageClient = useMemo(() => new ScreenCalibClient(cameraId), [cameraId]);
  const base = `/api/devices/${encodeURIComponent(selectedId)}/calibration`;
  useEffect(() => () => addingScreen.current?.abort(), [base]);
  const client = useMemo(
    () =>
      createCalibrationClient({ baseUrl: base, attemptId: lease?.attemptId }),
    [base, lease?.attemptId],
  );
  const controller = useAssistedCalibration(
    client,
    JSON.stringify([selectedId, lease?.attemptId]),
    // The events endpoint exists only after /open has prepared this screen.
    !batchActive && config?.deviceId === selectedId,
  );
  const teaching = useMemo(
    () =>
      config?.input
        ? new TeachingClient(base, {
            ...config.input,
            screenProfileId: selectedId,
          })
        : undefined,
    [
      base,
      config?.input?.robotProfileId,
      config?.input?.toolProfileId,
      cameraId,
      selectedId,
    ],
  );
  const savedScreens = screens.filter(
    (s) => s.cameraId === cameraId && s.hasCorrection,
  );
  const multipleScreens = savedScreens.length > 1;
  const phoneCameras = useMemo(
    () => [
      {
        id: cameraId,
        name: camera?.name ?? cameraId,
        online: true,
        screenCount: savedScreens.length,
        screens: savedScreens,
        screenBindings: savedScreens,
      },
    ],
    [
      cameraId,
      camera?.name,
      savedScreens.map((s) => `${s.id}:${s.name}:${s.pageKey}`).join('|'),
    ],
  );
  const phoneReadiness = useCameraPhoneReadiness({
    active: true,
    api: pageClient,
    cameras: phoneCameras,
    cameraId,
  });
  const knownScreens = selectableScreens(screens, cameraId);
  const openScreenPairing = () => {
    const claimed = knownScreens.filter(
      (screen) =>
        screen.pageKey ||
        screen.hasCorrection ||
        screen.hasSavedPerspective ||
        phoneReadiness.connection?.devices.some(
          (page) => page.cameraId === cameraId && page.screenId === screen.id,
        ),
    );
    setClaimedBeforePairing(new Set(claimed.map((screen) => screen.id)));
    setPhonesOpen(true);
  };
  const selected = screens.find((s) => s.id === selectedId);
  const phonePage = phoneReadiness.connection?.devices.find(
    (page) =>
      selected &&
      page.visible &&
      page.mode !== 'waiting' &&
      isRequiredPhonePage(page, cameraId, [selected]),
  );
  const awaitingOriginTap = phonePage?.awaitingOriginTap === true;
  const phoneConnected = Boolean(phonePage);
  const phoneFullscreen = Boolean(phonePage?.fullscreen);
  /**
   * Recalibration targets: calibrated screens and screens that already own a
   * marker slot. The first pass starts empty and adds one target per phone page
   * in scan order, so a fresh two-screen setup detects both in one pass.
   */
  const allMarkerScreens = screens.filter(
    (screen) =>
      screen.cameraId === cameraId &&
      (screen.hasCorrection || screen.markerSlot !== undefined),
  );
  const markerScreens = selectOnlineCalibrationScreens(
    allMarkerScreens,
    cameraId,
    phoneReadiness.connection?.devices,
  );
  const detectionScreens = detectionScreensOverride ?? markerScreens;
  const markerScreensKey = detectionScreens
    .map((screen) => `${screen.id}:${screen.name}:${screen.pageKey}`)
    .join('|');
  const existing = useMemo(
    () =>
      detectionScreens.map((screen) => ({
        id: screen.id,
        name: screen.name,
        pageKey: screen.pageKey,
      })),
    [markerScreensKey],
  );
  const selectScreen = useCallback(
    (next: string) => {
      resumeCalibration.current = undefined;
      restoringMapping.current = undefined;
      setCheckedScreen(undefined);
      autoOpened.current = undefined;
      previousHeight.current = {
        flow: flow.current?.offsetHeight ?? 0,
        footer: footerShell.current?.offsetHeight ?? 0,
      };
      displayedScreen.current = next;
      requestScreen(next);
      setSelectedId(next);
      setSingle(undefined);
      setReview(undefined);
      setReviewOpen(false);
      setReviewing(undefined);
      setRetryId(undefined);
      setMarkerSession(undefined);
      setMarkerOpen(false);
      setClaimedBeforePairing(undefined);
      setFirstScreenCalibrationForConnection(false);
      setMarkerAdd(false);
      setPerspectiveEditor(false);
      setApplying(false);
      setMappingError(undefined);
      setImagingSwitchError(undefined);
      setError(undefined);
    },
    [requestScreen],
  );
  const connectedScreenId = connectedCalibrationScreenId(
    knownScreens,
    cameraId,
    phoneReadiness.connection?.devices ?? [],
    selectedId,
  );
  // A phone can briefly disappear while its bound page reconnects.
  const keepBatchStartScreen =
    step === 3 &&
    multipleScreens &&
    savedScreens.some((screen) => screen.id === selectedId);
  useEffect(() => {
    if (
      !keepBatchStartScreen &&
      connectedScreenId &&
      connectedScreenId !== selectedId
    )
      selectScreen(connectedScreenId);
  }, [connectedScreenId, keepBatchStartScreen, selectScreen, selectedId]);
  const currentStep = useRef(step);
  currentStep.current = step;
  const eyeLevelFocusKey = useRef<string>();
  const dismissedSingleResult = useRef<string>();
  const refreshSequence = useRef(0);
  const currentBase = useRef(base);
  currentBase.current = base;
  const refreshScreen = useCallback(
    async (screenId: string, signal: AbortSignal) => {
      const target = `/api/devices/${encodeURIComponent(screenId)}/calibration`;
      if (requestedScreen.current !== screenId || signal.aborted) return;
      const sequence = ++refreshSequence.current;
      const screensSequence = ++screensRequestSequence.current;
      const stale = () =>
        signal.aborted ||
        requestedScreen.current !== screenId ||
        sequence !== refreshSequence.current;
      const [next, listed] = await Promise.all([
        markerRequest<Configuration>(
          `${target}/configuration${currentStep.current === 2 ? '?teaching' : ''}`,
          undefined,
          signal,
        ),
        markerRequest<{ screens: BoundScreen[] }>(
          '/api/screens',
          undefined,
          signal,
        ),
      ]);
      signal.throwIfAborted();
      if (stale()) return;
      const batchSequence = batchPollSequence.current;
      const [running, status] = await Promise.allSettled([
        batchClient.calibrationBatch(signal),
        markerRequest<SingleStatus>(`${target}/status`, undefined, signal),
      ]);
      signal.throwIfAborted();
      if (stale()) return;
      if (displayedScreen.current !== screenId) {
        if (status.status === 'rejected') throw status.reason;
        if (running.status === 'rejected') throw running.reason;
        selectScreen(screenId);
      }
      setConfig(next);
      // Status checks can outlast a newer boundary-only refresh.
      const newerPreview = screensSequence < latestScreensSnapshot.current;
      if (!newerPreview) latestScreensSnapshot.current = screensSequence;
      setScreens((current) =>
        newerPreview
          ? mergeBoundaryPreviews(listed.screens, current, cameraId)
          : listed.screens,
      );
      /*
       * The camera step edits a screen, not the camera: a device id that has no
       * screen target cannot be selected, and showing it would render the raw
       * device path. Fall back to the camera's own screen, then the first one.
       */
      const selectable = listed.screens.filter(
        (screen) => screen.cameraId === cameraId,
      );
      const fallback = selectable.some((screen) => screen.id === screenId)
        ? undefined
        : (selectable.find((screen) => screen.id === cameraId) ??
          selectable[0]);
      const openingScreen = initialStepPending.current && !fallback;
      if (fallback) selectScreen(fallback.id);
      else if (initialStepPending.current) {
        initialStepPending.current = false;
        if (!next.input && initialStep !== 1) {
          setStep(0);
          setMarkerOpen(false);
        } else if (
          initialStep === 1 ||
          !next.correction ||
          next.mappingReady === false ||
          next.perspectiveValidity?.state === 'invalid'
        ) {
          if (
            initialStep !== 1 &&
            next.correction &&
            next.perspectiveValidity?.state !== 'invalid'
          )
            resumeCalibration.current = screenId;
          setStep(1);
        } else {
          const teachingReady =
            dualCameraMode || Boolean(next.installationTaught);
          setStep(stepAfterCameraMapping(cameraMode, teachingReady));
        }
      }
      if (
        running.status === 'fulfilled' &&
        batchSequence === batchPollSequence.current
      )
        setBatch(running.value);
      const singleStatus =
        status.status === 'fulfilled' ? status.value : undefined;
      if (!singleStatus || startingSingle.current || cancellingSingle.current)
        return;
      setCheckedScreen(running.status === 'fulfilled' ? screenId : undefined);
      const inBatch =
        running.status === 'fulfilled' &&
        running.value &&
        ['running', 'waiting', 'stopping'].includes(running.value.status);
      const busy =
        !inBatch &&
        ['queued', 'running', 'cancelling'].includes(singleStatus.phase);
      const completed = !inBatch && singleStatus.phase === 'completed';
      setSingle(busy || completed ? { ...singleStatus, screenId } : undefined);
      if (
        busy ||
        inBatch ||
        (completed && openingScreen && initialStep !== 1 && next.correction)
      )
        setStep(3);
      else if (currentStep.current === 3) {
        if (!dualCameraMode && !next.installationTaught) {
          setStep(2);
        } else {
          const hasUsableCorrection =
            Boolean(next.correction) &&
            next.perspectiveValidity?.state !== 'invalid';
          // The batch can restore page mappings during preparation.
          const canDeferPageMapping =
            Boolean(next.input) &&
            hasUsableCorrection &&
            selectable.some(
              (screen) => screen.id !== screenId && screen.hasCorrection,
            );
          const needsPageMapping = !completed && next.mappingReady === false;
          if (!next.correction || (needsPageMapping && !canDeferPageMapping)) {
            if (hasUsableCorrection) resumeCalibration.current = screenId;
            setStep(1);
          }
        }
      }
      setSingleTerminal(
        !inBatch &&
          (singleStatus.phase === 'error' ||
            (singleStatus.phase === 'cancelled' &&
              singleStatus.technicalSummary)) &&
          singleStatus.attemptId !== dismissedSingleResult.current
          ? { ...singleStatus, screenId }
          : undefined,
      );
    },
    [
      batchClient,
      cameraId,
      cameraMode,
      dualCameraMode,
      initialStep,
      selectScreen,
    ],
  );
  const refresh = useCallback(
    (signal = AbortSignal.timeout(15000)) => refreshScreen(selectedId, signal),
    [selectedId, refreshScreen],
  );
  const [connectingPage, setConnectingPage] = useState<string>();
  const connectPage = useCallback(
    async (id: string, camera: string, assignCamera = false) => {
      setConnectingPage(id);
      try {
        if (assignCamera) await pageClient.assignScreenDeviceCamera(id, camera);
        else
          await pageClient.assignScreenDevice(id, {
            role: 'mapping',
            cameraId: camera,
          });
        await refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setConnectingPage(undefined);
      }
    },
    [pageClient, refresh],
  );
  /**
   * Saving the perspective is what confirms the camera mapping: the host keeps
   * the correction on that screen's camera session and rebuilds the page
   * mapping, so the later steps and the marker review read one geometry.
   */
  const applyCorrection = useCallback(
    async (
      updates: ReadonlyArray<{
        screenId: string;
        correction: CameraCorrection;
      }>,
    ) => {
      for (const update of updates)
        await markerRequest<Configuration>(
          `/api/devices/${encodeURIComponent(update.screenId)}/calibration/camera/correction`,
          update.correction,
        );
      // Page mapping needs the saved tool setup; a bench that has not saved it
      // yet keeps the perspective and maps during the tool step. The host
      // rebinds an existing mapping to the manual corners without replaying
      // marker detection or camera imaging calibration.
      if (currentBase.current !== base) return;
      setMappingError(undefined);
      await refresh();
    },
    [base, refresh],
  );
  /**
   * Clearing keeps the screen, its page link and its marker slot; only the
   * framing the camera was applying is released, so the same glass can be
   * mapped again without pairing it a second time.
   */
  const clearCorrection = useCallback(async () => {
    await clearCameraPerspective(pageClient, { cameraId, cameraMode });
    if (cameraMode === 'single')
      setTeachingRevision((revision) => revision + 1);
    // Keep the correction cleared until the operator starts a new pass.
    autoDetectStarted.current = selectedId;
    setError(undefined);
    setMappingError(undefined);
    await refresh();
  }, [cameraId, cameraMode, pageClient, refresh, selectedId]);
  useEffect(() => {
    const abort = new AbortController();
    const target = `/api/devices/${encodeURIComponent(requestedId)}/calibration`;
    const obsolete = () =>
      abort.signal.aborted || requestedScreen.current !== requestedId;
    let opened = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const signal = AbortSignal.any([
        abort.signal,
        AbortSignal.timeout(15000),
      ]);
      let pairingConflict = false;
      try {
        if (!opened) {
          const { screens: available } = await markerRequest<{
            screens: BoundScreen[];
          }>('/api/screens', undefined, signal);
          if (obsolete()) return;
          const selectable = available.filter(
            (screen) => screen.cameraId === cameraId,
          );
          if (!selectable.some((screen) => screen.id === requestedId)) {
            const fallback =
              selectable.find((screen) => screen.id === cameraId) ??
              selectable[0];
            if (fallback) {
              selectScreen(fallback.id);
              return;
            }
          }
          const openedScreen = await markerRequest<{
            pairingConflict?: boolean;
            awaitingPreview?: boolean;
          }>(`${target}/open`, {}, signal);
          if (obsolete()) return;
          pairingConflict = openedScreen.pairingConflict === true;
          opened = !openedScreen.awaitingPreview;
        }
        await refreshScreen(requestedId, signal);
        if (obsolete()) return;
        if (pairingConflict)
          setError(
            t(
              'The preview phone does not match this screen’s saved binding. Use the bound phone or release the binding first.',
            ),
          );
        setLoadError(undefined);
      } catch (cause) {
        opened = false;
        if (obsolete()) return;
        /*
         * This poll shares the screen transport with marker detection. A
         * timeout while a capture owns the connection is transport pressure,
         * not a screen-load failure; retry quietly instead of flashing
         * "signal timed out" over the calibration step.
         */
        if (isTransientMarkerRequestError(cause)) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (requestedId !== displayedScreen.current) {
          requestScreen(displayedScreen.current);
          setError(message);
        } else {
          setLoadError(message);
        }
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void poll(), 1500);
      }
    };
    setLoadError(undefined);
    void poll();
    return () => {
      refreshSequence.current++;
      abort.abort();
      clearTimeout(timer);
    };
  }, [cameraId, refreshScreen, requestedId, requestScreen, selectScreen]);
  const current = batch?.items[batch.currentIndex];
  const awaitingBatchPhone =
    batch?.status === 'waiting' &&
    (current?.status === 'awaiting-phone' ||
      current?.status === 'awaiting-mapping');
  const waitingForScreen =
    (phonesOpen && !phoneConnected) ||
    states.some(
      (state) =>
        state.cameraId === cameraId &&
        state.screenId === selectedId &&
        state.status === 'mapping-required',
    );
  const screenListInterval = awaitingBatchPhone
    ? 1500
    : batchActive || singleBusy
      ? undefined
      : waitingForScreen
        ? 1500
        : 10_000;
  const completedScreenListBatchId =
    batch?.status === 'completed' && batch.cameraId === cameraId
      ? batch.id
      : undefined;
  useEffect(() => {
    setScreenListError(undefined);
    if (step !== 3 || screenListInterval === undefined) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    let failures = 0;
    const poll = async () => {
      clearTimeout(timer);
      if (abort.signal.aborted || document.hidden || pending) return;
      pending = true;
      try {
        const nextStates = await batchClient.screens(abort.signal);
        if (!abort.signal.aborted) {
          failures = 0;
          setStates(nextStates);
          setScreenStatesBatchId(completedScreenListBatchId);
          setScreenListError(undefined);
        }
      } catch (cause) {
        if (!abort.signal.aborted && ++failures >= 2)
          setScreenListError(
            cause instanceof Error && cause.name === 'TimeoutError'
              ? 'Screen list refresh timed out'
              : 'Could not refresh the screen list',
          );
      } finally {
        pending = false;
        if (!abort.signal.aborted && !document.hidden)
          timer = setTimeout(refreshScreenList, screenListInterval);
      }
    };
    const refreshScreenList = () => void poll();
    refreshScreenList();
    window.addEventListener('focus', refreshScreenList);
    document.addEventListener('visibilitychange', refreshScreenList);
    return () => {
      abort.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', refreshScreenList);
      document.removeEventListener('visibilitychange', refreshScreenList);
    };
  }, [
    batchClient,
    step,
    selectedId,
    screenListInterval,
    completedScreenListBatchId,
    batch?.status,
    phoneConnected,
    config?.mappingReady,
  ]);
  const markerKey = useMemo(
    () => ({ id: cameraId, deviceId: cameraId }),
    [cameraId],
  );
  const activeId = batchRunning && current ? current.deviceId : selectedId;
  useEffect(() => onScreenChange?.(activeId), [activeId, onScreenChange]);
  const activeScreen = screens.find((screen) => screen.id === activeId);
  const activeConfig = config?.deviceId === activeId ? config : undefined;
  const perspective = usePerspectiveValidity(
    `/api/devices/${encodeURIComponent(activeId)}/calibration`,
    Boolean(activeConfig?.correction ?? activeScreen?.correction),
    activeConfig?.correctionKey ?? JSON.stringify(activeScreen?.correction),
  );
  const perspectiveState = (
    perspective.summary ?? activeConfig?.perspectiveValidity
  )?.state;
  const outlineBlocked = perspectiveState === 'invalid';
  const dualCameraScreens = useDualCameraScreens({
    cameraId,
    // The screen step only watches the eye-level camera; the batch owns it there.
    active: dualCameraMode && (step === 1 || step === 3) && !closing,
    readOnly: step === 3,
    pollMs: step === 3 ? 5_000 : undefined,
    ready:
      Boolean(
        config?.camera.online &&
          config.correction &&
          (config.mappingReady || controller.setup.mapping),
      ) &&
      !switching &&
      !phonesOpen &&
      !markerOpen &&
      !reviewOpen &&
      !perspectiveEditor &&
      !applying &&
      !controller.busy &&
      !batchActive &&
      !singleBusy &&
      !logoDrawingBusy &&
      !config?.armState?.state.moving &&
      !config?.armState?.state.dragMode &&
      !mappingError &&
      !outlineBlocked,
    screenRevision: JSON.stringify(
      savedScreens
        .map(({ id, pageKey, correction }) => ({
          id,
          pageKey,
          correction,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ),
    readyScreenIds: savedScreens
      .filter((screen) =>
        phoneReadiness.readyPhones.some(
          (page) =>
            !page.awaitingOriginTap &&
            isRequiredPhonePage(page, cameraId, [screen]),
        ),
      )
      .map(({ id }) => id)
      .sort(),
  });
  const sideCamera =
    dualCameraMode && (step === 1 || step === 3)
      ? dualCameraScreens.data?.sideCamera
      : undefined;
  const sideCameraId = sideCamera?.id;
  const postponedBatch =
    batch?.cameraId === cameraId && batch.postponeBoundary ? batch : undefined;
  const geometryPreviews =
    step === 3 &&
    postponedBatch?.status === 'completed' &&
    postponedBatch.postCalibrationBoundaryIssue !== 'context-changed'
      ? postponedBatch.postCalibrationBoundaryPreviews
      : undefined;
  const verifiedOnly =
    dualCameraMode &&
    step === 3 &&
    (multipleScreens || Boolean(postponedBatch));
  const verifiedPreview = useMemo(
    () => verifiedBoundaryPreview(screens, cameraId, sideCameraId),
    [screens, cameraId, sideCameraId],
  );
  const [heldBoundaryPreview, setHeldBoundaryPreview] = useState<{
    batchId: string;
    preview: ReturnType<typeof verifiedBoundaryPreview>;
  }>();
  const pendingBoundaryBatchId =
    postponedBatch?.postCalibrationBoundary === 'pending'
      ? postponedBatch.id
      : undefined;
  useEffect(() => {
    if (!pendingBoundaryBatchId || !batchRunning || !sideCameraId) return;
    setHeldBoundaryPreview((held) =>
      held?.batchId === pendingBoundaryBatchId
        ? held
        : { batchId: pendingBoundaryBatchId, preview: verifiedPreview },
    );
  }, [pendingBoundaryBatchId, batchRunning, sideCameraId, verifiedPreview]);
  // Use the same raw-frame projection throughout a batch, even when the
  // selected screen and its provisional geometry change.
  const heldPreview =
    heldBoundaryPreview?.batchId === pendingBoundaryBatchId
      ? heldBoundaryPreview?.preview
      : undefined;
  const displayedBoundaries =
    heldPreview && heldPreview.scope !== verifiedPreview.scope
      ? undefined
      : (heldPreview ?? verifiedPreview);
  const activePreviewTab =
    previewTab === 'side' && !sideCamera ? 'camera' : previewTab;
  const associatingScreens =
    dualCameraMode && (dualCameraScreens.busy || dualCameraScreens.waiting);
  /*
   * Every screen with a saved perspective is drawn on the live preview at
   * once; the selected one carries the freshest correction and the verdict.
   */
  const asideOutlines = shouldShowScreenOutlines(
    controller.setup.imaging,
    applying,
  )
    ? knownScreens.flatMap((entry) => {
        const quad =
          activeConfig && entry.id === activeId
            ? activeConfig.correction
            : entry.correction;
        if (
          !quad ||
          shouldHideSelectedScreenOutline({
            awaitingOriginTap,
            markerAdd,
            markerOpen,
            screenId: entry.id,
            selectedId,
            step,
          })
        )
          return [];
        let previewPositions;
        if (
          entry.id === activeId &&
          showsTeachingPositions(step) &&
          !outlineBlocked
        ) {
          previewPositions =
            activeConfig?.previewPositions ?? entry.previewPositions;
          if (verifiedOnly) {
            previewPositions = withBoundaryPreview(
              previewPositions,
              displayedBoundaries?.frame?.sourceWidth === quad.sourceWidth &&
                displayedBoundaries.frame.sourceHeight === quad.sourceHeight
                ? displayedBoundaries
                : undefined,
            );
          } else if (
            dualCameraMode &&
            step === 3 &&
            (entry.previewPositions?.boundaries?.length ||
              entry.previewPositions?.boundaryPreviewDeferred) &&
            entry.correction &&
            JSON.stringify(entry.correction) === JSON.stringify(quad)
          )
            previewPositions = withBoundaryPreview(
              previewPositions,
              entry.previewPositions,
            );
          if (
            dualCameraMode &&
            !verifiedOnly &&
            !previewPositions?.boundaryPreviewDeferred &&
            !previewPositions?.boundaries?.length &&
            !previewPositions?.cameraBoundaryLine
          ) {
            // A calibrated neighbour can locate the shared limit in this frame.
            const neighborPreview = knownScreens.find(
              (screen) =>
                screen.id !== activeId &&
                screen.correction?.sourceWidth === quad.sourceWidth &&
                screen.correction?.sourceHeight === quad.sourceHeight &&
                screen.previewPositions?.boundaries?.some(
                  ({ cameraPositionVerified }) => cameraPositionVerified,
                ),
            )?.previewPositions;
            if (neighborPreview)
              previewPositions = withBoundaryPreview(
                previewPositions,
                neighborPreview,
              );
          }
          previewPositions = withGeometryBoundaryFallback(
            previewPositions,
            geometryPreviews?.overhead,
            cameraId,
            sideCameraId,
            quad.sourceWidth,
            quad.sourceHeight,
          );
        }
        return [
          {
            id: entry.id,
            name: entry.name,
            correction: quad,
            previewPositions,
            active: entry.id === activeId,
            validity:
              entry.id === activeId ? perspective.summary?.state : undefined,
          },
        ];
      })
    : [];
  const sideOutlines = (dualCameraScreens.data?.screens ?? []).flatMap(
    (match) => {
      const screen = knownScreens.find(({ id }) => id === match.screenId);
      if (match.status !== 'associated' || !screen) return [];
      const { sourceWidth, sourceHeight, left, top, right, bottom } =
        match.region;
      let previewPositions: CalibrationPreviewPositions | undefined;
      if (screen.id === activeId && !outlineBlocked) {
        const positions = match.previewPositions;
        previewPositions = withGeometryBoundaryFallback(
          verifiedOnly
            ? withBoundaryPreview(positions, {
                boundaries: verifiedBoundaryLines(
                  positions,
                  cameraId,
                  sideCameraId,
                ),
              })
            : positions,
          geometryPreviews?.side,
          sideCameraId,
          cameraId,
          sourceWidth,
          sourceHeight,
        );
      }
      return [
        {
          id: screen.id,
          name: screen.name,
          active: screen.id === activeId,
          // Both boundaries use the same camera view as this associated screen.
          previewPositions,
          correction: {
            sourceWidth,
            sourceHeight,
            rotation: 0 as const,
            points: {
              topLeft: { x: left, y: top },
              topRight: { x: right, y: top },
              bottomRight: { x: right, y: bottom },
              bottomLeft: { x: left, y: bottom },
            },
          },
        },
      ];
    },
  );
  /*
   * The single-screen search keeps its model rounds on a transient server
   * snapshot; adapt it to the guidance shape so the running status, preview
   * overlays and legend match the batch page instead of going blank.
   */
  const singleProgress = useSingleReferenceProgress(
    activeId,
    step === 3 && singleBusy && !switching,
  );
  const singleGuidance = singleReferenceGuidance(singleProgress, activeId);
  const batchGuidance =
    step === 3 &&
    !batchPollError &&
    referenceGuidance?.screenId === activeId &&
    batch?.status !== 'stopping' &&
    (batchRunning || referenceGuidance.phase === 'failed')
      ? referenceGuidance
      : undefined;
  const guidance = batchGuidance ?? singleGuidance;
  const showLiveMotion =
    step === 3 &&
    batch?.cameraId === cameraId &&
    batch.status === 'running' &&
    !batchPollError &&
    !switching &&
    !guidance?.visionRecovery;
  const motionPreview = showLiveMotion ? batch?.motionPreview : undefined;
  const motionPhase =
    showLiveMotion &&
    (guidance?.phase === 'moving' || guidance?.phase === 'lifting')
      ? guidance.phase
      : undefined;
  const showReferenceTargets =
    (showLiveMotion || (step === 3 && !switching && Boolean(singleGuidance))) &&
    guidance !== undefined &&
    guidance.phase !== 'ready' &&
    guidance.phase !== 'failed';
  const entryPreview = showReferenceTargets
    ? guidance?.entryPreview
    : undefined;
  const liveObservation =
    showReferenceTargets &&
    !motionPhase &&
    !motionPreview &&
    guidance?.phase !== 'manual-placement'
      ? guidance?.observation
      : undefined;
  const overheadCorrection =
    activeConfig?.correction ?? activeScreen?.correction;
  const activeSideOutline = sideOutlines.find(({ id }) => id === activeId);
  const sideCorrection = activeSideOutline?.correction;
  const landing = liveObservation?.landing;
  const showLandingPoint = Boolean(landing?.point && !landing.issue);
  const overheadReference = {
    ...landing?.overhead,
    tip: landing?.overhead?.tip ?? liveObservation?.overheadTip,
    landing: showLandingPoint ? landing?.overhead?.landing : undefined,
  };
  const sideReference = {
    ...landing?.side,
    tip: landing?.side?.tip ?? liveObservation?.sideTip,
    landing: showLandingPoint ? landing?.side?.landing : undefined,
  };
  const referenceViews = [
    overheadCorrection && overheadReference,
    sideCorrection && sideCamera && sideReference,
  ];
  const hasReferenceCenter = Boolean(
    (overheadCorrection && !entryPreview && !motionPreview?.overhead) ||
      (sideCorrection && sideCamera && sideReference.center),
  );
  const hasReferenceTip = referenceViews.some((view) => view?.tip);
  const hasReferenceAxis = referenceViews.some(
    (view) => view?.tip && view.shaft,
  );
  const hasReferenceLanding = referenceViews.some((view) => view?.landing);
  const showReferenceLegend =
    showReferenceTargets &&
    (hasReferenceCenter || hasReferenceTip || hasReferenceLanding);
  const boundaryIssue =
    batch?.cameraId === cameraId &&
    batch.status === 'completed' &&
    batch.postCalibrationBoundary === 'pending'
      ? batch.postCalibrationBoundaryIssue
      : undefined;
  const boundaryVerified =
    postponedBatch?.status === 'completed' &&
    postponedBatch.postCalibrationBoundary === 'verified';
  const boundaryReview =
    postponedBatch?.status === 'completed' &&
    postponedBatch.postCalibrationBoundaryReview === 'retrying';
  const pendingBoundaryCamera =
    boundaryIssue === 'insufficient-evidence'
      ? batch?.postCalibrationBoundaryPendingCamera
      : undefined;
  const boundaryMessage = boundaryReview
    ? 'Screens saved. Reviewing the camera boundary in the background.'
    : pendingBoundaryCamera
      ? boundaryCameraReviewText[pendingBoundaryCamera]
      : boundaryIssue
        ? boundaryIssueText[boundaryIssue]
        : 'Camera-side boundaries verified';
  const progressClient = useMemo(
    () =>
      createCalibrationClient({
        baseUrl: `/api/devices/${encodeURIComponent(activeId)}/calibration`,
      }),
    [activeId],
  );
  const progress = useAssistedCalibration(
    progressClient,
    activeId,
    step === 3 && batchActive,
    'batch',
  );
  const previewSession = batchRunning ? progress.session : controller.session;
  const samplingTarget =
    showLiveMotion && !motionPreview?.overhead && !outlineBlocked
      ? calibrationSamplingTarget(previewSession, overheadCorrection, cameraId)
      : undefined;
  const referenceProgress =
    batchGuidance &&
    (batchGuidance.phase !== 'ready' ||
      !previewSession ||
      ['ready', 'locating-reference'].includes(previewSession.stage))
      ? batchGuidance
      : undefined;
  const hideReferenceMarker =
    step === 3 &&
    previewSession?.stage === 'collecting' &&
    (previewSession.automaticPhase === 'height' ||
      previewSession.automaticPhase === 'grid');
  const cancelSingle = async () => {
    autoOpened.current = selectedId;
    const opening = startingSingle.current;
    const status = opening ? await opening : lease;
    if (
      !status?.attemptId ||
      !['running', 'queued', 'cancelling'].includes(status.phase)
    )
      return;
    cancellingSingle.current = true;
    ++refreshSequence.current;
    setSingle({ ...status, screenId: selectedId, phase: 'cancelling' });
    try {
      await markerRequest(
        `${base}/cancel`,
        { attemptId: status.attemptId },
        AbortSignal.timeout(15000),
      );
      if (currentBase.current === base) setSingle(undefined);
    } finally {
      cancellingSingle.current = false;
      await refresh();
    }
  };
  const checkCameraBeforeCalibration = async () => {
    if (cancellingSingle.current) return;
    try {
      await cancelSingle();
      if (currentBase.current !== base) return;
      setError(undefined);
      setRetryId(undefined);
      setPerspectiveEditor(false);
      setStep(1);
      setFirstScreenCalibrationForConnection(false);
      setMarkerAdd(false);
      setMarkerOpen(true);
    } catch (cause) {
      if (currentBase.current === base)
        setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const close = async () => {
    addingScreen.current?.abort();
    setClosing(true);
    try {
      if (
        batch &&
        batch.status !== 'completed' &&
        batch.cameraId === batchClient.cameraId
      )
        await batchClient.calibrationBatchCommand(batch.id, {
          revision: batch.revision,
          action: 'stop',
        });
      await cancelSingle();
      if (config?.armState?.state.dragMode && teaching)
        await teaching.exitDrag();
      const pending = pendingAddedScreen.current;
      pendingAddedScreen.current = undefined;
      // Closing the wizard is a cancel for a screen that was only added and
      // never calibrated; a calibrated one was already cleared by `detected`.
      if (pending) await discardPendingAddedScreen(pending);
      setFirstScreenCalibrationForConnection(false);
      setMarkerAdd(false);
      onClose(selectedId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setClosing(false);
    }
  };
  const waitForImagingCalibration = useCallback(async () => {
    const focusKey = JSON.stringify([
      cameraId,
      selectedId,
      config?.correctionKey ?? config?.correction,
    ]);
    if (eyeLevelFocusKey.current !== focusKey) {
      eyeLevelFocusKey.current = focusKey;
      void focusEyeLevelCamera(cameraId, selectedId, false).catch((cause) => {
        eyeLevelFocusKey.current = undefined;
        if (isTransientCameraRequestError(cause)) return;
        if (currentBase.current === base)
          void message.warning(
            t('Eye-level focus adjustment failed: {0}', [
              cause instanceof Error ? cause.message : String(cause),
            ]),
          );
      });
    }
    try {
      await finishCameraImagingForScreen({
        screenId: selectedId,
        load: () => client.assistedCalibrationSetup(),
        activate: async () => {
          const imaging = await activateCameraImaging(cameraId, selectedId);
          if (!imaging) throw new Error('Camera imaging switch failed');
          return imaging;
        },
        shouldContinue: () => currentBase.current === base,
      });
    } catch (cause) {
      if (currentBase.current === base)
        void message.warning(
          calibrationErrorText(
            cause instanceof Error ? cause.message : String(cause),
          ),
        );
    }
  }, [
    base,
    cameraId,
    client,
    config?.correction,
    config?.correctionKey,
    message,
    selectedId,
  ]);
  const detected = useCallback(
    async (
      _session: unknown,
      result: MarkerCalibrationDetectionResponse,
      _targets: string[],
      token: string,
    ) => {
      if (currentBase.current !== base) return;
      setRetryId(undefined);
      setError(undefined);
      setMappingError(undefined);
      const { session } = result;
      /*
       * A result the workstation would trust is applied without a review pass:
       * the operator connected the screen to get a perspective, not a dialog.
       * Weak evidence opens the aggregate review only for multiple screens. A
       * single screen has a usable result applied directly; if application
       * fails, the marker dialog stays open with the error.
       */
      const confident =
        session.targets.length > 0 &&
        session.targets.every(
          (target) =>
            target.state === 'succeeded' &&
            target.result !== undefined &&
            target.display?.fullscreen === true &&
            markerCaptureRecommended(target.result),
        );
      if (!confident) {
        if (hasMultipleCalibrationTargets(session)) {
          setReview({ ...result, token });
          setReviewOpen(true);
          return;
        }
        const hasUsableResult = session.targets.some(
          (target) => target.state === 'succeeded' && target.result,
        );
        if (!hasUsableResult) {
          const message = t('No screen produced a usable calibration result');
          setMappingError(message);
          setError(message);
          throw new Error(message);
        }
      }
      setApplying(true);
      let mappingApplied = false;
      try {
        const applied = await markerClient.applyMarkerCalibration(
          session.id,
          token,
        );
        if (currentBase.current !== base) return;
        const failures = Object.values(applied.mappingErrors);
        setMappingError(
          failures.map(calibrationErrorText).join('\n') || undefined,
        );
        if (failures.length) {
          if (hasMultipleCalibrationTargets(session)) {
            setReview({
              ...result,
              token,
              mappingErrors: applied.mappingErrors,
            });
            setReviewOpen(true);
            return;
          }
          throw new Error(failures.join('\n'));
        }
        mappingApplied = true;
        await waitForImagingCalibration();
        if (currentBase.current !== base) return;
        void message.success(t('Camera mapping applied automatically'));
        pendingAddedScreen.current = undefined;
        await refresh();
        if (currentBase.current !== base) return;
        setMarkerOpen(false);
        setReview(undefined);
        setReviewOpen(false);
      } catch (cause) {
        if (currentBase.current !== base) return;
        if (!mappingApplied) {
          if (hasMultipleCalibrationTargets(session)) {
            setReview({ ...result, token });
            setReviewOpen(true);
          }
        }
        setMappingError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        if (currentBase.current === base) setApplying(false);
      }
    },
    [base, markerClient, message, refresh, waitForImagingCalibration],
  );
  /**
   * Add Screen creates the target before its marker pass. Cancelling that pass
   * must take the empty target back out, otherwise it keeps the screen picker
   * visible and leaves a screen nobody calibrated. A target that already has a
   * correction or a saved perspective is kept.
   */
  const discardPendingAddedScreen = useCallback(
    async (id: string) => {
      try {
        await pageClient.discardAddedScreen(cameraId, id);
        if (currentBase.current !== base) return;
        await refresh();
      } catch (cause) {
        if (currentBase.current === base)
          setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [base, cameraId, pageClient, refresh],
  );
  const startAddedScreenCalibration = useCallback(
    async (previouslyClaimed?: ReadonlySet<string>) => {
      if (addingScreen.current) return false;
      const operation = new AbortController();
      addingScreen.current = operation;
      let createdTarget: string | undefined;
      let createdSession: MarkerCalibrationCreateResult | undefined;
      const checkActive = () => {
        if (currentBase.current !== base) operation.abort();
        operation.signal.throwIfAborted();
      };
      try {
        let screenIds: string[] = [];
        let first = false;
        if (previouslyClaimed) {
          const { devices } = await pageClient.listScreenDevices();
          const { screens } = await markerRequest<{ screens: BoundScreen[] }>(
            '/api/screens',
            undefined,
            operation.signal,
          );
          checkActive();
          ({ screenIds, first } = calibrationTargetsAfterPairing(
            screens,
            cameraId,
            devices,
            previouslyClaimed,
          ));
        }
        if (screenIds.length === 0) {
          // A released page needs a new target. Allocating by name can reuse
          // the remaining screen bound to a different phone.
          createdTarget = (
            await markerRequest<{ id: string }>('/api/screens', { cameraId })
          ).id;
          checkActive();
          screenIds = [createdTarget];
        }
        createdSession = await markerClient.createMarkerCalibration(
          cameraId,
          undefined,
          undefined,
          screenIds,
        );
        checkActive();
        setFirstScreenCalibrationForConnection(first);
        setMarkerAdd(true);
        setMarkerSession(createdSession);
        setRetryId(undefined);
        pendingAddedScreen.current = createdTarget;
        setMarkerOpen(true);
        return true;
      } catch (cause) {
        if (createdSession)
          await markerClient
            .cancelMarkerCalibration(createdSession.id, createdSession.token)
            .catch(() => undefined);
        if (createdTarget)
          await pageClient
            .discardAddedScreen(cameraId, createdTarget)
            .catch(() => undefined);
        if (!operation.signal.aborted && currentBase.current === base)
          setError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        addingScreen.current = undefined;
      }
    },
    [base, cameraId, markerClient, pageClient],
  );
  const markerClosed = useCallback(
    (reason: 'dismissed' | 'detected') => {
      if (currentBase.current !== base) return;
      setMarkerOpen(false);
      setFirstScreenCalibrationForConnection(false);
      setMarkerAdd(false);
      setDetectionScreensOverride(undefined);
      setRetryId(undefined);
      // A completed detection hands the target to review. Cancelling a retry
      // also leaves that review available to apply the previous result.
      if (reason === 'detected' || (retryId && review)) return;
      const pending = pendingAddedScreen.current;
      pendingAddedScreen.current = undefined;
      if (pending) void discardPendingAddedScreen(pending);
    },
    [base, discardPendingAddedScreen, retryId, review],
  );
  /**
   * A screen that is connected and bound has its markers on the page already,
   * so the camera step starts the perspective pass by itself: the dialog
   * detects, the result is applied above and the status flips to applied.
   * Closing the dialog keeps it closed for that screen.
   */
  const autoDetectStarted = useRef<string>();
  useEffect(() => {
    if (
      step !== 1 ||
      markerOpen ||
      perspectiveEditor ||
      batchActive ||
      closing ||
      config?.deviceId !== selectedId ||
      !config.correction ||
      awaitingOriginTap ||
      (SCREEN_DRIFT_DETECTION_ENABLED && perspectiveState !== 'valid') ||
      resumeCalibration.current !== selectedId
    )
      return;
    if (config.mappingReady) {
      if (associatingScreens) return;
      resumeCalibration.current = undefined;
      setStep(
        stepAfterCameraMapping(
          cameraMode,
          dualCameraMode || Boolean(config.installationTaught),
        ),
      );
      return;
    }
    if (!phoneFullscreen || restoringMapping.current === base) return;
    restoringMapping.current = base;
    void client
      .mapAssistedCalibration()
      .then(() => refresh())
      .catch((cause) => {
        if (currentBase.current === base) {
          resumeCalibration.current = undefined;
          setMappingError(
            cause instanceof Error ? cause.message : String(cause),
          );
        }
      });
  }, [
    step,
    cameraMode,
    dualCameraMode,
    markerOpen,
    perspectiveEditor,
    batchActive,
    closing,
    config,
    selectedId,
    perspectiveState,
    awaitingOriginTap,
    associatingScreens,
    phoneFullscreen,
    base,
    client,
    refresh,
  ]);
  useEffect(() => {
    if (
      step !== 1 ||
      phonesOpen ||
      addingScreen.current ||
      config?.deviceId !== selectedId
    )
      return;
    if (markerOpen) {
      autoDetectStarted.current = selectedId;
      return;
    }
    if (
      perspectiveEditor ||
      (config.correction && !outlineBlocked && !awaitingOriginTap)
    )
      return;
    // Markers are only reported from a fullscreen page; opening the dialog
    // earlier would detect against a viewport the camera cannot trust.
    if (!phoneConnected || !phoneFullscreen) return;
    if (autoDetectStarted.current === selectedId) return;
    autoDetectStarted.current = selectedId;
    setFirstScreenCalibrationForConnection(false);
    setMarkerAdd(false);
    setMarkerOpen(awaitingOriginTap ? selectedId : true);
  }, [
    step,
    phonesOpen,
    markerOpen,
    perspectiveEditor,
    awaitingOriginTap,
    config?.correction,
    config?.mappingReady,
    outlineBlocked,
    phoneConnected,
    phoneFullscreen,
    selectedId,
  ]);
  const hasCorrection = Boolean(config?.correction);
  const hasSavedCalibration = calibrationAccepted(config?.result);
  const configDeviceId = config?.deviceId;
  useEffect(() => {
    if (step !== 3 || configDeviceId !== selectedId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const status = await client.debugLogoStatus();
        if (disposed) return;
        setLogoDrawing(status);
        if (status?.status === 'running') timer = setTimeout(poll, 750);
        else if (logoDrawingBusy && !startingLogo)
          void refresh().catch(() => undefined);
      } catch {
        if (!disposed && logoDrawingBusy) timer = setTimeout(poll, 1000);
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    client,
    configDeviceId,
    logoDrawingBusy,
    refresh,
    selectedId,
    startingLogo,
    step,
  ]);
  useEffect(() => {
    if (!config || config.deviceId !== selectedId) return;
    if (
      !shouldSwitchScreenImaging({
        step,
        hasCorrection,
        batchActive,
        singleBusy,
        controllerBusy: controller.busy,
        markerOpen: Boolean(markerOpen),
        perspectiveEditor,
      })
    )
      return;
    let cancelled = false;
    setImagingSwitchError(undefined);
    void activateCameraImaging(cameraId, selectedId)
      .then((imaging) => {
        if (!cancelled)
          setImagingSwitchError(screenImagingSwitchError(imaging, selectedId));
      })
      .catch((cause) => {
        if (!cancelled)
          setImagingSwitchError(
            cause instanceof Error ? cause.message : String(cause),
          );
      });
    return () => {
      cancelled = true;
    };
  }, [
    batchActive,
    cameraId,
    config?.deviceId,
    controller.busy,
    hasCorrection,
    markerOpen,
    perspectiveEditor,
    selectedId,
    singleBusy,
    step,
  ]);
  const startSingle = useCallback(async () => {
    if (startingSingle.current || !hasCorrection || logoDrawingBusy) return;
    const opening = markerRequest<SingleStatus>(`${base}/start`, {});
    startingSingle.current = opening;
    ++refreshSequence.current;
    setSingle({ screenId: selectedId, phase: 'starting' });
    try {
      const status = await opening;
      if (currentBase.current === base)
        setSingle({ ...status, screenId: selectedId });
    } catch (error) {
      if (currentBase.current === base) setSingle(undefined);
      throw error;
    } finally {
      startingSingle.current = undefined;
    }
    await refresh();
  }, [base, hasCorrection, logoDrawingBusy, refresh, selectedId]);
  const soleScreen =
    savedScreens.length === 1 && savedScreens[0].id === selectedId;
  useEffect(() => {
    if (step !== 3) {
      autoOpened.current = undefined;
      return;
    }
    if (
      !soleScreen ||
      !hasCorrection ||
      !controller.setup.mapping ||
      checkedScreen !== selectedId ||
      hasSavedCalibration ||
      logoDrawingBusy ||
      batchActive ||
      closing ||
      !config?.ready ||
      outlineBlocked
    )
      return;
    if (lease || autoOpened.current === selectedId) return;
    autoOpened.current = selectedId;
    void startSingle().catch((cause) => {
      if (currentBase.current === base) setError(String(cause));
    });
  }, [
    step,
    soleScreen,
    hasCorrection,
    controller.setup.mapping,
    checkedScreen,
    selectedId,
    hasSavedCalibration,
    logoDrawingBusy,
    batchActive,
    closing,
    config?.ready,
    outlineBlocked,
    lease,
    startSingle,
    base,
  ]);
  const recoveryMessages = {
    'manual-stop':
      'The robot was stopped manually. Confirm recovery before sampling.',
    'emergency-stop':
      config?.armState?.requiresOperatorRecovery === false
        ? 'Release the emergency stop. Recovery is checked automatically.'
        : 'Emergency stop was triggered. Confirm recovery before sampling.',
    'socket-disconnect': controller.session?.awaitingSocketRecovery
      ? 'Connection interrupted. Checking readiness before returning to sampling setup.'
      : 'Waiting for the controller to confirm it is ready.',
    fault: 'Clear the controller fault. Recovery is checked automatically.',
    pause: 'Resume the robot to continue calibration.',
    interruption: 'Waiting for the controller to confirm it is ready.',
  };
  const payloadReadbackPending =
    config?.armState?.state.enabled &&
    !config.armState.recoveryRequired &&
    isPayloadReadbackPending(config.armState.payloadApplication);
  const powerControl = config && !config.ready && !payloadReadbackPending && (
    <CalibrationPowerButton
      key={base}
      config={config}
      apply={async (action) => {
        await markerRequest(`${base}/${action}`, { confirmed: true });
        await refresh();
      }}
    />
  );
  const navigationSteps = calibrationNavigationSteps(cameraMode);
  const canVisit = (next: number) =>
    !batchActive &&
    !singleBusy &&
    !logoDrawingBusy &&
    !config?.armState?.state.moving &&
    !config?.armState?.state.dragMode &&
    (next === 0 || Boolean(config?.input)) &&
    (next < 2 || Boolean(config?.correction && controller.setup.mapping)) &&
    (next < 2 || (!outlineBlocked && !associatingScreens)) &&
    (next < 3 || dualCameraMode || singleCameraTeachingReady);
  const screenOptions = step === 1 ? knownScreens : savedScreens;
  const canChooseScreen = shouldShowScreenPicker({
    step,
    markerOpen,
    batchActive,
    screenCount: screenOptions.length,
    soleScreen,
  });
  const showBatchPanel =
    step === 3 && Boolean(camera) && (!soleScreen || batchActive);
  const selectFromScreenList =
    showBatchPanel &&
    canChooseScreen &&
    screenOptions.every(({ id }) =>
      states.some(
        (state) => state.cameraId === cameraId && state.screenId === id,
      ),
    );
  const screenSelectionDisabled = Boolean(
    switching ||
      batchActive ||
      closing ||
      singleBusy ||
      logoDrawingBusy ||
      controller.busy ||
      loadedConfig?.armState?.state.moving ||
      loadedConfig?.armState?.state.dragMode,
  );
  const chooseScreen = (id: string) => {
    if (id === requestedId || screenSelectionDisabled) return;
    requestScreen(id);
    identifyScreen(cameraId, id);
  };
  const canFinish =
    savedScreens.length > 0 &&
    savedScreens.every((screen) =>
      states.some(
        (state) =>
          state.screenId === screen.id &&
          state.cameraId === cameraId &&
          state.status === 'ready',
      ),
    );
  const batchCompleted =
    batch?.cameraId === cameraId && batch.status === 'completed';
  const finishIsPrimary = multipleScreens && canFinish && batchCompleted;
  const batchNeedsAttention =
    batch?.cameraId === cameraId &&
    (batch.status === 'failed' || batch.status === 'stopped');
  const logoOption = config &&
    !batchActive &&
    (!singleBusy || controller.session?.stage === 'ready') && (
      <Space>
        <span>{t('Draw logo after calibration')}</span>
        <Switch
          aria-label={t('Draw logo after calibration')}
          checked={drawLogo}
          disabled={closing || switching || controller.busy || logoDrawingBusy}
          onChange={setDrawLogo}
        />
      </Space>
    );
  const selectedLogoDrawing =
    logoDrawing?.screenId === selectedId ? logoDrawing : null;
  const debugDrawing = (
    <>
      <Popconfirm
        title={t('Confirm the motion area is clear. The robot will move.')}
        okText={t('Start drawing')}
        cancelText={t('Cancel')}
        onConfirm={() => {
          setError(undefined);
          setStartingLogo(true);
          void client
            .startDebugLogo()
            .then(
              (status) => setLogoDrawing(status),
              (cause) =>
                setError(
                  cause instanceof Error ? cause.message : String(cause),
                ),
            )
            .finally(() => setStartingLogo(false));
        }}
      >
        <Button
          size="small"
          type="link"
          loading={logoDrawingBusy}
          disabled={
            closing ||
            !config?.ready ||
            !hasSavedCalibration ||
            !phoneConnected ||
            !phoneFullscreen ||
            !hasCorrection ||
            outlineBlocked ||
            Boolean(
              config?.armState?.state.dragMode ||
                config?.armState?.state.moving,
            ) ||
            batchActive ||
            singleBusy ||
            controller.busy ||
            logoDrawingBusy
          }
        >
          {t('Debug drawing')}
        </Button>
      </Popconfirm>
      {selectedLogoDrawing?.status === 'running' && (
        <Button
          danger
          size="small"
          loading={stoppingLogo}
          onClick={() => {
            setStoppingLogo(true);
            void markerRequest('/api/arm/stop', {})
              .catch((cause) => {
                setError(
                  cause instanceof Error ? cause.message : String(cause),
                );
              })
              .finally(() => setStoppingLogo(false));
          }}
        >
          {t('Stop drawing')}
        </Button>
      )}
      {selectedLogoDrawing?.status === 'failed' && (
        <Alert
          type="error"
          message={calibrationErrorText(
            selectedLogoDrawing.error ?? 'Logo drawing stopped',
          )}
        />
      )}
    </>
  );
  const batchAction = multipleScreens && (
    <Button
      type={finishIsPrimary || batchNeedsAttention ? 'default' : 'primary'}
      disabled={
        closing ||
        !config?.ready ||
        !hasCorrection ||
        (!dualCameraMode && !config?.installationTaught) ||
        outlineBlocked ||
        controller.busy ||
        singleBusy ||
        logoDrawingBusy
      }
      onClick={() => batchPanel.current?.open()}
    >
      {t('Calibrate multiple screens')}
    </Button>
  );
  const singleActionDisabled =
    logoDrawingBusy ||
    !config?.ready ||
    !hasCorrection ||
    (!dualCameraMode && !config?.installationTaught) ||
    singleQueued;
  const singleActionLabel = t('Calibrate {0}', [selected?.name ?? selectedId]);
  const openSingleCalibration = () => {
    const start = () => {
      if (outlineBlocked || !controller.setup.mapping)
        void checkCameraBeforeCalibration();
      else void startSingle().catch((cause) => setError(String(cause)));
    };
    if (!dualCameraMode && multipleScreens) {
      modal.confirm({
        title: t('Single-screen calibration'),
        content: t(
          'Calibrating screens one by one does not create a shared safe position. Cross-screen actions need a confirmed transfer route; use Calibrate multiple screens to share one safe position.',
        ),
        okText: t('Continue Calibration'),
        cancelText: t('Cancel'),
        onOk: start,
      });
      return;
    }
    start();
  };
  const overheadPreviewSrc = rawCameraPreviewUrl(cameraId, 'guided-preview');
  const eyeLevelPreviewSrc =
    sideCamera && sideScreenPreviewUrl(cameraId, sideCamera.id);
  const liveOverhead = workspaceCameras.find((entry) => entry.id === cameraId);
  const overheadPreviewKey = [
    overheadPreviewSrc,
    previewNonce,
    step,
    liveOverhead?.stream?.state ?? '',
    liveOverhead?.stream?.hasFrame ? 'frame' : 'no-frame',
    liveOverhead?.imaging?.state ?? '',
    batch?.status ?? '',
  ].join('|');
  const overheadPreview = camera && (
    <CalibrationPreviewFrame
      key={overheadPreviewKey}
      src={overheadPreviewSrc}
      name={camera.name}
      testId="calibration-live-camera"
    >
      <ScreenOutlines
        labelMode={step === 3 ? 'horizontal' : 'edge'}
        outlines={
          hideReferenceMarker
            ? asideOutlines.map((outline) => ({
                ...outline,
                previewPositions: outline.previewPositions && {
                  ...outline.previewPositions,
                  reference: undefined,
                  safe: undefined,
                },
              }))
            : asideOutlines
        }
      />
      {showReferenceTargets && overheadCorrection && (
        <ReferencePreviewMarkers
          correction={overheadCorrection}
          view={overheadReference}
          limitedPrecision={landing?.degraded}
          showCenter={!entryPreview && !motionPreview?.overhead}
        />
      )}
      <CalibrationMotionOverlay
        frame={overheadCorrection}
        motion={motionPreview?.overhead}
        status={motionPreview?.status}
        entry={entryPreview}
        samplingTarget={samplingTarget}
      />
      {!motionPreview && motionPhase === 'moving' && (
        <ReferenceMotionReading phase={motionPhase} />
      )}
    </CalibrationPreviewFrame>
  );
  const eyeLevelPreview = sideCamera && eyeLevelPreviewSrc && (
    <CalibrationPreviewFrame
      key={eyeLevelPreviewSrc}
      src={eyeLevelPreviewSrc}
      name={sideCamera.name}
    >
      <ScreenOutlines
        outlines={sideOutlines}
        labelMode="center"
        view="eye-level"
      />
      {showReferenceTargets && sideCorrection && (
        <ReferencePreviewMarkers
          correction={sideCorrection}
          view={sideReference}
          limitedPrecision={landing?.degraded}
          showCenter={Boolean(sideReference.center)}
        />
      )}
      {motionPreview?.kind === 'lift' || motionPreview?.kind === 'lower' ? (
        <span className="guided-reference-motion">
          {calibrationMotionText(motionPreview)}
        </span>
      ) : (
        !motionPreview &&
        motionPhase === 'lifting' && (
          <ReferenceMotionReading phase={motionPhase} />
        )
      )}
    </CalibrationPreviewFrame>
  );
  const runningLayout =
    step === 3 && Boolean(camera) && (batchRunning || singleBusy);
  const canCheckProbeStart =
    !batchActive && !singleBusy && !logoDrawingBusy && !switching;
  const cancelSingleButton = step === 3 && !batchActive && singleBusy && (
    <Button
      type={runningLayout ? 'default' : 'primary'}
      danger
      className="robot-cancel-calibration"
      loading={lease?.phase === 'cancelling'}
      onClick={() =>
        void cancelSingle().catch((cause) => setError(String(cause)))
      }
    >
      {t('Cancel Calibration')}
    </Button>
  );

  return (
    <main className="calibration-page is-embedded guided-calibration">
      <header className="calibration-shell-header">
        <div className="guided-toolbar">
          <nav
            aria-label={t('Calibration')}
            {...(switching ? { inert: '' } : {})}
          >
            <ol className="guided-steps">
              {navigationSteps.map(({ title, step: target }, position) => (
                <li key={title}>
                  <button
                    type="button"
                    aria-current={target === step ? 'step' : undefined}
                    disabled={!canVisit(target)}
                    onClick={() => {
                      resumeCalibration.current = undefined;
                      setStep(target);
                      if (target === 1) setMarkerOpen(false);
                    }}
                  >
                    <span aria-hidden="true">{position + 1}</span>
                    {t(title)}
                  </button>
                </li>
              ))}
            </ol>
          </nav>
          <Space className="guided-toolbar-actions">
            {step > 1 && (
              <Button disabled={switching} onClick={() => setPhonesOpen(true)}>
                {t('View Phone Page')}
              </Button>
            )}
            <Button loading={closing} onClick={() => void close()}>
              {t('Close')}
            </Button>
          </Space>
        </div>
      </header>
      <div
        className={`calibration-shell-body${step === 3 ? ' guided-screen-body' : ''}${runningLayout ? ' is-calibration-running' : ''}`}
      >
        <div
          className={`guided-calibration-layout${step === 3 ? ' is-screen-calibration' : ''}${runningLayout ? (batchRunning ? ' is-running-batch' : ' is-running-single') : ''}`}
        >
          {runningLayout && (
            <section
              className="guided-running-task"
              aria-label={t('Screen Calibration')}
            >
              <div className="guided-running-main">
                <div className="guided-running-identity" aria-live="polite">
                  <strong>
                    {(batchRunning ? current?.name : selected?.name) ??
                      t('Screen Calibration')}
                  </strong>
                  {batchRunning && batch && current && (
                    <span>
                      {t('Screen {0} of {1}', [
                        batch.currentIndex + 1,
                        batch.items.length,
                      ])}
                    </span>
                  )}
                </div>
                <CalibrationRunningStatus
                  batch={batchRunning ? (batch ?? undefined) : undefined}
                  session={previewSession}
                  guidance={guidance}
                  motion={motionPreview}
                  connectionError={
                    batchRunning
                      ? (batchPollError ?? progress.connectionError)
                      : controller.connectionError
                  }
                  statusStale={batchRunning && Boolean(batchPollError)}
                  stopping={lease?.phase === 'cancelling'}
                />
              </div>
              <div className="guided-running-controls">
                {batchRunning ? (
                  <div ref={setBatchStopTarget} />
                ) : (
                  cancelSingleButton
                )}
              </div>
            </section>
          )}
          <div
            className="guided-calibration-flow"
            ref={flow}
            style={
              !runningLayout && !config && camera
                ? { minHeight: previousHeight.current.flow }
                : undefined
            }
          >
            {step === 3 && !runningLayout && (
              <header className="guided-flow-head">
                <h2>{t('Screen Calibration')}</h2>
              </header>
            )}
            <div className="guided-flow-scroll">
              <PerspectiveObservationCard
                observation={perspective}
                screenName={activeScreen?.name}
                onRecalibrate={
                  batchActive || singleBusy || switching
                    ? undefined
                    : () => {
                        setStep(1);
                        setFirstScreenCalibrationForConnection(false);
                        setMarkerAdd(false);
                        setMarkerOpen(true);
                      }
                }
              />
              {step === 3 &&
                singleTerminal?.screenId === selectedId &&
                (singleTerminal.error || singleTerminal.technicalSummary) && (
                  <Alert
                    type={singleTerminal.phase === 'error' ? 'error' : 'info'}
                    showIcon
                    message={
                      singleTerminal.error
                        ? calibrationErrorText(singleTerminal.error)
                        : t(
                            singleTerminal.phase === 'error'
                              ? 'Calibration failed'
                              : 'Calibration stopped',
                          )
                    }
                    action={
                      singleTerminal.technicalSummary && (
                        <CalibrationTechnicalDetails
                          key={singleTerminal.attemptId}
                          status={
                            singleTerminal.phase === 'error'
                              ? 'failed'
                              : 'stopped'
                          }
                          summary={singleTerminal.technicalSummary}
                        />
                      )
                    }
                    closable
                    onClose={() => {
                      dismissedSingleResult.current = singleTerminal.attemptId;
                      setSingleTerminal(undefined);
                    }}
                  />
                )}
              {error && (
                <Alert
                  type="error"
                  showIcon
                  message={error}
                  closable
                  onClose={() => setError(undefined)}
                />
              )}
              {loadError && <Alert type="error" showIcon message={loadError} />}
              {imagingSwitchError && (
                <Alert
                  type="warning"
                  showIcon
                  message={
                    language === 'zh'
                      ? '相机参数未能切换到当前屏幕'
                      : 'Camera parameters did not switch to this screen'
                  }
                  description={imagingSwitchError}
                />
              )}
              {screenListError && (
                <Alert type="warning" showIcon message={t(screenListError)} />
              )}
              {canChooseScreen && !selectFromScreenList && !batchRunning && (
                <Select
                  aria-label={t('Calibration Screen')}
                  value={
                    screenOptions.some((screen) => screen.id === requestedId)
                      ? requestedId
                      : undefined
                  }
                  options={screenOptions.map(({ id, name }) => ({
                    value: id,
                    label: name,
                  }))}
                  placeholder={t('Select a screen for calibration')}
                  loading={switching || (!config && !loadError)}
                  disabled={screenSelectionDisabled}
                  style={{ minWidth: 180 }}
                  onChange={chooseScreen}
                />
              )}
              {step === 3 &&
                !batchActive &&
                !runningLayout &&
                (!dualCameraMode || soleScreen) &&
                logoOption}
              {showBatchPanel && (
                <div
                  className="guided-batch-panel-slot"
                  {...(switching ? { inert: '' } : {})}
                >
                  <CalibrationBatchPanel
                    ref={batchPanel}
                    api={batchClient}
                    cameraId={cameraId}
                    dualCameraMode={dualCameraMode}
                    firstScreenId={selectedId}
                    screens={states}
                    screenStatesBatchId={screenStatesBatchId}
                    selectableScreenIds={
                      selectFromScreenList
                        ? screenOptions.map(({ id }) => id)
                        : undefined
                    }
                    pendingScreenId={switching ? requestedId : undefined}
                    screenSelectionDisabled={screenSelectionDisabled}
                    onSelectScreen={chooseScreen}
                    showBatchResults={!singleActive && !singleQueued}
                    stopTarget={
                      runningLayout && batchRunning ? batchStopTarget : null
                    }
                    actionTarget={
                      runningLayout && batchRunning ? batchActionTarget : null
                    }
                    drawLogo={drawLogo}
                    calibrationOptions={dualCameraMode ? logoOption : undefined}
                    debugDrawing={debugDrawing}
                    dragMode={Boolean(config?.armState?.state.dragMode)}
                    disabled={
                      closing ||
                      !config?.ready ||
                      !hasCorrection ||
                      outlineBlocked ||
                      controller.busy ||
                      singleBusy ||
                      logoDrawingBusy
                    }
                    onChanged={refresh}
                    onBoundaryPreviewChanged={refreshBoundaryPreviews}
                    onBatchSnapshot={acceptBatchSnapshot}
                  />
                </div>
              )}
              {step === 3 && batchRunning && (
                <>
                  {runningLayout && (
                    <div
                      className="guided-running-actions"
                      ref={setBatchActionTarget}
                      {...(switching ? { inert: '' } : {})}
                    />
                  )}
                  <BatchCalibrationDetails
                    session={progress.session}
                    guidance={referenceProgress}
                    screens={screens}
                    advisory={batch?.acceptance === 'automatic'}
                    awaitingReview={
                      current?.status === 'awaiting-acceptance' ||
                      current?.status === 'awaiting-boundary-review'
                    }
                    postponedRetry={
                      batch?.postponeBoundary &&
                      current?.status === 'awaiting-placement'
                        ? (current.placementFallback ?? 'clearance')
                        : undefined
                    }
                    connectionError={batchPollError ?? progress.connectionError}
                  />
                </>
              )}
              {step === 3 &&
                camera &&
                soleScreen &&
                !batchActive &&
                !runningLayout && (
                  <details>
                    <summary>{t('More options')}</summary>
                    {debugDrawing}
                  </details>
                )}
              {batchRunning ? null : !config ? (
                !loadError && <Spin />
              ) : (
                <div
                  className="guided-screen-controls"
                  aria-busy={switching}
                  {...(switching ? { inert: '' } : {})}
                >
                  {step === 0 && (
                    <CalibrationSetup
                      showIllustration={false}
                      key={`${config.deviceId}:${config.input?.toolProfileId ?? ''}`}
                      capabilities={config.capabilities}
                      initial={config.measuredSetup}
                      footer={footer}
                      onSave={async (value) => {
                        await markerRequest(`${base}/configuration`, value);
                        await refresh();
                        setStep(1);
                        setMarkerOpen(false);
                      }}
                    />
                  )}
                  {step === 1 &&
                    (markerOpen ? (
                      // First pass: wait for every scanned page, allocate one
                      // target per page, then detect all targets in one pass.
                      <GuidedMarkerCalibration
                        variant="inline"
                        footerContainer={footer}
                        api={markerClient}
                        screenCalib={pageClient}
                        stream={markerKey}
                        displayName={config.camera.name}
                        autoCreateScreen
                        autoAddTarget={false}
                        firstScreenCalibration={
                          firstScreenCalibrationForConnection
                        }
                        pairWaitingPages={markerAdd}
                        key={selectedId}
                        existingScreens={
                          markerOpen === selectedId
                            ? existing.filter(
                                (screen) => screen.id === selectedId,
                              )
                            : markerAdd
                              ? []
                              : retryId
                                ? undefined
                                : existing
                        }
                        focusTargetId={markerAdd ? undefined : retryId}
                        resumeSession={
                          markerAdd || retryId ? markerSession : undefined
                        }
                        includeSucceededTargets={Boolean(retryId)}
                        keepSessionOnClose
                        onAdjustManually={(targetId) => {
                          // The operator chose the manual path, so the automatic
                          // pass must not reopen over the editor. The manual
                          // editor owns a just-created target; do not roll it back.
                          if (pendingAddedScreen.current === targetId)
                            pendingAddedScreen.current = undefined;
                          if (targetId !== selectedId) {
                            selectScreen(targetId);
                          }
                          autoDetectStarted.current = targetId;
                          setPerspectiveEditor(true);
                        }}
                        onClose={markerClosed}
                        onDetected={detected}
                        onSessionCreated={setMarkerSession}
                        onTargetRenamed={() => refresh()}
                        existingScreenNames={screens
                          .filter((s) => s.cameraId === cameraId)
                          .map((s) => s.name)}
                      />
                    ) : (
                      <CameraMappingStep
                        camera={{
                          name: config.camera.name,
                          online: Boolean(config.camera.online),
                        }}
                        screens={knownScreens}
                        screenId={selectedId}
                        base={base}
                        correction={config.correction}
                        perspectiveOpen={perspectiveEditor}
                        onPerspectiveOpenChange={(open) => {
                          // Placing the corners by hand is a deliberate choice:
                          // keep the automatic pass from opening over the editor
                          // while retaining the existing camera imaging profile.
                          if (open) autoDetectStarted.current = selectedId;
                          setPerspectiveEditor(open);
                        }}
                        output={
                          config.perspectiveTarget ??
                          config.correctionOutput ??
                          config.output
                        }
                        validity={perspective.summary?.state}
                        phoneConnected={phoneConnected}
                        phoneFullscreen={phoneFullscreen}
                        mappingReady={Boolean(controller.setup.mapping)}
                        cameraMode={cameraMode}
                        mapping={controller.setup.mapping}
                        mappingError={mappingError}
                        footer={footer}
                        busy={controller.busy || associatingScreens}
                        screenAssociation={
                          dualCameraMode ? dualCameraScreens : undefined
                        }
                        key={selectedId}
                        onAddScreen={async () => {
                          if (
                            needsPhoneConnectionBeforeAddScreen(
                              screens,
                              cameraId,
                              phoneReadiness.connection?.devices,
                            )
                          ) {
                            openScreenPairing();
                            return;
                          }
                          await startAddedScreenCalibration();
                        }}
                        onPair={() => setPhonesOpen(true)}
                        onDetect={() => {
                          void (async () => {
                            try {
                              const listed =
                                await pageClient.listScreenDevices();
                              const onlineScreens =
                                selectOnlineCalibrationScreens(
                                  allMarkerScreens,
                                  cameraId,
                                  listed.devices,
                                );
                              if (!onlineScreens.length) {
                                openScreenPairing();
                                return;
                              }
                              setDetectionScreensOverride(onlineScreens);
                              await pageClient.clearCameraPerspectives(
                                cameraId,
                                onlineScreens.map((screen) => screen.id),
                              );
                              await refresh();
                              setError(undefined);
                              setMappingError(undefined);
                              setRetryId(undefined);
                              setFirstScreenCalibrationForConnection(false);
                              setMarkerAdd(false);
                              setMarkerOpen(true);
                            } catch (cause) {
                              setDetectionScreensOverride(undefined);
                              setError(
                                cause instanceof Error
                                  ? cause.message
                                  : String(cause),
                              );
                            }
                          })();
                        }}
                        onApply={applyCorrection}
                        onConfirm={async () => {
                          try {
                            await controller.map(config.output);
                          } catch (cause) {
                            if (currentBase.current === base)
                              setMappingError(
                                cause instanceof Error
                                  ? cause.message
                                  : String(cause),
                              );
                            return;
                          }
                          if (currentBase.current !== base) return;
                          await waitForImagingCalibration();
                          if (currentBase.current !== base) return;
                          setMappingError(undefined);
                          await refresh();
                        }}
                        onClear={clearCorrection}
                        onContinue={() =>
                          setStep(
                            !config.input
                              ? 0
                              : stepAfterCameraMapping(
                                  cameraMode,
                                  dualCameraMode ||
                                    Boolean(config.installationTaught),
                                ),
                          )
                        }
                        refresh={refresh}
                      />
                    ))}
                  {step === 2 && teaching && (
                    <>
                      <Space wrap>
                        {singleCameraTeachingReady && (
                          <Button onClick={() => setStep(3)}>
                            {t('Next Step')}
                          </Button>
                        )}
                        {powerControl}
                      </Space>
                      <InstallationTeaching
                        key={`installation-${selectedId}-${teachingRevision}`}
                        illustrationContainer={illustrationContainer}
                        api={teaching}
                        binding={teaching.binding}
                        screenName={selected?.name}
                        disabled={
                          switching ||
                          Boolean(config.armState?.state.moving) ||
                          outlineBlocked
                        }
                        footer={footer}
                        externalPreview
                        boundaryPreviewAvailable={Boolean(
                          config.previewPositions?.cameraBoundaryLine,
                        )}
                        onPointRecorded={() => {
                          void refresh().catch((cause) => {
                            if (requestedScreen.current === selectedId)
                              setLoadError(
                                cause instanceof Error
                                  ? cause.message
                                  : String(cause),
                              );
                          });
                        }}
                        onSaved={() => {
                          setStep(3);
                          void refresh().catch((cause) => {
                            if (requestedScreen.current === selectedId)
                              setLoadError(
                                cause instanceof Error
                                  ? cause.message
                                  : String(cause),
                              );
                          });
                        }}
                      />
                    </>
                  )}
                  {step === 3 && (
                    <>
                      {!batchActive && !config.ready && (
                        <Alert
                          type="warning"
                          showIcon
                          message={t(
                            config.armState?.softwarePaused ||
                              config.armState?.state.paused
                              ? 'Resume the robot to continue calibration.'
                              : config.armState?.recoveryRequired
                                ? recoveryMessages[
                                    config.armState.recoveryReason ??
                                      'interruption'
                                  ]
                                : payloadReadbackPending
                                  ? 'Reconfirming the tool payload…'
                                  : 'Prepare the robot and tool payload before collecting points.',
                          )}
                          action={
                            !(
                              config.armState?.softwarePaused ||
                              config.armState?.state.paused
                            ) && powerControl
                          }
                        />
                      )}
                      {lease?.phase === 'queued' && (
                        <Alert
                          type="info"
                          showIcon
                          message={t('Waiting for the Controller queue')}
                        />
                      )}
                      {!batchActive &&
                        lease?.phase === 'completed' &&
                        batchAction}
                      {!batchActive && singleActive && (
                        <WebCalibrationWorkspace
                          key={JSON.stringify([selectedId, lease?.attemptId])}
                          controller={controller}
                          drawLogo={drawLogo}
                          footer={footer}
                          result={config.result}
                          completedAttempt={lease?.phase === 'completed'}
                          technicalSummary={lease?.technicalSummary}
                          onConnectPhone={() => setPhonesOpen(true)}
                          onCheckCamera={checkCameraBeforeCalibration}
                          cameraCheckRequired={outlineBlocked}
                          prepareFromTeaching={dualCameraMode}
                          calibrationMode={cameraMode}
                          autoReferenceAvailable={
                            dualCameraMode &&
                            Boolean(
                              config.result &&
                                calibrationAccepted(config.result),
                            ) &&
                            Boolean(config.installationTaught)
                          }
                          screenName={selected?.name}
                          readyToCapture={config.ready && !outlineBlocked}
                          readyToStart={config.ready && !outlineBlocked}
                          onActivated={refresh}
                          externalPreview
                          showSessionCancel={false}
                          onRestart={() =>
                            void startSingle().catch((cause) =>
                              setError(String(cause)),
                            )
                          }
                          onReturn={() => onClose(selectedId)}
                        />
                      )}
                      {!batchActive && !singleActive && footer && (
                        <WizardFooter container={footer}>
                          <Button
                            disabled={singleQueued || logoDrawingBusy}
                            onClick={() => setStep(1)}
                          >
                            {t('Previous Step')}
                          </Button>
                          {!dualCameraMode && multipleScreens ? (
                            <>
                              {batchAction}
                              <Dropdown
                                trigger={['click']}
                                disabled={singleQueued}
                                menu={{
                                  items: [
                                    {
                                      key: 'single',
                                      label: singleActionLabel,
                                      disabled: singleActionDisabled,
                                      onClick: openSingleCalibration,
                                    },
                                  ],
                                }}
                              >
                                <Button loading={singleQueued}>
                                  {t('More options')}
                                </Button>
                              </Dropdown>
                            </>
                          ) : dualCameraMode && multipleScreens ? (
                            <>
                              <Button
                                loading={singleQueued}
                                disabled={singleActionDisabled}
                                onClick={openSingleCalibration}
                              >
                                {t('Calibrate selected screen')}
                              </Button>
                              {batchAction}
                            </>
                          ) : (
                            <Button
                              type="primary"
                              loading={singleQueued}
                              disabled={singleActionDisabled}
                              onClick={openSingleCalibration}
                            >
                              {singleActionLabel}
                            </Button>
                          )}
                          {canFinish && (
                            <Button
                              type={finishIsPrimary ? 'primary' : 'default'}
                              loading={closing}
                              disabled={logoDrawingBusy}
                              onClick={() => void close()}
                            >
                              {t('Finish calibration and return')}
                            </Button>
                          )}
                        </WizardFooter>
                      )}
                    </>
                  )}
                </div>
              )}
              {step === 3 && !batchActive && !singleBusy && !batchCompleted && (
                <section
                  className="guided-preflight"
                  aria-label={t('Before you start')}
                >
                  <div className="guided-preflight-head">
                    <strong>{t('Before you start')}</strong>
                  </div>
                  <ul>
                    <li>{t('Screens are level and fixed.')}</li>
                    <li>{t('The phone page is full screen and connected.')}</li>
                    <li>
                      {t(
                        dualCameraMode
                          ? 'All target screens and the stylus tip are clearly visible in both previews.'
                          : 'The target screen and stylus tip are clearly visible in the camera preview.',
                      )}
                    </li>
                    <li>
                      {t(
                        'If the tip starts outside the screens, the entire arm has a clear approach to the nearest edge of each target screen.',
                      )}
                    </li>
                    <li>
                      {t(
                        'The entire arm has a clear path between screens and back to the safe position.',
                      )}
                    </li>
                  </ul>
                </section>
              )}
            </div>
          </div>
          {camera && (
            <aside className="guided-camera" aria-label={camera.name}>
              {step === 3 && dualCameraMode ? (
                <>
                  <header className="guided-camera-head">
                    <div className="guided-camera-head-main">
                      <h2>{t('Dual-camera preview')}</h2>
                      <span className="guided-camera-model" title={camera.name}>
                        {camera.name}
                      </span>
                    </div>
                    {!runningLayout && (
                      <Space size={4}>
                        <Button
                          type="link"
                          size="small"
                          onClick={() => setPreviewNonce((nonce) => nonce + 1)}
                        >
                          {t('Reconnect preview')}
                        </Button>
                        <Button
                          type="link"
                          size="small"
                          onClick={() =>
                            modal.info({
                              title: t('Reference position illustration'),
                              content: <TeachingDiagram />,
                              width: 640,
                              icon: null,
                              okText: t('Close'),
                              maskClosable: true,
                            })
                          }
                        >
                          {t('Reference position illustration')}
                        </Button>
                      </Space>
                    )}
                  </header>
                  <div className="guided-camera-body">
                    <ProbeStartPreview
                      screenId={selectedId}
                      api={batchClient}
                      enabled={canCheckProbeStart}
                      pose={config?.armState?.state.pose}
                      moving={config?.armState?.state.moving}
                      mappingKey={JSON.stringify(
                        knownScreens.map(({ id, correction }) => [
                          id,
                          correction,
                        ]),
                      )}
                      sideCameraId={sideCamera?.id}
                      overhead={overheadPreview}
                      side={
                        eyeLevelPreview ?? (
                          <div className="guided-camera-unavailable">
                            {t(
                              dualCameraScreens.data || dualCameraScreens.error
                                ? 'Eye-level camera unavailable'
                                : 'Loading the eye-level camera',
                            )}
                          </div>
                        )
                      }
                    />
                    {showReferenceLegend && (
                      <div className="guided-reference-legend">
                        {hasReferenceCenter && (
                          <span>{t('Target screen center')}</span>
                        )}
                        {hasReferenceTip && (
                          <span data-marker="tip">
                            {t(
                              hasReferenceAxis
                                ? 'Stylus tip and axis'
                                : 'Stylus tip',
                            )}
                          </span>
                        )}
                        {hasReferenceLanding && (
                          <span data-marker="landing">
                            {t(
                              landing?.degraded
                                ? 'Landing point estimated with limited precision'
                                : 'Estimated landing point',
                            )}
                          </span>
                        )}
                      </div>
                    )}
                    {(boundaryIssue || boundaryVerified || boundaryReview) && (
                      <output>
                        <Typography.Text
                          type={boundaryVerified ? 'success' : 'secondary'}
                        >
                          {t(boundaryMessage)}
                        </Typography.Text>
                      </output>
                    )}
                    {!runningLayout && guidance?.phase === 'failed' && (
                      <ReferenceGuidanceProgress
                        guidance={guidance}
                        screens={screens}
                      />
                    )}
                  </div>
                </>
              ) : (
                <Tabs
                  size="small"
                  activeKey={activePreviewTab}
                  onChange={setPreviewTab}
                  tabBarExtraContent={
                    <Typography.Text
                      type="secondary"
                      className="guided-camera-name"
                      title={
                        activePreviewTab === 'side'
                          ? sideCamera?.name
                          : camera.name
                      }
                    >
                      {activePreviewTab === 'side'
                        ? sideCamera?.name
                        : camera.name}
                    </Typography.Text>
                  }
                  items={[
                    {
                      key: 'camera',
                      label: t(
                        !dualCameraMode && step === 3
                          ? 'Camera Preview'
                          : sideCamera || step === 3
                            ? 'Overhead Preview'
                            : 'Live Preview',
                      ),
                      forceRender: true,
                      children: (
                        <div className="guided-preview-content">
                          {overheadPreview}
                          {step === 1 && (
                            <Typography.Text type="secondary">
                              {t(
                                awaitingOriginTap
                                  ? 'Tap the iPhone page once so the camera can locate the screen boundary.'
                                  : 'Keep the entire phone visible in the camera preview.',
                              )}
                            </Typography.Text>
                          )}
                        </div>
                      ),
                    },
                    ...(sideCamera
                      ? [
                          {
                            key: 'side',
                            label: t('Eye-level Preview'),
                            children:
                              activePreviewTab === 'side'
                                ? eyeLevelPreview
                                : null,
                          },
                        ]
                      : []),
                    {
                      key: 'illustration',
                      label: t('Setup illustration'),
                      forceRender: true,
                      children:
                        step === 2 ? (
                          <div ref={setIllustrationContainer} />
                        ) : step >= 2 ? (
                          <TeachingDiagram />
                        ) : (
                          <SetupIllustration
                            step={step === 0 ? 'tool' : 'camera'}
                            showCoaxialMount={supportsFlangeContact(
                              config?.capabilities,
                            )}
                          />
                        ),
                    },
                  ]}
                />
              )}
            </aside>
          )}
        </div>
      </div>
      <footer
        className="calibration-shell-footer"
        ref={footerShell}
        {...(switching ? { inert: '' } : {})}
        style={
          !config && camera && previousHeight.current.footer
            ? { display: 'block', minHeight: previousHeight.current.footer }
            : undefined
        }
      >
        <div className="arm-calibration-footer" ref={setFooter}>
          {!runningLayout && cancelSingleButton}
        </div>
      </footer>
      <PhoneConnectDialog
        open={phonesOpen}
        onClose={() => {
          setPhonesOpen(false);
          setClaimedBeforePairing(undefined);
        }}
        onContinue={
          claimedBeforePairing
            ? async () => {
                setPhonesOpen(false);
                setClaimedBeforePairing(undefined);
                await startAddedScreenCalibration(claimedBeforePairing);
              }
            : undefined
        }
        readiness={phoneReadiness}
        cameras={phoneCameras}
        connectingDeviceId={connectingPage}
        onConnect={(id, camera) => void connectPage(id, camera)}
        onAssignCamera={(id, camera) => void connectPage(id, camera, true)}
        onRestoreHome={(id) => pageClient.restoreScreenDeviceHome(id)}
        onWake={async (id) => {
          await pageClient.wakeScreenDevice(id);
          await refresh();
        }}
        onForget={async (id) => {
          await pageClient.forgetScreenDevice(id);
          // Forget also removes the bound screen. Refresh the list before
          // asking a calibration host for the selected screen's configuration.
          const { screens: remaining } = await markerRequest<{
            screens: BoundScreen[];
          }>('/api/screens');
          if (requestedScreen.current !== selectedId) return;
          setScreens(remaining);
          const available = remaining.filter(
            (screen) => screen.cameraId === cameraId,
          );
          if (available.some((screen) => screen.id === selectedId))
            await refresh();
          else requestScreen(available[0]?.id ?? cameraId);
        }}
        onDeletePage={async (pageId, screenId) => {
          const deletesCurrent =
            screenId === selectedId || screenId === requestedId;
          const fallback = knownScreens.find(
            (screen) => screen.id !== screenId,
          );
          setScreens((current) =>
            current.filter((screen) => screen.id !== screenId),
          );
          if (deletesCurrent) requestScreen(fallback?.id ?? cameraId);
          await pageClient.deleteScreenPage(cameraId, pageId);
          setReview(undefined);
          setMarkerSession(undefined);
          setRetryId(undefined);
          if (!deletesCurrent) await refresh();
        }}
        onRenamePage={async (id, name) => {
          await pageClient.renameScreenDevice(id, name);
          await refresh();
        }}
        onRenameScreens={async (camera, names) => {
          for (const [id, name] of Object.entries(names))
            await pageClient.renameScreen(camera, id, name);
          await refresh();
        }}
      />
      <MultiScreenCalibrationReviewDialog
        session={review?.session}
        frames={review?.frames ?? {}}
        open={reviewOpen && hasMultipleCalibrationTargets(review?.session)}
        applying={applying}
        error={error}
        mappingErrors={review?.mappingErrors}
        retryingTargetId={retryId}
        onClose={() => setReviewOpen(false)}
        onReview={(target, frame) => setReviewing({ target, frame })}
        onRetry={(target) => {
          setReviewOpen(false);
          setRetryId(target.id);
          setFirstScreenCalibrationForConnection(false);
          setMarkerAdd(false);
          setMarkerOpen(true);
        }}
        onApply={() => {
          if (!review) return;
          setError(undefined);
          setApplying(true);
          void markerClient
            .applyMarkerCalibration(review.session.id, review.token)
            .catch((cause) => {
              if (
                currentBase.current === base &&
                cause instanceof RobotVisionApiError &&
                cause.code === 'CALIBRATION_MISMATCH' &&
                window.confirm(
                  t(
                    'The outline does not match the phone screen. Apply it anyway?',
                  ),
                )
              )
                return markerClient.applyMarkerCalibration(
                  review.session.id,
                  review.token,
                  true,
                );
              throw cause;
            })
            .then(async (result) => {
              if (currentBase.current !== base) return;
              const failures = Object.values(result.mappingErrors);
              setMappingError(
                failures.map(calibrationErrorText).join('\n') || undefined,
              );
              if (failures.length) {
                setReview({ ...review, mappingErrors: result.mappingErrors });
                return;
              }
              await waitForImagingCalibration();
              if (currentBase.current !== base) return;
              pendingAddedScreen.current = undefined;
              await refresh();
              if (currentBase.current !== base) return;
              setReview(undefined);
              setReviewOpen(false);
              setMarkerOpen(false);
            })
            .catch((cause) => {
              if (currentBase.current === base)
                setError(
                  cause instanceof Error ? cause.message : String(cause),
                );
            })
            .finally(() => {
              if (currentBase.current === base) setApplying(false);
            });
        }}
      />
      <Modal
        open={Boolean(reviewing)}
        width="min(960px, 94vw)"
        footer={null}
        title={reviewing?.target.name}
        onCancel={() => setReviewing(undefined)}
      >
        {reviewing?.target.result &&
          reviewing.frame?.jpegBase64 &&
          (() => {
            const result = reviewing.target.result!;
            const correction: CameraCorrection = {
              points: result.points,
              sourceWidth: result.imageWidth,
              sourceHeight: result.imageHeight,
              rotation: result.rotation,
            };
            const src = `data:image/jpeg;base64,${reviewing.frame!.jpegBase64}`;
            return (
              <div className="robot-setup-task-layout">
                <CameraCornerEditor disabled value={correction} src={src} />
                <CorrectedPreview
                  correction={correction}
                  size={{
                    width: result.screenWidthPx,
                    height: result.screenHeightPx,
                  }}
                  src={src}
                />
              </div>
            );
          })()}
      </Modal>
    </main>
  );
}
import { createPortal } from 'react-dom';
function GuidedMarkerCalibration(
  props: ComponentProps<typeof MarkerCalibrationDialog>,
) {
  const [initial] = useState({
    existing: props.existingScreens,
    first: props.firstScreenCalibration,
  });
  return (
    <MarkerCalibrationDialog
      {...props}
      existingScreens={initial.existing}
      firstScreenCalibration={initial.first}
    />
  );
}
function WizardFooter({
  container,
  children,
}: {
  container: HTMLElement;
  children: ReactNode;
}) {
  return createPortal(
    <div className="robot-web-actions">{children}</div>,
    container,
  );
}
const boundaryIssueText: Record<
  NonNullable<CalibrationBatchState['postCalibrationBoundaryIssue']>,
  string
> = {
  'insufficient-evidence': 'Camera boundaries need more calibration evidence.',
  'context-changed': 'Camera boundaries are pending because the setup changed.',
  'camera-unavailable':
    'Camera boundaries are pending because a camera was unavailable.',
};
const boundaryCameraReviewText = {
  overhead: 'Screens saved. Overhead camera boundary needs review.',
  side: 'Screens saved. Eye-level camera boundary needs review.',
};

function CalibrationPreviewFrame({
  src,
  name,
  testId,
  children,
}: {
  src: string;
  name: string;
  testId?: string;
  children: ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  return (
    <div className="guided-preview-frame">
      <img
        key={attempt}
        className="calibration-preview"
        src={attempt ? `${src}&retry=${attempt}` : src}
        data-testid={testId}
        alt={name}
        onError={() => setFailed(true)}
      />
      {failed ? (
        <div className="guided-preview-disconnected">
          <output>{t('Camera preview unavailable')}</output>
          <Button
            type="default"
            size="small"
            onClick={() => {
              setFailed(false);
              setAttempt((previous) => previous + 1);
            }}
          >
            {t('Reconnect preview')}
          </Button>
        </div>
      ) : (
        children
      )}
    </div>
  );
}

function calibrationSamplingTarget(
  session: AssistedCalibrationState | undefined,
  frame: CameraCorrection | undefined,
  cameraId: string,
): WebPoint | undefined {
  const mapping = session?.mapping;
  const capture = session?.capture;
  if (
    session?.stage !== 'collecting' ||
    !session.phoneConnected ||
    !capture ||
    capture.phase === 'captured' ||
    !frame ||
    !mapping ||
    mapping.vision.cameraId !== cameraId
  )
    return;
  const { sourceWidth, sourceHeight } = frame;
  try {
    const projection = createRawProjection(
      {
        id: cameraId,
        correction: frame,
        pixelWidth: mapping.vision.width,
        pixelHeight: mapping.vision.height,
      },
      sourceWidth,
      sourceHeight,
    );
    const corrected = applyHomography(mapping.webToImage, capture.target.point);
    const raw = projection.toImage(corrected);
    if (projection.contains(raw))
      return {
        x: (raw.x / sourceWidth) * 1000,
        y: (raw.y / sourceHeight) * 1000,
      };
  } catch {
    // An incomplete or stale perspective must not leave a target on the feed.
  }
}

function CalibrationMotionOverlay({
  frame,
  motion,
  status,
  entry,
  samplingTarget,
}: {
  frame?: CameraCorrection;
  motion?: CalibrationMotionPreview['overhead'];
  status?: CalibrationMotionPreview['status'];
  entry?: CalibrationReferenceGuidance['entryPreview'];
  samplingTarget?: WebPoint;
}) {
  const arrow = useId();
  const width = frame?.sourceWidth ?? 0;
  const height = frame?.sourceHeight ?? 0;
  if (width <= 0 || height <= 0) return null;
  const projectPoint = (point?: WebPoint) =>
    point &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.x <= 1000 &&
    point.y >= 0 &&
    point.y <= 1000
      ? { x: (point.x / 1000) * width, y: (point.y / 1000) * height }
      : undefined;
  const from = projectPoint(motion?.from);
  const to = projectPoint(motion?.to);
  const entryTarget = projectPoint(entry?.target);
  const edgeStart = projectPoint(entry?.edge?.[0]);
  const edgeEnd = projectPoint(entry?.edge?.[1]);
  const sample = projectPoint(samplingTarget);
  if (!entryTarget && !to && !sample) return null;
  const radius = Math.max(4, Math.min(width, height) / 80);
  const entryText =
    entry?.status === 'selected'
      ? 'Selected screen entrance'
      : 'Candidate screen entrance';
  const pathText = to
    ? 'Motion projection on the screen plane'
    : 'Current sampling target';
  const showArrow =
    from && to && Math.hypot(from.x - to.x, from.y - to.y) > radius;
  const labels = [
    entryTarget && t(entryText),
    (to || sample) && t(pathText),
  ].filter(Boolean);

  return (
    <>
      <svg
        className="guided-motion-overlay"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMidYMid meet"
        aria-hidden="true"
        data-motion={status}
      >
        {showArrow && (
          <>
            <defs>
              <marker
                id={arrow}
                orient="auto"
                markerWidth="6"
                markerHeight="6"
                refX="5"
                refY="3"
              >
                <path d="M0 0 L6 3 L0 6 Z" />
              </marker>
            </defs>
            <line
              className="guided-motion-arrow"
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              markerEnd={`url(#${arrow})`}
            />
          </>
        )}
        {entryTarget && (
          <g className="guided-motion-entry" data-entry={entry?.status}>
            {edgeStart && edgeEnd && (
              <line
                x1={edgeStart.x}
                y1={edgeStart.y}
                x2={edgeEnd.x}
                y2={edgeEnd.y}
              />
            )}
            <circle cx={entryTarget.x} cy={entryTarget.y} r={radius} />
          </g>
        )}
        {(to || sample) && (
          <circle
            className="guided-motion-target"
            cx={(to ?? sample)?.x}
            cy={(to ?? sample)?.y}
            r={radius}
          />
        )}
      </svg>
      <span className="guided-motion-legend">{labels.join(' · ')}</span>
    </>
  );
}

function BatchCalibrationDetails({
  session,
  guidance,
  screens,
  advisory,
  awaitingReview,
  postponedRetry,
  connectionError,
}: {
  session?: AssistedCalibrationState;
  guidance?: CalibrationReferenceGuidance;
  screens: readonly BoundScreen[];
  advisory: boolean;
  awaitingReview: boolean;
  postponedRetry?: CalibrationBatchState['items'][number]['placementFallback'];
  connectionError?: string;
}) {
  const reference =
    guidance?.phase === 'checking-transfer' ? undefined : guidance;
  const failed =
    session?.stage === 'capture-failed' ||
    (session?.stage === 'interrupted' && session.collectionFailed);
  const showSampling =
    session &&
    (session.calibration?.auto?.checkingVisibility ||
      ['avoiding-camera', 'returning', 'safety'].includes(session.stage) ||
      (session.stage === 'collecting' &&
        (session.capture ||
          session.referenceTravel ||
          session.recheckingPayload)) ||
      (session.capture && (session.stage === 'reprobing' || failed)));
  return (
    <>
      {connectionError && (
        <Alert type="error" showIcon message={connectionError} />
      )}
      {session &&
        ['return-ready', 'positioning-safe'].includes(session.stage) && (
          <Typography.Paragraph>
            {t(
              'Boundary verification is complete. Record a Safe Position clear of the screen and camera; release the robot before recording.',
            )}
          </Typography.Paragraph>
        )}
      {(reference || showSampling || session?.explorationQuality) && (
        <details
          className="guided-running-details"
          open={awaitingReview || failed || undefined}
        >
          <summary>{t('Calibration details')}</summary>
          <div className="guided-running-detail-content">
            {reference && (
              <ReferenceGuidanceProgress
                guidance={reference}
                screens={screens}
                postponedRetry={postponedRetry}
                showRecoveryCountdown={false}
              />
            )}
            {showSampling && session && (
              <ExplorationProgress session={session} />
            )}
            <ExplorationQualitySummary
              quality={session?.explorationQuality}
              advisory={advisory}
            />
          </div>
        </details>
      )}
    </>
  );
}
