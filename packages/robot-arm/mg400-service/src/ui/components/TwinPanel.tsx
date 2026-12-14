import { Alert, App, Button, Empty, Spin, Tooltip, Typography } from 'antd';
import { Box, MousePointerClick } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  TwinBlockedReason,
  TwinSceneSnapshot,
} from '../../server/twin-types.js';
import { usePreferences } from '../i18n';
import {
  type TwinScreenTap,
  type TwinStage,
  type TwinViewPreset,
  mountTwinStage,
} from '../twin/engine';
import {
  createScreenCanvases,
  useScreenTextures,
} from '../twin/useScreenTextures';
import { useTwinTelemetry } from '../twin/useTwinTelemetry';
import './TwinPanel.less';

export type { TwinViewPreset };

const REASON_TEXT: Record<TwinBlockedReason, [string, string]> = {
  'arm-disconnected': ['机械臂未连接', 'Robot is not connected'],
  'visual-model-missing': [
    '当前机械臂没有 3D 模型',
    'No 3D model for this arm',
  ],
  'camera-not-running': ['相机未运行', 'Camera is not running'],
  'calibration-required': [
    '缺少可用的屏幕标定',
    'No usable screen calibration',
  ],
  'screen-mapping-required': [
    '缺少屏幕像素映射',
    'Screen pixel mapping is missing',
  ],
  'perspective-required': [
    '缺少已应用的透视校正',
    'No applied perspective correction',
  ],
};

export function TwinPanel({
  connected,
  viewPreset,
  resetKey = 0,
  controlAvailable = false,
  controlUnavailableReason,
  controlScreenIds,
  onScreenTap,
}: {
  connected: boolean;
  viewPreset: TwinViewPreset;
  /** Changes when calibration/perspective is cleared; drops stale control state. */
  resetKey?: number;
  controlAvailable?: boolean;
  controlUnavailableReason?: string;
  controlScreenIds?: ReadonlySet<string>;
  onScreenTap?: (
    screenId: string,
    point: { x: number; y: number },
  ) => Promise<void>;
}) {
  const language = usePreferences((state) => state.language);
  const zh = language === 'zh';
  const [scene, setScene] = useState<TwinSceneSnapshot>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setScene(undefined);
    setError(undefined);
    const load = async () => {
      try {
        const response = await fetch('/api/twin/scene', {
          cache: 'no-store',
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15_000),
          ]),
        });
        const data = (await response.json()) as TwinSceneSnapshot & {
          error?: string;
        };
        if (!response.ok)
          throw new Error(data.error ?? `HTTP ${response.status}`);
        if (!controller.signal.aborted) setScene(data);
      } catch (failure) {
        if (!controller.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
      }
    };
    void load();
    return () => controller.abort();
  }, [connected, resetKey, revision]);

  const retry = () => setRevision((value) => value + 1);
  const skipped = scene?.skippedScreens ?? [];
  const reasons = useMemo(() => {
    const seen = new Set<TwinBlockedReason>();
    for (const reason of scene?.blockedReasons ?? []) seen.add(reason);
    for (const screen of skipped) seen.add(screen.reason);
    return [...seen];
  }, [scene, skipped]);

  return (
    <section className="twin-panel" aria-label={zh ? '3D 数字孪生' : '3D twin'}>
      {!scene && !error && (
        <div className="twin-placeholder">
          <Spin />
          <span>{zh ? '读取场景…' : 'Loading scene…'}</span>
        </div>
      )}
      {error && (
        <div className="twin-placeholder">
          <Alert
            type="error"
            showIcon
            message={zh ? '读取 3D 场景失败' : 'Failed to load the scene'}
            description={error}
          />
          <Button onClick={retry}>{zh ? '重试' : 'Retry'}</Button>
        </div>
      )}
      {scene && !scene.ready && (
        <div className="twin-placeholder">
          <Empty
            image={<Box size={44} strokeWidth={1.2} />}
            description={
              zh
                ? '3D 视图需要先完成屏幕标定与透视校正'
                : 'Finish screen calibration and perspective correction first'
            }
          />
          <ul className="twin-checklist">
            {reasons.map((reason) => (
              <li key={reason}>
                <span aria-hidden="true">•</span>
                {REASON_TEXT[reason][zh ? 0 : 1]}
              </li>
            ))}
          </ul>
          {skipped.length > 0 && (
            <Typography.Text type="secondary">
              {skipped
                .map(
                  (screen) =>
                    `${screen.name}: ${REASON_TEXT[screen.reason][zh ? 0 : 1]}`,
                )
                .join(' · ')}
            </Typography.Text>
          )}
          <Button type="primary" onClick={retry}>
            {zh ? '重新检查' : 'Check again'}
          </Button>
        </div>
      )}
      {scene?.ready && (
        <TwinViewport
          scene={scene}
          viewPreset={viewPreset}
          resetKey={resetKey}
          zh={zh}
          controlAvailable={controlAvailable}
          controlUnavailableReason={controlUnavailableReason}
          controlScreenIds={controlScreenIds}
          onScreenTap={onScreenTap}
        />
      )}
    </section>
  );
}

