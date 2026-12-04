import type {
  CalibrationBoundaryOverlay,
  CalibrationPreviewPositions,
} from '@midscene/robotics-shared/assisted-contracts';
import type { CameraCorrection } from '@midscene/robotics-shared/contracts';
import { useLayoutEffect, useRef, useState } from 'react';
import { t, useLanguage } from '../../i18n';

const markers = [
  {
    kind: 'reference',
    label: 'Calibration Reference Position',
    color: '#58d9ff',
  },
  { kind: 'safe', label: 'Safe Parking Position', color: '#ffcc66' },
] as const;
const boundaryColor = '#eab0ff';
const geometryPreviewColor = '#9ddbe2';

type BoundaryPoint = { x: number; y: number };
type ImageLine = Pick<CalibrationBoundaryOverlay, 'start' | 'end' | 'allowed'>;

interface ForbiddenOverlay {
  crossings: BoundaryPoint[];
  forbidden: BoundaryPoint[];
  isForbidden: (point: BoundaryPoint) => boolean;
}

function allowedSide(line: ImageLine) {
  const { start, end, allowed } = line;
  if (
    ![start, end, allowed].every(
      (point) => Number.isFinite(point.x) && Number.isFinite(point.y),
    )
  )
    return;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const side = (p: { x: number; y: number }) =>
    dx * (p.y - start.y) - dy * (p.x - start.x);
  const sign = Math.sign(side(allowed));
  if (!sign) return;
  return (point: BoundaryPoint) => sign * side(point);
}

function clipPolygon(
  vertices: BoundaryPoint[],
  side: (point: BoundaryPoint) => number,
) {
  const crossings: BoundaryPoint[] = [];
  const points = vertices.flatMap((p, index) => {
    const q = vertices[(index + 1) % vertices.length];
    const a = side(p);
    const b = side(q);
    const polygon = a >= 0 ? [p] : [];
    if (a >= 0 !== b >= 0) {
      const fraction = a / (a - b);
      const hit = {
        x: p.x + (q.x - p.x) * fraction,
        y: p.y + (q.y - p.y) * fraction,
      };
      crossings.push(hit);
      polygon.push(hit);
    }
    return polygon;
  });
  return { crossings, points };
}

function boundaryOverlay(
  line: ImageLine,
  frame: BoundaryPoint[],
  visible?: (point: BoundaryPoint) => number,
): ForbiddenOverlay | undefined {
  const side = allowedSide(line);
  if (!side || frame.length < 3) return;
  const { crossings, points } = clipPolygon(frame, (point) => -side(point));
  return {
    crossings,
    forbidden: points,
    isForbidden: (point) => (!visible || visible(point) > 0) && side(point) < 0,
  };
}

/**
 * Every camera-side half-plane this view can draw. The single line field stays
 * readable for payloads recorded before the two-camera strip existed.
 */
export function previewBoundaries(
  positions?: CalibrationPreviewPositions,
): CalibrationBoundaryOverlay[] {
  if (positions?.boundaries?.length) return positions.boundaries;
  const legacy = positions?.cameraBoundaryLine;
  return legacy ? [{ ...legacy, role: 'overhead' }] : [];
}

function boundaryName(line: CalibrationBoundaryOverlay, nameCamera: boolean) {
  if (line.geometryPreview) {
    const label =
      line.role === 'side'
        ? t('Boundary preview · eye-level camera')
        : t('Boundary preview · overhead camera');
    return line.marginMm === undefined
      ? label
      : t('{0} · {1} mm from screens', [label, line.marginMm.toFixed(1)]);
  }
  if (!nameCamera || !line.role) return t('Camera-side Boundary');
  return line.role === 'side'
    ? t('Camera-side Boundary · eye-level camera')
    : t('Camera-side Boundary · overhead camera');
}

