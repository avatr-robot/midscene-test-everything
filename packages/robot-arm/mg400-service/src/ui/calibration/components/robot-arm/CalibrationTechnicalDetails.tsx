import type {
  CalibrationTechnicalCameraReading,
  CalibrationTechnicalLogoReading,
  CalibrationTechnicalModelReading,
  CalibrationTechnicalStageKey,
  CalibrationTechnicalStageReading,
  CalibrationTechnicalSummary,
} from '@midscene/robotics-shared/assisted-contracts';
import {
  Alert,
  Button,
  Descriptions,
  Modal,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { useState } from 'react';
import { calibrationErrorText, t, useCalibrationLanguage } from '../../i18n';
import './CalibrationTechnicalDetails.less';

const stageLabels: Record<CalibrationTechnicalStageKey, string> = {
  preparing: 'Screen preparation',
  'locating-reference': 'Reference positioning',
  transferring: 'Screen transfer',
  sampling: 'Contact sampling',
  'verifying-screen': 'Screen fit verification',
  'awaiting-acceptance': 'Acceptance and save',
  returning: 'Return to safe position',
  'checking-visibility': 'Screen visibility check',
  'fitting-boundaries': 'Camera boundary fitting',
  waiting: 'Calibration wait',
  saving: 'Saving calibration',
  'boundary-review': 'Camera boundary review',
};

const cameraStatuses = {
  verified: { label: 'Boundary verified', color: 'green' },
  preview: { label: 'Preview only', color: 'blue' },
  pending: { label: 'Boundary pending review', color: 'orange' },
};

const logoStatuses = {
  completed: { label: 'Logo drawn', color: 'green' },
  failed: { label: 'Logo drawing failed', color: 'red' },
  interrupted: { label: 'Logo drawing interrupted', color: 'orange' },
  'not-started': { label: 'Logo drawing not started', color: 'default' },
};

const cameraReasons: Record<string, string> = {
  'invalid-observations': 'Some camera observations could not be used.',
  'sample-count': 'Too few usable stylus samples.',
  'height-coverage': 'Stylus samples covered too little height.',
  'xy-coverage': 'Stylus samples covered too little of the screen plane.',
  projection: 'The 3D points could not be projected.',
  'fit-error': 'The fit exceeded the reprojection error limit.',
  'fold-projection': 'An independent sample group could not be projected.',
  'fold-error': 'An independent sample group exceeded the error limit.',
  'lens-centre': 'The lens center could not be estimated.',
  'lens-height': 'The estimated lens height did not pass the geometry check.',
  'screen-holdout-projection':
    'The excluded screen corners could not be projected.',
  'screen-holdout-error':
    'The excluded screen exceeded the reprojection error limit.',
  'screen-holdout-lens-centre':
    'The lens center could not be verified with a screen excluded.',
  'lens-fit-unavailable':
    'There were too few verified lens position estimates.',
  'invalid-lens-direction':
    'The estimated lens direction did not pass the geometry check.',
  'lens-holdouts-disagree': 'The independent lens estimates disagreed.',
  'boundary-geometry':
    'The fitted camera boundary did not pass the geometry check.',
  'insufficient-evidence':
    'The calibration observations were insufficient to fit a boundary.',
  'context-changed': 'The calibration setup changed.',
  'camera-unavailable': 'The camera was unavailable.',
  'other-camera-pending':
    'The lens fit passed. The other camera still needs review.',
  'corner-coverage': 'Too few screen corners were detected.',
  'screen-corners-incomplete': 'Too few screen corners were detected.',
};

function durationText(ms: number) {
  const tenths = Math.round(ms / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = (tenths % 600) / 10;
  return minutes
    ? t('{0} min {1} s', [minutes, seconds])
    : t('{0} s', [seconds]);
}

function readingText(value?: number) {
  return value === undefined || !Number.isFinite(value)
    ? '—'
    : value.toFixed(1);
}

function reasoningEffortText(model: CalibrationTechnicalModelReading) {
  if (!model.reasoningEfforts) return t('Not recorded');
  const readings = model.reasoningEfforts.map(
    ({ effort, requests }) => `${effort ?? t('Not sent')} × ${requests}`,
  );
  const unrecorded =
    model.requests -
    model.reasoningEfforts.reduce((total, { requests }) => total + requests, 0);
  if (unrecorded > 0) readings.push(`${t('Not recorded')} × ${unrecorded}`);
  return readings.join(' · ');
}

function ModelTechnicalReadings({
  summary,
}: {
  summary: CalibrationTechnicalSummary;
}) {
  const models = summary.models?.filter((model) => model.requests > 0) ?? [];
  const recordedRequests = models.reduce(
    (total, model) => total + model.requests,
    0,
  );
  const unattributedRequests = summary.modelRequests - recordedRequests;
  if (!models.length && unattributedRequests <= 0)
    return (
      <Typography.Text type="secondary">
        {t('No model requests were made.')}
      </Typography.Text>
    );

  return (
    <div className="calibration-technical-reading">
      {models.length > 0 && (
        <Table<CalibrationTechnicalModelReading>
          aria-label={t('Models used')}
          size="small"
          pagination={false}
          rowKey={({ provider, modelName, role }) =>
            JSON.stringify([provider, modelName, role])
          }
          dataSource={models}
          columns={[
            {
              title: t('Models used'),
              key: 'model',
              render: (_, model) => (
                <>
                  <Space size={[6, 2]} wrap>
                    <Typography.Text strong>{model.modelName}</Typography.Text>
                    {model.provider && (
                      <Typography.Text type="secondary">
                        {model.provider}
                      </Typography.Text>
                    )}
                    {model.role && (
                      <Tag>
                        {t(
                          model.role === 'primary'
                            ? 'Primary model'
                            : 'Backup model',
                        )}
                      </Tag>
                    )}
                  </Space>
                  <Typography.Text
                    type="secondary"
                    className="calibration-technical-meta"
                  >
                    {t('Reasoning effort')} · {reasoningEffortText(model)}
                  </Typography.Text>
                </>
              ),
            },
            { title: t('Requests'), dataIndex: 'requests', align: 'right' },
            { title: t('Timeouts'), dataIndex: 'timeouts', align: 'right' },
            { title: t('Retries'), dataIndex: 'retries', align: 'right' },
          ]}
        />
      )}
      {unattributedRequests > 0 && (
        <Typography.Text type="secondary">
          {t('{0} requests have no recorded model.', [unattributedRequests])}
        </Typography.Text>
      )}
    </div>
  );
}

function LogoTechnicalReadings({
  logos,
  screenNames,
}: {
  logos: CalibrationTechnicalLogoReading[];
  screenNames?: ReadonlyMap<string, string>;
}) {
  return (
    <div className="calibration-technical-reading">
      <Typography.Text type="secondary">
        {t('Logo drawing time is included in acceptance and save.')}
      </Typography.Text>
      {logos.map(
        ({
          screenId,
          status,
          durationMs,
          expectedStrokes,
          retries,
          reason,
        }) => (
          <section
            className="calibration-technical-logo"
            key={screenId ?? 'single'}
          >
            <Space size={[6, 2]} wrap>
              {screenId && screenNames && (
                <Typography.Text strong>
                  {screenNames.get(screenId) ?? screenId}
                </Typography.Text>
              )}
              <Tag color={logoStatuses[status].color}>
                {t(logoStatuses[status].label)}
              </Tag>
            </Space>
            <Space size={[16, 2]} wrap>
              <Typography.Text type="secondary">
                {t('Stage duration')} ·{' '}
                {durationMs === undefined ? '—' : durationText(durationMs)}
              </Typography.Text>
              <Typography.Text type="secondary">
                {t('Expected strokes')} · {expectedStrokes ?? '—'}
              </Typography.Text>
              <Typography.Text type="secondary">
                {t('Retries')} · {retries ?? '—'}
              </Typography.Text>
            </Space>
            {reason && (
              <Typography.Text type="secondary">
                {calibrationErrorText(reason)}
              </Typography.Text>
            )}
          </section>
        ),
      )}
    </div>
  );
}

function CameraTechnicalReading({
  camera,
}: {
  camera: CalibrationTechnicalCameraReading;
}) {
  const status = cameraStatuses[camera.status];
  const cornerCoverage =
    camera.expectedCornerCount === undefined
      ? (camera.cornerCount ?? '—')
      : `${camera.cornerCount ?? '—'} / ${camera.expectedCornerCount}`;
  return (
    <section>
      <Space size={8} wrap>
        <Typography.Text strong>
          {t(
            camera.role === 'overhead' ? 'Overhead camera' : 'Eye-level camera',
          )}
        </Typography.Text>
        <Tag color={status.color}>{t(status.label)}</Tag>
      </Space>
      {camera.reason && (
        <Typography.Paragraph type="secondary">
          {t(
            cameraReasons[camera.reason] ??
              'Camera boundary review remains incomplete.',
          )}
        </Typography.Paragraph>
      )}
      <Descriptions
        size="small"
        column={{ xs: 1, sm: 2 }}
        items={[
          {
            key: 'corners',
            label: t('Screen corner coverage'),
            children: cornerCoverage,
          },
          {
            key: 'samples',
            label: t('Stylus samples'),
            children: camera.sampleCount ?? '—',
          },
          {
            key: 'height',
            label: t('Sample height span (mm)'),
            children: readingText(camera.heightSpanMm),
          },
          {
            key: 'rms',
            label: t('Independent group RMS'),
            children: readingText(camera.holdoutRms),
          },
          {
            key: 'screen-error',
            label: t('Max excluded-screen error / limit'),
            children: `${readingText(camera.maxScreenError)} / ${readingText(camera.maxScreenErrorLimit)}`,
          },
        ]}
      />
    </section>
  );
}

function StageTechnicalReadings({
  stages,
  screenNames,
}: {
  stages: CalibrationTechnicalStageReading[];
  screenNames?: ReadonlyMap<string, string>;
}) {
  const [screenId, setScreenId] = useState('');
  const showFilter = screenNames && screenNames.size > 1;
  const visibleStages = screenId
    ? stages.filter((stage) => stage.screenId === screenId)
    : stages;

  return (
    <div className="calibration-technical-reading">
      {screenNames && showFilter && (
        <Select<string>
          className="calibration-technical-filter"
          size="small"
          value={screenId}
          onChange={setScreenId}
          aria-label={t('Filter stages by screen')}
          options={[
            { label: t('All screens'), value: '' },
            ...Array.from(screenNames, ([value, label]) => ({ value, label })),
          ]}
        />
      )}
      <Table<CalibrationTechnicalStageReading>
        key={screenId}
        size="small"
        aria-label={t('Calibration stage breakdown')}
        pagination={{
          pageSize: 7,
          hideOnSinglePage: true,
          showSizeChanger: false,
          size: 'small',
        }}
        rowKey={(reading) => JSON.stringify([reading.stage, reading.screenId])}
        dataSource={visibleStages}
        locale={{ emptyText: t('No calibration stages were recorded.') }}
        columns={[
          {
            title: t('Calibration stage'),
            dataIndex: 'stage',
            render: (stage: CalibrationTechnicalStageKey, row) => (
              <>
                {t(stageLabels[stage])}
                {showFilter && !screenId && (
                  <Typography.Text
                    className="calibration-technical-scope"
                    type="secondary"
                  >
                    {row.screenId
                      ? (screenNames?.get(row.screenId) ?? row.screenId)
                      : t('Shared by batch')}
                  </Typography.Text>
                )}
              </>
            ),
          },
          {
            title: t('Stage duration'),
            className: 'calibration-technical-numeric',
            dataIndex: 'durationMs',
            align: 'right',
            render: durationText,
          },
          {
            title: t('Model requests'),
            className: 'calibration-technical-numeric',
            dataIndex: 'modelRequests',
            align: 'right',
          },
        ]}
      />
    </div>
  );
}

export function CalibrationTechnicalDetails({
  summary,
  screenNames,
  status,
  boundary,
}: {
  summary?: CalibrationTechnicalSummary;
  screenNames?: ReadonlyMap<string, string>;
  status: 'completed' | 'stopped' | 'failed';
  boundary?: 'verified' | 'pending' | 'retrying';
}) {
  useCalibrationLanguage((state) => state.language);
  const [open, setOpen] = useState(false);
  const partial = status !== 'completed';

  return (
    <>
      <Button size="small" type="link" onClick={() => setOpen(true)}>
        {t('Technical details')}
      </Button>
      <Modal
        className="calibration-technical-modal"
        centered
        open={open}
        title={t('Calibration technical details')}
        width={740}
        footer={null}
        onCancel={() => setOpen(false)}
      >
        {open && (
          <>
            {partial && (
              <Alert
                showIcon
                type={status === 'failed' ? 'warning' : 'info'}
                message={t(
                  status === 'failed'
                    ? 'Calibration failed. Details reflect the stages recorded before it ended.'
                    : 'Calibration stopped. Details reflect the stages recorded before it ended.',
                )}
              />
            )}
            {summary ? (
              <>
                <Descriptions
                  className="calibration-technical-overview"
                  size="small"
                  column={{ xs: 2, sm: 2, md: 4 }}
                  layout="vertical"
                  items={[
                    {
                      key: 'elapsed',
                      label: t('Calibration duration'),
                      children: durationText(summary.elapsedMs),
                    },
                    {
                      key: 'requests',
                      label: t('Model requests (including retries)'),
                      children: summary.modelRequests,
                    },
                    {
                      key: 'timeouts',
                      label: t('Timeouts'),
                      children: summary.modelTimeouts,
                    },
                    {
                      key: 'retries',
                      label: t('Retries'),
                      children: summary.modelRetries,
                    },
                    ...(summary.backgroundMs === undefined
                      ? []
                      : [
                          {
                            key: 'background',
                            label: t('Background review duration'),
                            children: durationText(summary.backgroundMs),
                          },
                        ]),
                    ...(boundary
                      ? [
                          {
                            key: 'boundary',
                            label: t('Camera boundary review'),
                            children: t(
                              boundary === 'retrying'
                                ? 'Background review in progress'
                                : cameraStatuses[boundary].label,
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
                <Tabs
                  className="calibration-technical-tabs"
                  size="small"
                  items={[
                    {
                      key: 'stages',
                      label: t('Stages'),
                      children: (
                        <StageTechnicalReadings
                          stages={summary.stages}
                          screenNames={screenNames}
                        />
                      ),
                    },
                    {
                      key: 'models',
                      label: t('Models'),
                      children: <ModelTechnicalReadings summary={summary} />,
                    },
                    ...(summary.logos?.length
                      ? [
                          {
                            key: 'logo',
                            label: 'Logo',
                            children: (
                              <LogoTechnicalReadings
                                logos={summary.logos}
                                screenNames={screenNames}
                              />
                            ),
                          },
                        ]
                      : []),
                    ...(summary.cameras?.length
                      ? [
                          {
                            key: 'cameras',
                            label: t('Cameras'),
                            children: (
                              <div className="calibration-technical-reading">
                                <Typography.Text type="secondary">
                                  {t(
                                    'Reprojection errors use full-frame coordinates scaled from 0 to 1000 on each axis.',
                                  )}{' '}
                                  {t(
                                    'A dash indicates an unrecorded measurement.',
                                  )}
                                </Typography.Text>
                                {summary.cameras.map((camera) => (
                                  <CameraTechnicalReading
                                    key={camera.role}
                                    camera={camera}
                                  />
                                ))}
                              </div>
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
              </>
            ) : (
              <Typography.Text type="secondary">
                {t('No technical details were recorded for this calibration.')}
              </Typography.Text>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
