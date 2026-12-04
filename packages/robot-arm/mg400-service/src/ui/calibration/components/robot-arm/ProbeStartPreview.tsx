import {
  type CalibrationProbeMarkerCoverage,
  type CalibrationProbeStartCheck,
  PROBE_START_EDGE_MARGIN,
  type WebPoint,
} from '@midscene/robotics-shared/assisted-contracts';
import type { CartesianPose } from '@midscene/robotics-shared/contracts';
import { Button, Space, Typography } from 'antd';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { loadVlmModelSettings } from '../../../components/robot-arm/vlm-model-settings';
import type { BatchClient } from '../../batch-client';
import { calibrationErrorText, t } from '../../i18n';

// Direction in the displayed camera image, independent of the robot's XY axes.
const inwardDirections = [
  ['upper left', 'up', 'upper right'],
  ['left', '', 'right'],
  ['lower left', 'down', 'lower right'],
];
function inwardIndex(coordinate: number) {
  if (coordinate < PROBE_START_EDGE_MARGIN) return 2;
  if (1000 - coordinate < PROBE_START_EDGE_MARGIN) return 0;
  return 1;
}

function TipMargin({ point }: { point: WebPoint | null }) {
  if (!point)
    return (
      <Typography.Text type="warning">
        {t('Tip unclear. Bring it into view and check again.')}
      </Typography.Text>
    );
  const edges = [
    { name: 'left edge', margin: point.x },
    { name: 'right edge', margin: 1000 - point.x },
    { name: 'top edge', margin: point.y },
    { name: 'bottom edge', margin: 1000 - point.y },
  ];
  const closest = edges.reduce((a, b) => (a.margin <= b.margin ? a : b));
  const percent = Math.floor(closest.margin) / 10;
  if (closest.margin < PROBE_START_EDGE_MARGIN) {
    const direction =
      inwardDirections[inwardIndex(point.y)][inwardIndex(point.x)];
    return (
      <span>
        {t('Suggested start in this view: {0} · {1}% margin', [
          t(direction),
          percent,
        ])}
      </span>
    );
  }
  return (
    <span>
      {t('{0} · {1}% margin. Enough room in this view.', [
        t(closest.name),
        percent,
      ])}
    </span>
  );
}

const pageCorners = ['upper left', 'upper right', 'lower right', 'lower left'];

function MarkerCoverageHint({
  coverage,
  fitIds,
}: {
  coverage?: CalibrationProbeMarkerCoverage;
  fitIds: readonly number[];
}) {
  if (!coverage)
    return <span>{t('Marker detection was unavailable for this view.')}</span>;
  const missingCorners = coverage.missingFitIds.map((id) => {
    const corner = pageCorners[fitIds.indexOf(id)];
    return corner ? t('{0} ({1})', [id, t(corner)]) : id;
  });
  const missingCheckCodes = coverage.missingCheckIds.length === 2;
  if (!missingCorners.length && !missingCheckCodes)
    return (
      <span>
        {t('Four corner markers and at least one check marker detected.')}
      </span>
    );

  return (
    <>
      {missingCorners.length > 0 && (
        <span>
          {t('Corner markers {0} were not recognized in this snapshot.', [
            missingCorners.join(', '),
          ])}
        </span>
      )}
      {missingCheckCodes && (
        <span>
          {t(
            'Neither check marker ({0}) was recognized. At least one is needed.',
            [coverage.missingCheckIds.join(', ')],
          )}
        </span>
      )}
    </>
  );
}

function poseChanged(before?: CartesianPose, after?: CartesianPose) {
  if (!before || !after) return before !== after;
  const a = before.positionMm;
  const b = after.positionMm;
  const q = before.orientation;
  const r = after.orientation;
  const orientationDot = q.x * r.x + q.y * r.y + q.z * r.z + q.w * r.w;
  return (
    Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > 0.5 ||
    Math.abs(orientationDot) < Math.cos(Math.PI / 720)
  );
}

