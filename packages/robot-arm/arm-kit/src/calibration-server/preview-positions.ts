import { taughtCameraBoundary } from '../application/teaching-constraints.js';
import type {
  AssistedCalibrationInput,
  AssistedCalibrationState,
  CalibrationBoundaryOverlay,
  CalibrationPreviewPositions,
  SideScreenRegion,
  WebPoint,
} from '../assisted-contracts.js';
import { screenContact } from '../calibration/geometry.js';
import { savedCalibrationReference } from '../calibration/reference-position.js';
import type { CameraSession } from '../camera/session.js';
import {
  applyHomography,
  computeHomography,
  destinationCorners,
  quadToArray,
} from '../camera/vision-geometry.js';
import type {
  CalibrationProfile,
  CameraCorrection,
  CameraKeepOut,
  CartesianPose,
  InstallationEnvelope,
  InstallationTeaching,
  ProfileData,
  ScreenPoint,
  ScreenProfile,
  Vector3,
} from '../contracts.js';
import {
  assertScreenMapping,
  calibrationAccepted,
  hasScreenMapping,
} from '../contracts.js';
import { contactPoint } from '../domain.js';
import type { RobotArmRuntime } from '../runtime.js';

type PreviewPoseKind =
  | 'reference'
  | 'safe'
  | 'cameraBoundary'
  | 'cameraBoundaryEnd';
type PreviewPoses = Partial<Record<PreviewPoseKind, CartesianPose>>;

/** The saved or candidate geometry that turns screen pixels into bench mm. */
export interface PreviewFit {
  calibration: CalibrationProfile;
  screen: ScreenProfile;
  offsetMm: Vector3;
}

/** One camera-side half-plane in bench millimetres, before projection. */
export interface PreviewBoundary {
  role?: 'overhead' | 'side';
  cameraId?: string;
  point: ScreenPoint;
  normal: ScreenPoint;
  cameraPositionVerified?: true;
}

/**
 * How far along the boundary line the two image samples sit.
 */
const BOUNDARY_LINE_SAMPLE_MM = 50;
/** How far the allowed-side sample sits from the line; mirrors the overhead. */
const BOUNDARY_ALLOWED_SAMPLE_MM = 20;
/** How far towards the eye-level camera the orientation sample sits. */
const TOWARD_CAMERA_SAMPLE_MM = 30;
/**
 * The most a true graze may foreshorten one page axis. A plane rotation cannot
 * change this ratio, so it only rejects quads that are not a screen at all.
 */
const MAX_AXIS_ANISOTROPY = 40;
/** The screen's x axis has to read as pointing "towards the viewer", i.e. down. */
const TOWARD_CAMERA_RATIO = 0.5;

function unit(vector: ScreenPoint): ScreenPoint | undefined {
  const length = Math.hypot(vector.x, vector.y);
  if (!Number.isFinite(length) || length < 1e-9) return;
  return { x: vector.x / length, y: vector.y / length };
}

function meanPoint(points: readonly WebPoint[]): WebPoint {
  return {
    x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
    y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
  };
}

/** Twice the signed area, so two orders can be compared without normalizing. */
function winding(points: readonly WebPoint[]): number {
  let area = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    area += current.x * next.y - next.x * current.y;
  }
  return area;
}

/** The four screen corners on the bench, in the page's own corner order. */
function benchCorners(
  fit: PreviewFit,
  rotation: CameraCorrection['rotation'],
): Vector3[] {
  const { calibration, screen } = fit;
  assertScreenMapping(screen);
  const corners = destinationCorners(
    screen.pixelWidth,
    screen.pixelHeight,
    rotation,
  );
  const flat = { ...calibration, surface: undefined };
  return corners.map((point) => screenContact(flat, screen, point));
}

/**
 * A projector for one plane homography. Points beyond the perspective horizon
 * do not belong to the visible plane; `reference` fixes which side that is.
 */
