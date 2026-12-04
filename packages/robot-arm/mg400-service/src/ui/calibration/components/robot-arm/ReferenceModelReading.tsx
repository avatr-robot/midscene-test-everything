import type {
  CalibrationBatchState,
  CalibrationProbeProgress,
  CalibrationProbeProjectionDiagnostic,
  CalibrationProbeSupplementProgress,
  CalibrationReferenceGuidance,
  CalibrationReferencePhase,
  ReferenceLandingDebug,
  ReferenceLandingView,
  ReferenceObservationDebug,
  ReferenceTravelClearance,
  WebPoint,
} from '@midscene/robotics-shared/assisted-contracts';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { CircleCheck, ScanLine, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { t } from '../../i18n';

const phaseLabels: Record<CalibrationReferencePhase, string> = {
  preparing: 'Preparing to locate the screen reference',
  'probing-camera-sides': 'Measuring the camera-side envelope',
  'checking-height': 'Checking whether the stylus clears the screens',
  'rechecking-height': 'Rechecking stylus height without moving',
  lifting: 'Raising the stylus, then checking its height again',
  moving: 'Moving the stylus into alignment with the target screen',
  'locating-tip': 'Locating the stylus tip again from overhead',
  'locating-landing': 'Estimating the landing point from both cameras',
  'tracking-landing': 'Tracking the stylus in both camera views',
  'checking-tracking-scene': 'Rechecking the scene with both cameras',
  'rechecking-landing': 'Rechecking the landing point without moving',
  'checking-hover': 'Checking the gap above the target screen',
  'checking-transfer': 'Verifying the transfer to the next screen',
  'verifying-position':
    'Verifying the robot position before recording the reference',
  ready: 'Screen reference position recorded',
  'manual-placement': 'Waiting for manual placement',
  failed: 'Screen reference positioning stopped',
};

function probeProgressTitle(progress: CalibrationProbeProgress) {
  switch (progress.stage) {
    case 'short-probe':
      return t('Short boundary probe · {0} moves', [progress.moves]);
    case 'full-probe':
      return t(
        'Short probe did not meet the criteria. Continuing the full probe · {0} moves',
        [progress.moves],
      );
    case 'verified':
      return t('Camera-side envelope verified');
  }
}

export function referenceGuidanceLabel({
  phase,
  probeProgress,
}: CalibrationReferenceGuidance) {
  return phase === 'probing-camera-sides' && probeProgress
    ? probeProgressTitle(probeProgress)
    : t(phaseLabels[phase]);
}

const clearanceLabels: Record<ReferenceTravelClearance, string> = {
  clear: 'Travel clearance confirmed',
  'too-low': 'Stylus tip is too low to travel',
  unknown: 'Travel clearance unclear',
};

const projectionCorners = [
  'upper left',
  'upper right',
  'lower right',
  'lower left',
];

type ProjectionScreens = readonly { id: string; name: string }[];

function projectionLocation(
  projection: CalibrationProbeProjectionDiagnostic,
  screens: ProjectionScreens,
) {
  return [
    screens.find(({ id }) => id === projection.screenId)?.name ??
      t('Screen {0}', [projection.screenIndex + 1]),
    t(projectionCorners[projection.cornerIndex]),
  ] as const;
}

function describeProjection(
  projection: CalibrationProbeProjectionDiagnostic,
  screens: ProjectionScreens,
) {
  const location = projectionLocation(projection, screens);
  return projection.spreadMm === null
    ? t('{0} · {1} page corner could not be projected reliably.', location)
    : t('{0} · {1} page corner projection differs by {2} mm (limit {3} mm).', [
        ...location,
        projection.spreadMm.toFixed(1),
        projection.limitMm,
      ]);
}

function sameProjectionCorner(
  left: CalibrationProbeProjectionDiagnostic,
  right: CalibrationProbeProjectionDiagnostic,
) {
  return (
    left.screenId === right.screenId &&
    left.screenIndex === right.screenIndex &&
    left.cornerIndex === right.cornerIndex
  );
}

function describeSupplement(
  supplement: CalibrationProbeSupplementProgress,
  screens: ProjectionScreens,
) {
  const { before, after } = supplement;
  if (!before) return [];
  if (
    after &&
    sameProjectionCorner(before, after) &&
    before.limitMm === after.limitMm
  ) {
    const spread = ({ spreadMm }: CalibrationProbeProjectionDiagnostic) =>
      spreadMm === null
        ? t('No reliable projection')
        : `${spreadMm.toFixed(1)} mm`;
    return [
      t('{0} · {1} page corner · Before {2} · After {3} (limit {4} mm)', [
        ...projectionLocation(before, screens),
        spread(before),
        spread(after),
        after.limitMm,
      ]),
    ];
  }
  return [
    t('Before the additional point · {0}', [
      describeProjection(before, screens),
    ]),
    after
      ? t('After the additional point · {0}', [
          describeProjection(after, screens),
        ])
      : t('No projection result after the additional point yet.'),
  ];
}

const landingIssueLabels: Record<
  NonNullable<ReferenceLandingDebug['issue']>,
  string
> = {
  'missing-markers': 'Both views need matching target screen markers',
  'missing-axis': 'Both views need a clear stylus axis',
  'unclear-view': 'The two-camera view is unclear',
  'unstable-intersection': 'The estimated landing point is unstable',
};

function eyeLevelObservationText(reading: ReferenceObservationDebug) {
  if (reading.targetVisible === false)
    return 'Eye-level view could not confirm the target screen';
  if (reading.tipVisible === false)
    return 'Eye-level view could not confirm the stylus tip';
  if (reading.viewClear === false)
    return 'Eye-level view of the target is unclear';
  if (!reading.ok) return 'The latest model observation could not be verified';
  if (reading.aboveScreens === true)
    return 'Eye-level view confirmed the stylus above all screens';
  if (reading.aboveScreens === false)
    return 'Eye-level view has not confirmed the stylus above all screens';
  return reading.targetVisible && reading.tipVisible
    ? 'Eye-level view verified the target screen and stylus'
    : 'The latest model observation could not be verified';
}

/** The server raises this when a single view cannot separate hover from offset. */
const OBLIQUE_OVERHEAD = 'oblique-overhead';
/** The server raises this when both views see the stylus along one line. */
const NARROW_TWO_VIEW = 'narrow-two-view';

/**
 * A degraded point is still worth showing: it steers the search, it just makes
 * no claim of centring precision. Say what was measured instead of hiding it.
 */
function landingQualityText(landing: ReferenceLandingDebug) {
  const parts: string[] = [];
  const angle = landing.diagnostics?.angleDeg;
  if (angle !== undefined && Number.isFinite(angle))
    parts.push(t('Two-view angle {0}°', [angle.toFixed(1)]));
  const elevation = landing.diagnostics?.placement?.elevationDeg;
  if (elevation !== undefined && Number.isFinite(elevation))
    parts.push(t('Overhead camera about {0}°', [elevation.toFixed(0)]));
  /*
   * The overlap comes from where the cameras stand, not from how the stylus is
   * seen, so the actionable advice is to separate them. Aiming the overhead
   * camera down cannot widen an angle between two viewpoints.
   */
  if (landing.warnings?.includes(NARROW_TWO_VIEW))
    parts.push(
      t(
        'Move the eye-level camera sideways to widen the angle between the views',
      ),
    );
  else if (landing.warnings?.includes(OBLIQUE_OVERHEAD))
    parts.push(t('Lower the overhead camera so it looks more straight down'));
  const sigma = landing.sigma
    ? Math.sqrt(Math.max(landing.sigma.xx, landing.sigma.yy))
    : undefined;
  if (sigma !== undefined && Number.isFinite(sigma))
    parts.push(t('Landing uncertainty ±{0} page units', [Math.round(sigma)]));
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function VisionRecoveryCountdown({ deadlineAt }: { deadlineAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.ceil((deadlineAt - now) / 1000));
  return (
    <span aria-live="off">
      {t('{0} seconds left to recover vision', [remaining])}
    </span>
  );
}

export function ReferenceGuidanceProgress({
  guidance,
  screens,
  postponedRetry,
  showRecoveryCountdown = true,
}: {
  guidance: CalibrationReferenceGuidance;
  screens: ProjectionScreens;
  postponedRetry?: CalibrationBatchState['items'][number]['placementFallback'];
  showRecoveryCountdown?: boolean;
}) {
  const {
    phase,
    eyeLevel: reading,
    probeProgress,
    probeProjection,
    probeSupplement,
    usingBackupModel,
    visionRecovery,
  } = guidance;
  // Geometric transfer has its own progress line and does not wait for a model.
  if (phase === 'checking-transfer') return null;
  const waitingForRetry = phase === 'manual-placement' && postponedRetry;
  const phaseTitle = waitingForRetry
    ? t(
        postponedRetry === 'reference'
          ? 'Landing unconfirmed'
          : 'Travel clearance unconfirmed',
      )
    : referenceGuidanceLabel(guidance);
  const showSupplementBudget =
    !probeSupplement?.completed &&
    (phase === 'probing-camera-sides' || phase === 'failed');
  const supplementReadings =
    probeSupplement && (showSupplementBudget || probeSupplement.after)
      ? describeSupplement(probeSupplement, screens)
      : [];
  const projectionAlreadyShown =
    probeProjection &&
    supplementReadings.length > 0 &&
    [probeSupplement?.before, probeSupplement?.after].some(
      (measurement) =>
        measurement &&
        sameProjectionCorner(probeProjection, measurement) &&
        probeProjection.spreadMm === measurement.spreadMm &&
        probeProjection.limitMm === measurement.limitMm,
    );
  const isMotion = phase === 'lifting' || phase === 'moving';
  const isTerminal =
    phase === 'manual-placement' || phase === 'failed' || phase === 'ready';
  const showVerifiedProbe =
    probeProgress?.stage === 'verified' &&
    phase !== 'probing-camera-sides' &&
    !isTerminal;
  const needsAttention =
    visionRecovery?.status === 'waiting' ||
    phase === 'manual-placement' ||
    phase === 'failed';
  const StatusIcon =
    phase === 'ready' ? CircleCheck : needsAttention ? TriangleAlert : ScanLine;
  const statusLabel =
    visionRecovery?.status === 'retrying'
      ? 'Recovering vision'
      : visionRecovery?.status === 'waiting'
        ? 'Waiting for a recovery choice'
        : phase === 'ready'
          ? 'Reference recorded'
          : phase === 'manual-placement'
            ? waitingForRetry
              ? 'Waiting'
              : 'Manual confirmation needed'
            : phase === 'failed'
              ? 'Stopped'
              : 'Locating reference';
  const confirmed = reading?.ok && reading.visibleGapAboveTarget === true;
  const latestObservation = guidance.observation;
  const overheadTipChecked =
    phase === 'locating-tip' &&
    latestObservation &&
    latestObservation.at !== reading?.at &&
    guidance.overheadTip !== undefined;
  const clearance = reading?.travelClearance;
  const landing = reading?.landing;
  const observationText =
    reading && !landing?.localTracking && eyeLevelObservationText(reading);
  let status = 'Waiting for a two-camera check';
  if (clearance) status = clearanceLabels[clearance];
  else if (landing?.issue || (landing && !landing.point))
    status = 'Landing point unconfirmed';
  else if (landing?.localTracking)
    status = 'Stylus tracked in both camera views';
  else if (landing?.degraded)
    status = 'Landing point estimated with limited precision';
  else if (landing && reading?.visibleGapAboveTarget === undefined)
    status = 'Landing point estimated';
  else if (reading && reading.visibleGapAboveTarget !== undefined)
    status = confirmed ? 'Hover gap confirmed' : 'Hover gap unconfirmed';
  else if (observationText) status = observationText;
  const quality = landing ? landingQualityText(landing) : undefined;
  const detail = landing?.issue
    ? [t(landingIssueLabels[landing.issue]), quality]
        .filter(Boolean)
        .join(' · ')
    : landing?.degraded
      ? quality
      : reading?.error;
  const evidence = [
    observationText && observationText !== status && t(observationText),
    detail,
  ].filter(Boolean);
  return (
    <div className="guided-reference-progress" data-phase={phase}>
      <header className="guided-reference-header">
        <span className="guided-reference-icon" aria-hidden="true">
          <StatusIcon size={17} strokeWidth={1.8} />
        </span>
        <h3>{t('Reference positioning')}</h3>
        <span className="guided-reference-badge">{t(statusLabel)}</span>
      </header>
      <output className="guided-reference-summary">
        {visionRecovery ? (
          <>
            <strong>
              {t(
                visionRecovery.reason === 'timeout'
                  ? 'The vision model timed out'
                  : 'The vision model connection was interrupted',
              )}
            </strong>
            <span className="guided-reference-evidence">
              {t('Paused step · {0}', [phaseTitle])}
            </span>
            {visionRecovery.status === 'retrying' && (
              <div className="guided-reference-result">
                <span>
                  {t(
                    visionRecovery.usingBackup
                      ? 'Backup model · Attempt {0}'
                      : 'Vision recovery attempt {0}',
                    [visionRecovery.attempt],
                  )}
                </span>
                {showRecoveryCountdown && (
                  <VisionRecoveryCountdown
                    deadlineAt={visionRecovery.deadlineAt}
                  />
                )}
              </div>
            )}
          </>
        ) : (
          <strong>{phaseTitle}</strong>
        )}
        {!visionRecovery && showVerifiedProbe && (
          <span className="guided-reference-evidence">
            {t('Camera-side envelope verified')}
          </span>
        )}
        {!visionRecovery && usingBackupModel && (
          <span className="guided-reference-evidence">
            {t('Using the backup vision model')}
          </span>
        )}
        {probeProjection && !projectionAlreadyShown && (
          <span className="guided-reference-evidence">
            {describeProjection(probeProjection, screens)}
          </span>
        )}
        {probeSupplement && showSupplementBudget && (
          <span className="guided-reference-evidence">
            {t('Additional probe points remaining · {0}', [
              probeSupplement.remaining,
            ])}
          </span>
        )}
        {supplementReadings.map((measurement) => (
          <span key={measurement} className="guided-reference-evidence">
            {measurement}
          </span>
        ))}
        {phase === 'failed' && probeProjection && (
          <span className="guided-reference-evidence">
            {t('Check this screen’s four-corner mapping before retrying.')}
          </span>
        )}
        {phase === 'ready' && (
          <span className="guided-reference-evidence">
            {t('Preparing to collect calibration points')}
          </span>
        )}
        {overheadTipChecked && (
          <span className="guided-reference-evidence">
            {t(
              guidance.overheadTip
                ? 'Overhead view located the stylus tip'
                : 'Overhead view did not locate the stylus tip',
            )}
          </span>
        )}
        {reading && phase !== 'ready' && (
          <div className="guided-reference-result">
            <span>{t('Last two-camera check')}</span>
            <strong>{t(status)}</strong>
          </div>
        )}
        {guidance.entryAssessment?.map(({ edgeIndex, status }) => (
          <span key={edgeIndex} className="guided-reference-evidence">
            {t('Candidate entry {0} · {1}', [
              edgeIndex + 1,
              t(
                status === 'visible'
                  ? 'Entry appears visible'
                  : status === 'blocked'
                    ? 'Entry appears obstructed'
                    : 'Entry unclear',
              ),
            ])}
          </span>
        ))}
        {!visionRecovery &&
          !reading &&
          !overheadTipChecked &&
          !isMotion &&
          !isTerminal && (
            <div className="guided-reference-result">
              {t('Waiting for a two-camera check')}
            </div>
          )}
      </output>
      {evidence.length > 0 && phase !== 'ready' && (
        <details className="guided-reference-evidence">
          <summary>{t('View model evidence')}</summary>
          <span>{evidence.join(' · ')}</span>
        </details>
      )}
    </div>
  );
}

export function ReferenceMotionReading({
  phase,
}: {
  phase: 'lifting' | 'moving';
}) {
  return (
    <span className="guided-reference-motion">
      {phase === 'lifting' && <span aria-hidden="true">↑ </span>}
      {t(phaseLabels[phase])}
    </span>
  );
}

function framePixel(
  point: WebPoint | undefined,
  width: number,
  height: number,
) {
  if (
    !point ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.x > 1000 ||
    point.y < 0 ||
    point.y > 1000
  )
    return undefined;
  return { x: (point.x / 1000) * width, y: (point.y / 1000) * height };
}

/** A single view's measured axis and screen-plane estimate on its raw stream. */
export function ReferencePreviewMarkers({
  correction,
  view,
  limitedPrecision,
  showCenter = true,
}: {
  correction: CameraCorrection;
  view?: ReferenceLandingView;
  limitedPrecision?: boolean;
  showCenter?: boolean;
}) {
  const { sourceWidth: width, sourceHeight: height, points } = correction;
  if (width <= 0 || height <= 0) return null;
  const tip = framePixel(view?.tip, width, height);
  const shaft = framePixel(view?.shaft, width, height);
  const corners = Object.values(points);
  const center = framePixel(view?.center, width, height) ?? {
    x: corners.reduce((sum, corner) => sum + corner.x, 0) / corners.length,
    y: corners.reduce((sum, corner) => sum + corner.y, 0) / corners.length,
  };
  const landing = framePixel(view?.landing, width, height);
  const radius = Math.max(Math.min(width, height) / 80, 6);
  return (
    <svg
      className="camera-mapping-outlines guided-reference-markers guided-reference-landing-markers"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {tip && (
        <g className="guided-reference-tip">
          {shaft && <line x1={shaft.x} y1={shaft.y} x2={tip.x} y2={tip.y} />}
          <circle cx={tip.x} cy={tip.y} r={radius * 0.65} />
        </g>
      )}
      {showCenter && (
        <circle
          className="guided-reference-center"
          cx={center.x}
          cy={center.y}
          r={radius}
        />
      )}
      {landing && (
        <rect
          className="guided-reference-landing-point"
          data-limited-precision={limitedPrecision || undefined}
          x={landing.x - radius / 2}
          y={landing.y - radius / 2}
          width={radius}
          height={radius}
          transform={`rotate(45 ${landing.x} ${landing.y})`}
        />
      )}
    </svg>
  );
}