/** Label anchor inside the frame; outside lines pin to the nearest edge. */
function boundaryLabelAnchor(
  line: CalibrationBoundaryOverlay,
  crossings: readonly BoundaryPoint[],
  width: number,
  height: number,
  unit: number,
) {
  const padX = 6 * unit;
  const padY = 12 * unit;
  const clamp = (point: BoundaryPoint): BoundaryPoint => ({
    x: Math.min(width - padX, Math.max(padX, point.x)),
    y: Math.min(height - padY, Math.max(padY, point.y)),
  });
  const dx = line.end.x - line.start.x;
  const dy = line.end.y - line.start.y;
  const length = Math.hypot(dx, dy) || 1;
  const sign =
    Math.sign(
      dx * (line.allowed.y - line.start.y) -
        dy * (line.allowed.x - line.start.x),
    ) || 1;
  // Unit normal pointing at the allowed side, so the text clears the dashes.
  const nx = (-dy / length) * sign;
  const ny = (dx / length) * sign;
  if (crossings.length === 2) {
    // A quarter of the way in from the top-left crossing keeps the label off
    // the screens, which sit in the middle of both previews.
    const [from, to] =
      crossings[0].x + crossings[0].y <= crossings[1].x + crossings[1].y
        ? [crossings[0], crossings[1]]
        : [crossings[1], crossings[0]];
    const along = {
      x: from.x + (to.x - from.x) * 0.25,
      y: from.y + (to.y - from.y) * 0.25,
    };
    return {
      ...clamp({
        x: along.x + nx * 16 * unit,
        y: along.y + ny * 16 * unit,
      }),
      outside: false,
    };
  }
  const centre = { x: width / 2, y: height / 2 };
  const along =
    ((centre.x - line.start.x) * dx + (centre.y - line.start.y) * dy) /
    (length * length);
  const nearest = {
    x: line.start.x + dx * along,
    y: line.start.y + dy * along,
  };
  return {
    ...clamp({
      x: nearest.x + nx * 16 * unit,
      y: nearest.y + ny * 16 * unit,
    }),
    outside: true,
  };
}