function planeProjector(
  homography: number[],
  reference: WebPoint,
): (point: WebPoint) => WebPoint | undefined {
  const denominator = (point: WebPoint) =>
    homography[6] * point.x + homography[7] * point.y + homography[8];
  const base = denominator(reference);
  return (point) => {
    const w = denominator(point);
    if (!Number.isFinite(w) || Math.abs(w) < 1e-12 || w * base <= 0) return;
    const pixel = applyHomography(homography, point);
    if (!Number.isFinite(pixel.x) || !Number.isFinite(pixel.y)) return;
    return pixel;
  };
}

/** Pixel length of one millimetre along each page axis at `point`. */
function axisScales(
  homography: number[],
  point: WebPoint,
  axes: { x: ScreenPoint; y: ScreenPoint },
) {
  const project = planeProjector(homography, point);
  const origin = project(point);
  const alongX = project({
    x: point.x + axes.x.x,
    y: point.y + axes.x.y,
  });
  const alongY = project({
    x: point.x + axes.y.x,
    y: point.y + axes.y.y,
  });
  if (!origin || !alongX || !alongY) return;
  const x = Math.hypot(alongX.x - origin.x, alongX.y - origin.y);
  const y = Math.hypot(alongY.x - origin.x, alongY.y - origin.y);
  if (!(x > 1e-9) || !(y > 1e-9)) return;
  return { x, y, anisotropy: Math.max(x, y) / Math.min(x, y) };
}

/**
 * Project one camera-side half-plane into a view whose screen quad is already
 * paired with the bench corners.
 */
export function projectBoundary(
  homography: number[],
  boundary: PreviewBoundary,
  reference: WebPoint,
  estimated: boolean,
): CalibrationBoundaryOverlay | undefined {
  const direction = unit({ x: -boundary.normal.y, y: boundary.normal.x });
  if (!direction) return;
  const project = planeProjector(homography, reference);
  const alongLine = (distance: number) =>
    project({
      x: boundary.point.x + distance * direction.x,
      y: boundary.point.y + distance * direction.y,
    });
  const start = alongLine(BOUNDARY_LINE_SAMPLE_MM);
  const end = alongLine(-BOUNDARY_LINE_SAMPLE_MM);
  const allowed = project({
    x: boundary.point.x - BOUNDARY_ALLOWED_SAMPLE_MM * boundary.normal.x,
    y: boundary.point.y - BOUNDARY_ALLOWED_SAMPLE_MM * boundary.normal.y,
  });
  if (!start || !end || !allowed) return;
  const length = Math.hypot(end.x - start.x, end.y - start.y);
  if (!(length > 1)) return;
  // A sample sitting on its own line cannot say which side is allowed.
  const offset =
    Math.abs(
      (end.x - start.x) * (allowed.y - start.y) -
        (end.y - start.y) * (allowed.x - start.x),
    ) / length;
  if (offset < 0.5) return;
  return {
    ...(boundary.cameraId ? { cameraId: boundary.cameraId } : {}),
    ...(boundary.role ? { role: boundary.role } : {}),
    start,
    end,
    allowed,
    ...(estimated && { estimated: true }),
    ...(boundary.cameraPositionVerified && { cameraPositionVerified: true }),
  };
}

/**
 * Project onto the overhead camera. The corrected screen quad is the plane
 * reference, so the screen's own corners fix the homography.
 */