function TwinViewport({
  scene,
  viewPreset,
  resetKey,
  zh,
  controlAvailable,
  controlUnavailableReason,
  controlScreenIds,
  onScreenTap,
}: {
  scene: TwinSceneSnapshot;
  viewPreset: TwinViewPreset;
  resetKey: number;
  zh: boolean;
  controlAvailable: boolean;
  controlUnavailableReason?: string;
  controlScreenIds?: ReadonlySet<string>;
  onScreenTap?: (
    screenId: string,
    point: { x: number; y: number },
  ) => Promise<void>;
}) {
  const { message } = App.useApp();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stage, setStage] = useState<TwinStage>();
  const [stageError, setStageError] = useState<string>();
  const [progress, setProgress] = useState<{ loaded: number; total: number }>();
  const [controlEnabled, setControlEnabled] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const shownStage = useRef<TwinStage>();
  const mounted = useRef(true);
  const controlEnabledRef = useRef(controlEnabled);
  controlEnabledRef.current = controlEnabled;
  const actionBusyRef = useRef(actionBusy);
  actionBusyRef.current = actionBusy;
  const controlScreenIdsRef = useRef(controlScreenIds);
  controlScreenIdsRef.current = controlScreenIds;
  const onScreenTapRef = useRef(onScreenTap);
  onScreenTapRef.current = onScreenTap;
  const controlAvailableRef = useRef(controlAvailable);
  controlAvailableRef.current = controlAvailable;
  const tapHandler = useRef<(tap: TwinScreenTap) => void>(() => {});
  const canvases = useMemo(
    () => createScreenCanvases(scene.screens),
    [scene.screens],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!controlEnabled) setActionError(undefined);
  }, [controlEnabled]);
  useEffect(() => {
    setControlEnabled(false);
    setActionError(undefined);
  }, [resetKey]);

  const handleScreenTap = useCallback(
    (tap: TwinScreenTap) => {
      if (
        !controlEnabledRef.current ||
        !controlAvailableRef.current ||
        actionBusyRef.current
      )
        return;
      if (!controlScreenIdsRef.current?.has(tap.screenId)) {
        message.warning(
          zh
            ? '该屏幕尚未完成控制准备'
            : 'This screen is not ready for control',
        );
        return;
      }
      const action = onScreenTapRef.current;
      if (!action) return;
      actionBusyRef.current = true;
      setActionBusy(true);
      setActionError(undefined);
      void action(tap.screenId, tap.point)
        .catch((failure) => {
          const text =
            failure instanceof Error ? failure.message : String(failure);
          if (mounted.current) setActionError(text);
          message.error(text);
        })
        .finally(() => {
          actionBusyRef.current = false;
          if (mounted.current) setActionBusy(false);
        });
    },
    [message, zh],
  );
  useEffect(() => {
    tapHandler.current = handleScreenTap;
  }, [handleScreenTap]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas?.parentElement) return;
    let cancelled = false;
    let mountedStage: TwinStage | undefined;
    mountTwinStage({
      container: canvas.parentElement,
      canvas,
      scene,
      screenCanvases: canvases,
      onProgress: (loaded, total) => {
        if (!cancelled) setProgress({ loaded, total });
      },
      onScreenTap: (tap) => tapHandler.current(tap),
    })
      .then((next) => {
        if (cancelled) return next.dispose();
        mountedStage = next;
        setProgress(undefined);
        setStage(next);
      })
      .catch((failure) => {
        if (!cancelled) {
          setProgress(undefined);
          setStageError(
            failure instanceof Error ? failure.message : String(failure),
          );
        }
      });
    return () => {
      cancelled = true;
      mountedStage?.dispose();
    };
  }, [scene, canvases]);

  const ready = useTwinTelemetry(stage);
  useScreenTextures(scene.screens, canvases, stage);
  useLayoutEffect(() => {
    if (!stage || !ready) return;
    const shown = shownStage.current === stage;
    stage.setViewPreset(viewPreset, shown);
    if (!shown) {
      stage.setActive(true);
      shownStage.current = stage;
    }
  }, [viewPreset, stage, ready]);
  useEffect(() => {
    stage?.setScreenTapEnabled(controlEnabled && controlAvailable);
  }, [controlAvailable, controlEnabled, stage]);

  const controlTitle = controlEnabled
    ? controlAvailable
      ? zh
        ? '退出 3D 屏幕控制'
        : 'Exit 3D screen control'
      : (controlUnavailableReason ??
        (zh ? '3D 屏幕控制当前不可用' : '3D screen control is unavailable'))
    : controlAvailable
      ? zh
        ? '开启 3D 屏幕控制后，点击屏幕位置会驱动机械臂执行点击'
        : 'Enable 3D screen control to tap screen positions with the robot'
      : (controlUnavailableReason ??
        (zh ? '3D 屏幕控制当前不可用' : '3D screen control is unavailable'));

  return (
    <div
      className={`twin-stage${controlEnabled ? ' is-controlling' : ''}`}
      aria-busy={!ready && !stageError}
    >
      <canvas
        ref={canvasRef}
        style={{ visibility: ready ? 'visible' : 'hidden' }}
      />
      {ready && (
        <div className="twin-control">
          <Tooltip title={controlTitle}>
            <span className="twin-control-button-wrap">
              <Button
                size="small"
                type={controlEnabled ? 'primary' : 'default'}
                danger={controlEnabled}
                icon={<MousePointerClick size={15} />}
                aria-pressed={controlEnabled}
                disabled={!controlAvailable && !controlEnabled}
                loading={actionBusy}
                onClick={() => setControlEnabled((value) => !value)}
              >
                {zh
                  ? controlEnabled
                    ? '退出控制'
                    : '3D 控制'
                  : controlEnabled
                    ? 'Exit control'
                    : '3D control'}
              </Button>
            </span>
          </Tooltip>
        </div>
      )}
      {controlEnabled && (
        <div
          className={`twin-control-hint${actionError ? ' is-error' : ''}`}
          role={actionError ? 'alert' : undefined}
        >
          {actionBusy
            ? zh
              ? '正在执行点击…'
              : 'Sending tap…'
            : actionError
              ? zh
                ? `点击失败：${actionError}`
                : `Tap failed: ${actionError}`
              : !controlAvailable
                ? (controlUnavailableReason ??
                  (zh
                    ? '3D 屏幕控制当前不可用'
                    : '3D screen control is unavailable'))
                : zh
                  ? '点击屏幕位置执行点击，拖动仍可旋转视角'
                  : 'Click a screen position to tap; dragging still orbits'}
        </div>
      )}
      {!ready && !stageError && (
        <div className="twin-progress">
          {progress
            ? zh
              ? `加载模型 ${progress.loaded}/${progress.total}`
              : `Loading model ${progress.loaded}/${progress.total}`
            : stage
              ? zh
                ? '正在对齐机械臂姿态…'
                : 'Aligning the arm pose…'
              : zh
                ? '加载模型…'
                : 'Loading model…'}
        </div>
      )}
      {stageError && <div className="twin-progress is-error">{stageError}</div>}
    </div>
  );
}