export function CalibrationPositionMarkers({
  correction,
  positions,
  screenCorners,
  view = 'overhead',
}: {
  correction: CameraCorrection;
  positions?: CalibrationPreviewPositions;
  screenCorners?: readonly { x: number; y: number }[];
  /**
   * The eye-level frame draws boundaries only: the other points sit at heights
   * this camera sees sideways, so their flat projection would mislead.
   */
  view?: 'overhead' | 'eye-level';
}) {
  useLanguage();
  const { sourceWidth: width, sourceHeight: height } = correction;
  const layer = useRef<SVGSVGElement>(null);
  const [pixelSize, setPixelSize] = useState<number>();
  const lines = previewBoundaries(positions);
  const frame = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
  const visibility =
    positions?.visiblePlane && allowedSide(positions.visiblePlane);
  const visibleFrame = visibility
    ? clipPolygon(frame, visibility).points
    : frame;
  const drawn = lines.flatMap((line) => {
    const overlay = boundaryOverlay(line, visibleFrame, visibility);
    return overlay ? [{ line, overlay }] : [];
  });
  const located: {
    kind: (typeof markers)[number]['kind'];
    label: string;
    color: string;
    point: BoundaryPoint;
    outside: boolean;
  }[] =
    view === 'eye-level'
      ? []
      : markers.flatMap((marker) => {
          const point = positions?.[marker.kind];
          if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
            return [];
          const outside =
            point.x < 0 || point.x >= width || point.y < 0 || point.y >= height;
          return [{ ...marker, label: marker.label, point, outside }];
        });
  const visible = Boolean(width && height && (located.length || drawn.length));
  useLayoutEffect(() => {
    const element = layer.current;
    if (!element) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      const scale = Math.min(box.width / width, box.height / height);
      if (scale > 0) setPixelSize(1 / scale);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible, width, height]);
  if (!visible) return null;
  const unit = pixelSize ?? Math.min(width, height) / 300;
  // Only the overhead frame shows the real screen corners, so only it can mark
  // a corner that pokes into a forbidden side.
  const forbiddenCorners =
    view === 'overhead'
      ? (screenCorners ?? Object.values(correction.points)).filter((point) =>
          drawn.some(
            ({ line, overlay }) =>
              !line.geometryPreview &&
              !line.estimated &&
              overlay.isForbidden(point),
          ),
        )
      : [];
  return (
    <svg
      ref={layer}
      className="calibration-position-markers"
      data-view={view}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={t('Calibration positions')}
    >
      {drawn.map(({ line, overlay }, index) => (
        <g
          key={`boundary-${index}`}
          aria-label={
            line.geometryPreview
              ? boundaryName(line, true)
              : t('Forbidden side')
          }
        >
          {!line.geometryPreview && overlay.forbidden.length >= 3 && (
            <polygon
              points={overlay.forbidden.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="#ff4d4f"
              fillOpacity={view === 'eye-level' ? '0.08' : '0.16'}
            />
          )}
          {overlay.crossings.length === 2 && (
            <line
              x1={overlay.crossings[0].x}
              y1={overlay.crossings[0].y}
              x2={overlay.crossings[1].x}
              y2={overlay.crossings[1].y}
              stroke={
                line.geometryPreview ? geometryPreviewColor : boundaryColor
              }
              strokeWidth={2 * unit}
              strokeDasharray={`${(line.geometryPreview ? 2 : 6) * unit} ${4 * unit}`}
            />
          )}
        </g>
      ))}
      {forbiddenCorners.length > 0 && (
        <g aria-label={t('Forbidden side')}>
          {forbiddenCorners.map((point) => (
            <circle
              key={`${point.x},${point.y}`}
              cx={point.x}
              cy={point.y}
              r={4 * unit}
              fill="#ff4d4f"
              stroke="#fff"
              strokeWidth={unit}
            />
          ))}
        </g>
      )}
      {located.map(({ kind, label, color, point: p, outside }) => {
        const safe = kind === 'safe';
        const point = p;
        const labelOnly = outside;
        const right = labelOnly || point.x > width / 2;
        const labelX = labelOnly
          ? width - 6 * unit
          : point.x + (right ? -8 : 8) * unit;
        const labelY = labelOnly
          ? safe
            ? height - 7 * unit
            : 15 * unit
          : Math.min(
              height - 4 * unit,
              Math.max(13 * unit, point.y + (safe ? 12 : -6) * unit),
            );
        return (
          <g key={kind} data-position={kind}>
            {!labelOnly && (
              <g
                transform={`translate(${point.x} ${point.y}) scale(${unit})`}
                fill={color}
                stroke="#152333"
                strokeWidth="1.5"
              >
                {safe ? <path d="M0 -6L6 0 0 6 -6 0Z" /> : <circle r="5" />}
                <circle r="1.5" fill="#152333" stroke="none" />
              </g>
            )}
            <text
              x={labelX}
              y={labelY}
              textAnchor={right ? 'end' : 'start'}
              fill={color}
              stroke="#152333"
              strokeWidth={3 * unit}
              strokeLinejoin="round"
              paintOrder="stroke"
              fontSize={12 * unit}
              fontWeight="600"
            >
              {outside ? t('{0} · outside frame', [t(label)]) : t(label)}
            </text>
          </g>
        );
      })}
      {drawn.map(({ line, overlay }, index) => {
        if (
          view !== 'eye-level' &&
          line.role === 'overhead' &&
          !line.geometryPreview &&
          !line.estimated &&
          !line.cameraPositionVerified
        )
          return null;
        const anchor = boundaryLabelAnchor(
          line,
          overlay.crossings,
          width,
          height,
          unit,
        );
        const name = boundaryName(
          line,
          view === 'eye-level' ||
            drawn.length > 1 ||
            line.cameraPositionVerified === true,
        );
        const estimated =
          !line.geometryPreview && line.estimated === true && !anchor.outside;
        const label = anchor.outside
          ? t('{0} · outside frame', [name])
          : estimated
            ? t('{0} · estimated', [name])
            : name;
        const right = anchor.x > width / 2;
        return (
          <text
            key={`boundary-label-${index}`}
            x={anchor.x + (right ? -4 : 4) * unit}
            y={anchor.y}
            textAnchor={right ? 'end' : 'start'}
            fill={line.geometryPreview ? geometryPreviewColor : boundaryColor}
            stroke="#152333"
            strokeWidth={3 * unit}
            strokeLinejoin="round"
            paintOrder="stroke"
            fontSize={12 * unit}
            fontWeight="600"
          >
            {label}
          </text>
        );
      })}
    </svg>
  );
}