export function projectPreviewPositions(
  correction: CameraCorrection,
  poses: PreviewPoses,
  fit?: PreviewFit,
  boundaries: readonly PreviewBoundary[] = [],
): CalibrationPreviewPositions | undefined {
  if (
    !poses.reference &&
    !poses.safe &&
    !poses.cameraBoundary &&
    !boundaries.length
  )
    return;
  try {
    const raw = quadToArray(correction.points);
    if (!fit) {
      if (!poses.reference) return;
      // Before sampling, the teaching prompt places the tip above the centre.
      const h = computeHomography(destinationCorners(2, 2, 0), raw);
      return { reference: applyHomography(h, { x: 0.5, y: 0.5 }) };
    }
    const { calibration, screen, offsetMm } = fit;
    if (!hasScreenMapping(screen)) return;
    const bench = benchCorners(fit, correction.rotation);
    const h = computeHomography(bench, raw);
    const project = planeProjector(h, bench[0]);
    const point = (pose?: CartesianPose) =>
      pose && project(contactPoint(pose, offsetMm));
    const overlays = boundaries.flatMap((boundary) => {
      const overlay = projectBoundary(h, boundary, bench[0], false);
      return overlay ? [overlay] : [];
    });
    const primary = overlays.find(({ role }) => role !== 'side');
    // Readers from before the two-camera strip still expect the taught A/B
    // points to carry the legacy line, not the synthetic samples.
    const taughtStart = point(poses.cameraBoundary);
    const taughtEnd = point(poses.cameraBoundaryEnd);
    const start = taughtStart ?? primary?.start;
    const end = taughtEnd ?? primary?.end;
    return {
      reference: point(poses.reference),
      safe: point(poses.safe),
      cameraBoundary: taughtStart,
      cameraBoundaryEnd: taughtEnd,
      cameraBoundaryLine:
        start && end && primary?.allowed
          ? { start, end, allowed: primary.allowed }
          : undefined,
      ...(overlays.length && { boundaries: overlays }),
    };
  } catch {
    // Singular or incomplete geometry cannot locate a marker in this view.
    return undefined;
  }
}

/**
 * Project the camera-side boundaries onto the eye-level camera. This frame has
 * no saved screen quad: the associated visible region stands in for it, and the
 * corner assignment is recovered from the teaching and the camera's side of it.
 */
export function sidePreviewPositions(
  region: SideScreenRegion,
  boundaries: readonly PreviewBoundary[],
  fit?: PreviewFit,
): CalibrationPreviewPositions | undefined {
  if (!fit || !boundaries.length) return;
  const { calibration, screen } = fit;
  if (!hasScreenMapping(screen)) return;
  const quad: WebPoint[] =
    region.quad?.length === 4
      ? region.quad.map(({ x, y }) => ({ x, y }))
      : [
          { x: region.left, y: region.top },
          { x: region.right, y: region.top },
          { x: region.right, y: region.bottom },
          { x: region.left, y: region.bottom },
        ];
  if (
    quad.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y)) ||
    !(region.right > region.left) ||
    !(region.bottom > region.top)
  )
    return;
  const estimated = !(region.quad?.length === 4);
  try {
    const bench = benchCorners(fit, 0);
    const centre = meanPoint(bench);
    /*
     * The camera sees the screen's front, so the true corner correspondence
     * preserves the winding. When the bench axes and the image axes disagree on
     * which way that is, reversing the observed order turns the correspondence
     * back into a cyclic shift.
     */
    const benchWinding = winding(bench);
    const imageWinding = winding(quad);
    if (!benchWinding || !imageWinding) return;
    const ordered =
      benchWinding * imageWinding < 0 ? [...quad].reverse() : quad;
    const along = (from: WebPoint, to: WebPoint) =>
      unit({ x: to.x - from.x, y: to.y - from.y });
    const pageX = along(bench[0], bench[1]);
    const pageY = along(bench[0], bench[3]);
    if (!pageX || !pageY) return;
    /*
     * The eye-level camera stands at the +x end of the calibrated screen, so
     * the screen's x axis runs away from the viewer and must be the more
     * foreshortened one; and it points at the camera, so it has to read as
     * "towards the viewer", i.e. down. Together they pick one assignment: a
     * quarter turn swaps which axis is compressed, a half turn flips the sign.
     * Anything that leaves more than one standing is not worth drawing.
     */
    const toward = unit({ x: calibration.xAxis.x, y: calibration.xAxis.y });
    if (!toward) return;
    const sample = (homography: number[]) => {
      const project = planeProjector(homography, centre);
      const origin = project(centre);
      const ahead = project({
        x: centre.x + TOWARD_CAMERA_SAMPLE_MM * toward.x,
        y: centre.y + TOWARD_CAMERA_SAMPLE_MM * toward.y,
      });
      if (!origin || !ahead) return;
      const dx = ahead.x - origin.x;
      const dy = ahead.y - origin.y;
      const length = Math.hypot(dx, dy);
      if (!(length > 1e-6)) return;
      return dy / length;
    };
    const candidates = [0, 1, 2, 3].flatMap((shift) => {
      const image = ordered.map((_, index) => ordered[(index + shift) % 4]);
      const h = computeHomography(bench, image);
      const scales = axisScales(h, centre, { x: pageX, y: pageY });
      if (!scales || scales.anisotropy > MAX_AXIS_ANISOTROPY) return [];
      // The x axis is the depth axis: it cannot be the less compressed one.
      if (scales.x >= scales.y) return [];
      const facing = sample(h);
      if (facing === undefined || facing < TOWARD_CAMERA_RATIO) return [];
      return [{ h }];
    });
    if (candidates.length !== 1) return;
    const h = candidates[0].h;
    const overlays = boundaries.flatMap((boundary) => {
      const overlay = projectBoundary(h, boundary, centre, estimated);
      return overlay ? [overlay] : [];
    });
    return overlays.length ? { boundaries: overlays } : undefined;
  } catch {
    // An unusable association region cannot place the boundary in this view.
    return undefined;
  }
}

