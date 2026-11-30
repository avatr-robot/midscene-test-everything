import type {
  CalibrationReferenceGuidance,
  CalibrationReferencePhase,
  ReferenceLandingDebug,
  ReferenceLandingView,
  ReferenceObservationDebug,
  ReferenceTravelClearance,
  WebPoint,
} from '@midscene/robotics-shared/assisted-contracts';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { t } from '../../i18n';

const phaseLabels: Record<CalibrationReferencePhase, string> = {
  preparing: 'Preparing to locate the screen reference',
  'checking-height': 'Checking whether the stylus clears the screens',
  'rechecking-height': 'Rechecking stylus height without moving',
  lifting: 'Raising the stylus, then checking its height again',
  moving: 'Moving the stylus into alignment with the target screen',
  'locating-tip': 'Locating the stylus tip again from overhead',
  'locating-landing': 'Estimating the landing point from both cameras',
  'rechecking-landing': 'Rechecking the landing point without moving',
  'checking-hover': 'Checking the gap above the target screen',
  'verifying-position':
    'Verifying the robot position before recording the reference',
  ready: 'Screen reference position recorded',
  'manual-placement': 'Waiting for manual placement',
  failed: 'Screen reference positioning stopped',
};

const clearanceLabels: Record<ReferenceTravelClearance, string> = {
  clear: 'Travel clearance confirmed',
  'too-low': 'Stylus tip is too low to travel',
  unknown: 'Travel clearance unclear',
};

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
    return t('Eye-level view could not confirm the target screen');
  if (reading.tipVisible === false)
    return t('Eye-level view could not confirm the stylus tip');
  if (reading.viewClear === false)
    return t('Eye-level view of the target is unclear');
  if (!reading.ok)
    return t('The latest model observation could not be verified');
  if (reading.aboveScreens === true)
    return t('Eye-level view confirmed the stylus above all screens');
  if (reading.aboveScreens === false)
    return t('Eye-level view has not confirmed the stylus above all screens');
  return t('Eye-level view verified the target screen and stylus');
}

function hasReliableLanding(landing: ReferenceLandingDebug) {
  return Boolean(landing.point && !landing.issue);
}

export function EyeLevelReferenceReading({
  reading,
}: {
  reading?: ReferenceObservationDebug;
}) {
  const confirmed = reading?.ok && reading.visibleGapAboveTarget === true;
  const clearance = reading?.travelClearance;
  const landing = reading?.landing;
  let status = 'Waiting for a two-camera check';
  if (clearance) status = clearanceLabels[clearance];
  else if (landing && !hasReliableLanding(landing))
    status = 'Landing point unconfirmed';
  else if (landing && reading?.visibleGapAboveTarget === undefined)
    status = 'Landing point estimated';
  else if (reading)
    status = confirmed ? 'Hover gap confirmed' : 'Hover gap unconfirmed';
  const detail = landing?.issue
    ? t(landingIssueLabels[landing.issue])
    : reading && !clearance && !landing && !confirmed
      ? eyeLevelObservationText(reading)
      : undefined;
  return (
    <output className="guided-camera-reading">
      <strong>
        {t(reading ? 'Last two-camera check' : 'Eye-level model reading')}
      </strong>
      <span>{t(status)}</span>
      {detail && <span className="guided-camera-reading-detail">{detail}</span>}
    </output>
  );
}

export function OverheadReferenceReading({
  guidance,
  showMarkers,
  showLandingMarkers,
  landingMode,
}: {
  guidance: CalibrationReferenceGuidance;
  showMarkers: boolean;
  showLandingMarkers: boolean;
  landingMode: boolean;
}) {
  const { overheadTip, phase } = guidance;
  const landing = guidance.observation?.landing;
  const landingView = landing?.overhead;
  return (
    <output className="guided-camera-reading">
      <strong>{t('Reference guidance')}</strong>
      <span>{t(phaseLabels[phase])}</span>
      {showLandingMarkers && landingView && (
        <span className="guided-camera-reading-detail guided-reference-legend">
          {landingView.center && (
            <span data-marker="center">{t('Target screen center')}</span>
          )}
          {landingView.tip && (
            <span data-marker="tip">{t('Stylus tip and axis')}</span>
          )}
          {landing && hasReliableLanding(landing) && landingView.landing && (
            <span data-marker="landing">{t('Estimated landing point')}</span>
          )}
        </span>
      )}
      {!landingMode && (showMarkers || overheadTip !== undefined) && (
        <span className="guided-camera-reading-detail guided-reference-legend">
          {showMarkers && (
            <span data-marker="center">{t('Target screen center')}</span>
          )}
          {overheadTip === null && (
            <span>{t('Overhead view did not locate the stylus tip')}</span>
          )}
          {overheadTip && (
            <span data-marker={showMarkers ? 'tip' : undefined}>
              {t(
                showMarkers
                  ? 'Last observed stylus tip'
                  : 'Overhead view located the stylus tip',
              )}
            </span>
          )}
        </span>
      )}
    </output>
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
export function ReferenceLandingMarkers({
  frame,
  view,
  hasLandingPoint,
}: {
  frame: Pick<CameraCorrection, 'sourceWidth' | 'sourceHeight'>;
  view: ReferenceLandingView;
  hasLandingPoint: boolean;
}) {
  const { sourceWidth: width, sourceHeight: height } = frame;
  if (width <= 0 || height <= 0) return null;
  const tip = framePixel(view.tip, width, height);
  const shaft = framePixel(view.shaft, width, height);
  const center = framePixel(view.center, width, height);
  const landing = hasLandingPoint
    ? framePixel(view.landing, width, height)
    : undefined;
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
          {landing && (
            <line
              className="guided-reference-axis-extension"
              x1={tip.x}
              y1={tip.y}
              x2={landing.x}
              y2={landing.y}
            />
          )}
          <circle cx={tip.x} cy={tip.y} r={radius * 0.65} />
        </g>
      )}
      {center && (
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

/** Target center and latest model-reported tip in the overhead image. */
export function ReferenceMarkers({
  correction,
  point,
}: {
  correction: CameraCorrection;
  point?: { x: number; y: number };
}) {
  const { sourceWidth, sourceHeight, points } = correction;
  if (!sourceWidth || !sourceHeight) return null;
  const corners = Object.values(points);
  const center = {
    x: corners.reduce((sum, corner) => sum + corner.x, 0) / corners.length,
    y: corners.reduce((sum, corner) => sum + corner.y, 0) / corners.length,
  };
  const arm = Math.max(Math.min(sourceWidth, sourceHeight) / 40, 12);
  return (
    <svg
      className="camera-mapping-outlines guided-reference-markers"
      viewBox={`0 0 ${sourceWidth} ${sourceHeight}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      <circle
        className="guided-reference-center"
        cx={center.x}
        cy={center.y}
        r={arm / 2}
      />
      {point && (
        <g
          className="guided-reference-tip"
          transform={`translate(${(point.x / 1000) * sourceWidth} ${(point.y / 1000) * sourceHeight})`}
        >
          <circle r={arm / 2} />
          <line x1={-arm} x2={arm} />
          <line y1={-arm} y2={arm} />
        </g>
      )}
    </svg>
  );
}