export function ProbeStartPreview({
  api,
  screenId,
  sideCameraId,
  overhead,
  side,
  enabled,
  pose,
  moving,
  mappingKey,
}: {
  api: BatchClient;
  screenId?: string;
  sideCameraId?: string;
  overhead: ReactNode;
  side: ReactNode;
  enabled: boolean;
  pose?: CartesianPose;
  moving?: boolean;
  mappingKey: string;
}) {
  const request = useRef<AbortController>();
  const checkedPosition = useRef<{ pose?: CartesianPose }>();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<CalibrationProbeStartCheck>();
  const [error, setError] = useState<string>();
  const [needsRecheck, setNeedsRecheck] = useState(false);
  useLayoutEffect(() => {
    setChecking(false);
    setResult(undefined);
    setError(undefined);
    setNeedsRecheck(false);
    return () => {
      request.current?.abort();
      request.current = undefined;
      checkedPosition.current = undefined;
    };
  }, [api, screenId, sideCameraId, enabled, mappingKey]);
  useLayoutEffect(() => {
    if (
      !checkedPosition.current ||
      (!moving && !poseChanged(checkedPosition.current.pose, pose))
    )
      return;
    request.current?.abort();
    request.current = undefined;
    checkedPosition.current = undefined;
    setChecking(false);
    setResult(undefined);
    setError(undefined);
    setNeedsRecheck(true);
  }, [moving, pose]);
  const check = async () => {
    if (!enabled || moving || !sideCameraId || request.current) return;
    setResult(undefined);
    setNeedsRecheck(false);
    const abort = new AbortController();
    request.current = abort;
    checkedPosition.current = { pose };
    setChecking(true);
    setError(undefined);
    try {
      const reading = await api.checkProbeStart(
        sideCameraId,
        loadVlmModelSettings(),
        abort.signal,
        screenId,
      );
      if (!abort.signal.aborted) setResult(reading);
    } catch (cause) {
      if (!abort.signal.aborted) {
        checkedPosition.current = undefined;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (request.current === abort) {
        request.current = undefined;
        setChecking(false);
      }
    }
  };
  const markerCoverage = result?.markerCoverage;
  const entrancePreview = result?.entrancePreview;
  const noMarkersInEitherView =
    markerCoverage &&
    [markerCoverage.overhead, markerCoverage.side].every(
      (coverage) =>
        coverage &&
        coverage.missingFitIds.length === markerCoverage.fitIds.length &&
        coverage.missingCheckIds.length === 2,
    );
  const checkError = error ?? result?.tipError;
  return (
    <>
      {enabled && sideCameraId && (
        <Space wrap>
          <Button
            size="small"
            disabled={moving}
            loading={checking}
            onClick={() => void check()}
          >
            {t('Check both views and screen entry')}
          </Button>
          {result && (
            <Typography.Text type="secondary">
              {t('Snapshot at {0}', [
                new Date(result.capturedAt).toLocaleTimeString(),
              ])}
            </Typography.Text>
          )}
          {needsRecheck && (
            <output>
              <Typography.Text type="secondary">
                {t('Robot position changed. Check both views again.')}
              </Typography.Text>
            </output>
          )}
          {noMarkersInEitherView && (
            <output>
              <Typography.Text type="warning">
                {t(
                  'Neither camera recognized markers. Confirm the selected screen is showing the marker page and is fully in view in both cameras, then check again.',
                )}
              </Typography.Text>
            </output>
          )}
          {checkError && (
            <Typography.Text type="warning" role="alert">
              {calibrationErrorText(checkError)}
            </Typography.Text>
          )}
        </Space>
      )}
      <div className="guided-camera-views">
        {[
          {
            label: 'Overhead Preview',
            preview: overhead,
            tip: result?.overheadTip,
            coverage: markerCoverage?.overhead,
          },
          {
            label: 'Eye-level Preview',
            preview: side,
            tip: result?.sideTip,
            coverage: markerCoverage?.side,
          },
        ].map(({ label, preview, tip, coverage }) => (
          <div className="guided-camera-view" key={label}>
            <div className="guided-camera-view-header">
              <strong>{t(label)}</strong>
            </div>
            <div className="guided-probe-start-view">
              {preview}
              {label === 'Overhead Preview' && enabled && entrancePreview && (
                <svg
                  className="guided-entry-preview"
                  viewBox={`0 0 ${entrancePreview.width} ${entrancePreview.height}`}
                  aria-label={t(
                    'Candidate screen entries in the overhead image',
                  )}
                  role="img"
                >
                  {entrancePreview.screens.map(
                    ({ screenId, name, edge, target }) => (
                      <g key={screenId}>
                        <title>{name}</title>
                        <line
                          x1={edge[0].x}
                          y1={edge[0].y}
                          x2={edge[1].x}
                          y2={edge[1].y}
                          stroke="#ffd066"
                          strokeWidth="2"
                          vectorEffect="non-scaling-stroke"
                        />
                        <circle
                          cx={target.x}
                          cy={target.y}
                          r={entrancePreview.height / 100}
                          fill="#ffd066"
                          stroke="#152333"
                          strokeWidth="1.5"
                          vectorEffect="non-scaling-stroke"
                        />
                      </g>
                    ),
                  )}
                </svg>
              )}
              {enabled && !result?.tipError && tip !== undefined && (
                <output className="guided-probe-start-hint">
                  <TipMargin point={tip} />
                </output>
              )}
            </div>
            {label === 'Overhead Preview' && enabled && entrancePreview && (
              <Typography.Text type="secondary">
                {t('Candidate screen entries in the overhead image')}
              </Typography.Text>
            )}
            {enabled && markerCoverage && (
              <output className="guided-probe-marker-coverage">
                <MarkerCoverageHint
                  coverage={coverage}
                  fitIds={markerCoverage.fitIds}
                />
              </output>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