/**
 * Every camera-side half-plane this view should draw, overhead side first.
 * Roles come from the camera each boundary names; a boundary without one is
 * the legacy primary boundary.
 */
function previewBoundaries(
  keepOuts: readonly CameraKeepOut[],
  overheadCameraId: string,
): PreviewBoundary[] {
  const overhead: PreviewBoundary[] = [];
  const other: PreviewBoundary[] = [];
  for (const keepOut of keepOuts) {
    const role =
      keepOut.cameraId === overheadCameraId || !keepOut.cameraId
        ? ('overhead' as const)
        : ('side' as const);
    (role === 'overhead' ? overhead : other).push({
      role,
      ...(keepOut.cameraId ? { cameraId: keepOut.cameraId } : {}),
      point: keepOut.point,
      normal: keepOut.normal,
      ...(keepOut.source === 'derived-camera-position' && {
        cameraPositionVerified: true,
      }),
    });
  }
  return [...overhead, ...other];
}

function probeOverheadBoundaries(
  correction: CameraCorrection,
  envelope: InstallationEnvelope,
  overheadCameraId: string,
): CalibrationBoundaryOverlay[] {
  const overhead =
    envelope.cameras.find((camera) => camera.cameraId === overheadCameraId) ??
    envelope.cameras.find(
      (camera) =>
        camera.role === 'overhead' && camera.cameraId === envelope.cameraId,
    );
  const homography = overhead?.probeHomography;
  const reference = overhead?.probeReference;
  const { sourceWidth, sourceHeight } = correction;
  if (
    !homography ||
    homography.length !== 9 ||
    !homography.every(Number.isFinite) ||
    !reference ||
    ![reference.x, reference.y].every(Number.isFinite) ||
    ![sourceWidth, sourceHeight].every(
      (size) => Number.isFinite(size) && size > 0,
    )
  )
    return [];
  // The stored fit reports 0鈥?000 in each axis. The preview draws raw pixels.
  const h = [
    ...homography.slice(0, 3).map((value) => (value * sourceWidth) / 1000),
    ...homography.slice(3, 6).map((value) => (value * sourceHeight) / 1000),
    ...homography.slice(6),
  ];
  return previewBoundaries(envelope.boundaries, overheadCameraId).flatMap(
    (boundary) => {
      const overlay = projectBoundary(h, boundary, reference, true);
      return overlay ? [overlay] : [];
    },
  );
}

/** The half-planes a teaching protects; older teachings carry only one. */
function teachingBoundaries(
  teaching: InstallationTeaching,
  overheadCameraId: string,
): PreviewBoundary[] {
  return previewBoundaries(
    teaching.cameraKeepOuts?.length
      ? teaching.cameraKeepOuts
      : teaching.cameraBoundary
        ? [{ ...teaching.cameraBoundary, source: 'taught' }]
        : [],
    overheadCameraId,
  );
}

export function calibrationPreviewPositions(
  runtime: RobotArmRuntime,
  camera: CameraSession,
  deviceId: string,
  options: {
    selection?: AssistedCalibrationInput;
    session?: AssistedCalibrationState | null;
    teachingView?: boolean;
    /** Already-read profile data, so a list of screens does not clone it per screen. */
    profiles?: ProfileData;
    /** Project onto the eye-level frame described by this association region. */
    side?: SideScreenRegion & { cameraId: string };
  } = {},
): CalibrationPreviewPositions | undefined {
  const correction = camera.getCorrection();
  if (!correction || camera.getPerspectiveValidity()?.state === 'invalid')
    return;
  const store = runtime.profileStore;
  const binding = store.deviceBinding(deviceId);
  const setup =
    options.selection ?? store.calibrationSetup(deviceId) ?? binding;
  if (!setup || setup.cameraId !== camera.camera.id) return;
  const robot = store.getRobot(setup.robotProfileId);
  if (
    robot.connectionIdentity !== runtime.connectionIdentity ||
    robot.adapterId !== runtime.id
  )
    return;
  const tool = store.getTool(setup.toolProfileId);
  const session = options.session;
  const active =
    !options.teachingView &&
    session?.mapping &&
    !['interrupted', 'cancelled', 'completed'].includes(session.stage) &&
    camera.isBindingCurrent(session.mapping.vision)
      ? session
      : undefined;
  const draftBoundary = (
    reference?: CartesianPose,
    start?: CartesianPose,
    end?: CartesianPose,
  ): PreviewBoundary[] => {
    if (!reference || !start || !end) return [];
    try {
      const boundary = taughtCameraBoundary(reference, start, end, tool);
      return [
        {
          role: 'overhead',
          point: boundary.point,
          normal: boundary.normal,
        },
      ];
    } catch {
      // An incomplete or invalid draft cannot describe an allowed side.
      return [];
    }
  };
  const candidate = active?.calibration?.candidate;
  const saved =
    binding && camera.isBindingCurrent(binding.vision)
      ? store.getCalibration(binding.calibrationProfileId)
      : undefined;
  const parkingConfirmed = calibrationAccepted(saved);
  const accepted = calibrationAccepted(saved, saved?.pendingParkingBatchId)
    ? saved
    : undefined;
  const savedTeaching = store.installationTeaching(setup);
  const teaching = savedTeaching?.invalidatedReason ? undefined : savedTeaching;
  // A measured envelope supersedes teaching for this camera installation.
  const envelope = store.installationEnvelope({
    robotProfileId: setup.robotProfileId,
    toolProfileId: setup.toolProfileId,
    cameraId: setup.cameraId,
  });
  const requiresLensFit =
    envelope &&
    (envelope.previewBoundariesWhileRefining !== undefined ||
      ((envelope.screenIds?.length ?? 0) > 1 &&
        envelope.cameras.some(({ role }) => role === 'side')));
  const displayBoundaries =
    envelope?.previewBoundariesWhileRefining ??
    (envelope?.fidelity === 'calibrated' ? envelope.boundaries : []);
  const verifiedBoundaries = displayBoundaries.filter(
    ({ source }) => source === 'derived-camera-position',
  );
  const envelopeBoundaries = envelope
    ? previewBoundaries(
        requiresLensFit ? verifiedBoundaries : displayBoundaries,
        camera.camera.id,
      )
    : undefined;
  const fitFor = (
    profile: CalibrationProfile | undefined,
  ): PreviewFit | undefined => {
    const target = profile && store.getScreen(profile.screenProfileId);
    if (
      profile &&
      target &&
      profile.geometryStatus === 'valid' &&
      profile.robotProfileId === robot.id &&
      profile.toolProfileId === tool.id &&
      profile.robotGeometryRevision === robot.geometryRevision &&
      profile.toolGeometryRevision === tool.geometryRevision &&
      target.geometryRevision === profile.screenGeometryRevision
    )
      return { calibration: profile, screen: target, offsetMm: tool.offsetMm };
  };
  const fit = fitFor(candidate ?? accepted);
  const verifiedBoundaryPreviewKey = verifiedBoundaries.length
    ? envelope?.fingerprint
    : undefined;
  const positions = (
    poses: PreviewPoses,
    boundaries: PreviewBoundary[],
  ): CalibrationPreviewPositions | undefined => {
    if (options.side) {
      // The visibility rectangle has no matching screen corners. The probe
      // homography maps a different height, so neither can place this limit
      // on the screen seen by the eye-level camera.
      if (envelope) return;
      return sidePreviewPositions(options.side, boundaries, fit);
    }
    const useSavedProjection = verifiedBoundaryPreviewKey && candidate;
    const projected = projectPreviewPositions(
      correction,
      requiresLensFit
        ? { reference: poses.reference, safe: poses.safe }
        : poses,
      fit,
      useSavedProjection ? [] : boundaries,
    );
    const verifiedProjection = useSavedProjection
      ? projectPreviewPositions(correction, {}, fitFor(accepted), boundaries)
      : projected;
    const preview = verifiedBoundaryPreviewKey
      ? {
          ...projected,
          verifiedBoundaryPreviewKey,
          cameraBoundaryLine: verifiedProjection?.cameraBoundaryLine,
          boundaries: verifiedProjection?.boundaries,
        }
      : projected;
    if (requiresLensFit) {
      if (preview?.boundaries?.length) return preview;
      // The probe envelope already measures both camera-side limits. Show them
      // while the refined lens fit is pending instead of hiding every boundary.
      const probeOverlays =
        envelope?.fidelity === 'probe'
          ? probeOverheadBoundaries(correction, envelope, camera.camera.id)
          : [];
      const probePrimary = probeOverlays[0];
      if (probePrimary) {
        const { start, end, allowed } = probePrimary;
        return {
          ...preview,
          boundaries: probeOverlays,
          cameraBoundaryLine: { start, end, allowed },
        };
      }
      return { ...preview, boundaryPreviewDeferred: true };
    }
    if (envelope?.fidelity !== 'probe' || verifiedBoundaryPreviewKey)
      return preview;
    const overlays = probeOverheadBoundaries(
      correction,
      envelope,
      camera.camera.id,
    );
    const primary = overlays[0];
    if (!primary) return projected;
    const { start, end, allowed } = primary;
    return {
      ...projected,
      boundaries: overlays,
      cameraBoundaryLine: { start, end, allowed },
    };
  };
  const overheadCameraId = camera.camera.id;
  // A candidate can temporarily hold the starting pose as its observation pose.
  // Only safePosition confirms that a parking pose has actually been recorded.
  if (active) {
    const boundaries =
      envelopeBoundaries ??
      (teaching && active.teachingId === teaching.id
        ? teachingBoundaries(teaching, overheadCameraId)
        : draftBoundary(
            active.referencePosition,
            active.cameraBoundaryPosition,
            active.cameraBoundaryEndPosition,
          ));
    const poses = {
      reference: active.referencePosition,
      safe: active.safePosition,
      cameraBoundary: active.cameraBoundaryPosition,
      cameraBoundaryEnd: active.cameraBoundaryEndPosition,
    };
    return positions(poses, boundaries);
  }
  const draft = options.teachingView
    ? runtime.installationTeachingDraft({ ...setup, screenProfileId: deviceId })
    : undefined;
  // The eye-level view only draws boundaries, so it never needs the saved
  // reference lookup that clones the profile list.
  let reference = draft?.poses.reference;
  if (!reference && !options.side && (fit || teaching)) {
    reference = savedCalibrationReference(
      () => options.profiles ?? store.list(),
      deviceId,
      setup.cameraId,
      fit?.calibration.id,
      teaching,
    )?.pose;
  }
  const safe = parkingConfirmed ? fit?.calibration.observationPose : undefined;
  // A fresh teaching draft clears its previous boundary when the reference is re-recorded.
  const cameraBoundary = draft
    ? draft.poses.cameraBoundary
    : teaching?.poses.cameraBoundary;
  const cameraBoundaryEnd = draft
    ? draft.poses.cameraBoundaryEnd
    : teaching?.poses.cameraBoundaryEnd;
  const boundaries =
    envelopeBoundaries ??
    (draft
      ? draftBoundary(draft.poses.reference, cameraBoundary, cameraBoundaryEnd)
      : teaching
        ? teachingBoundaries(teaching, overheadCameraId)
        : []);
  return positions(
    { reference, safe, cameraBoundary, cameraBoundaryEnd },
    boundaries,
  );
}
