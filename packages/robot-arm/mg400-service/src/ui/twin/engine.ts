import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {
  TwinCameraSnapshot,
  TwinSceneSnapshot,
  TwinScreenSnapshot,
} from '../../server/twin-types.js';
import { screenTapPoint } from './screen-tap';

const DEG = Math.PI / 180;
const DEFAULT_FOV = 34;
const OVERVIEW_FILL = 0.9;
const TAP_MOVE_TOLERANCE_PX = 5;

/** Base millimetres, Z-up → three.js metres, Y-up. */
function toWorld(point: { x: number; y: number; z: number }) {
  return new THREE.Vector3(point.x / 1000, point.z / 1000, -point.y / 1000);
}

/** Same rotation as toWorld, for a direction rather than a point. */
function toWorldDirection(direction: THREE.Vector3) {
  return new THREE.Vector3(direction.x, direction.z, -direction.y).normalize();
}

function screenCenter(screen: TwinScreenSnapshot) {
  return toWorld({
    x:
      screen.originMm.x +
      screen.xAxis.x * (screen.physicalWidthMm / 2) +
      screen.yAxis.x * (screen.physicalHeightMm / 2),
    y:
      screen.originMm.y +
      screen.xAxis.y * (screen.physicalWidthMm / 2) +
      screen.yAxis.y * (screen.physicalHeightMm / 2),
    z:
      screen.originMm.z +
      screen.xAxis.z * (screen.physicalWidthMm / 2) +
      screen.yAxis.z * (screen.physicalHeightMm / 2),
  });
}

/** Display frame: +Y is screen-up and +Z points at the robot. */
function screenMatrix(screen: TwinScreenSnapshot) {
  const x = toWorld(screen.xAxis).normalize();
  const y = toWorld(screen.yAxis).normalize().negate();
  const z = toWorld(screen.inward).normalize().negate();
  const center = screenCenter(screen);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(center);
}

function roundedRect(width: number, height: number, radius: number) {
  const shape = new THREE.Shape();
  const x = -width / 2;
  const y = -height / 2;
  const r = Math.min(radius, width / 2, height / 2);
  shape.moveTo(x + r, y);
  shape.lineTo(x + width - r, y);
  shape.absarc(x + width - r, y + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(x + width, y + height - r);
  shape.absarc(x + width - r, y + height - r, r, 0, Math.PI / 2, false);
  shape.lineTo(x + r, y + height);
  shape.absarc(x + r, y + height - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(x, y + r);
  shape.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return shape;
}

function hullMaterial(resolution: THREE.Vector2) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color() },
      uWidth: { value: 1.5 },
      uResolution: { value: resolution },
    },
    vertexShader: `
      uniform float uWidth;
      uniform vec2 uResolution;
      void main() {
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        vec3 viewNormal = normalize(normalMatrix * normal);
        float len = length(viewNormal.xy);
        if (len > 0.18) clip.xy += (viewNormal.xy / len) * uWidth * clip.w * 2.0 / uResolution;
        gl_Position = clip;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      void main() {
        gl_FragColor = vec4(uColor, 0.82);
        #include <colorspace_fragment>
      }
    `,
  });
}

export interface TwinScreenTap {
  screenId: string;
  /** Page pixel coordinates used by the screen action contract. */
  point: { x: number; y: number };
}

export interface TwinStageOptions {
  container: HTMLElement;
  canvas: HTMLCanvasElement;
  scene: TwinSceneSnapshot;
  screenCanvases: Record<string, HTMLCanvasElement>;
  onProgress?: (loaded: number, total: number) => void;
  onScreenTap?: (tap: TwinScreenTap) => void;
}

export type TwinViewPreset =
  | 'default'
  | 'overhead-camera'
  | 'eye-level-camera'
  | 'screen';

export interface TwinStage {
  setJoints: (values: number[]) => void;
  /** Align the modeled flange with a stationary controller measurement. */
  alignToPose: (positionMm: { x: number; y: number; z: number }) => boolean;
  setViewPreset: (preset: TwinViewPreset, animate?: boolean) => void;
  setScreenTapEnabled: (enabled: boolean) => void;
  markScreenTexture: (id: string) => void;
  setActive: (active: boolean) => void;
  resetView: () => void;
  dispose: () => void;
}

export async function mountTwinStage(
  options: TwinStageOptions,
): Promise<TwinStage> {
  const { container, canvas, scene: snapshot, screenCanvases } = options;
  if (!snapshot.robot) throw new Error('Robot visual model is unavailable');
  const { visual, visualTipOffsetMm } = snapshot.robot;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  const themedColors: [THREE.Color, string][] = [];
  function applyTheme() {
    const style = getComputedStyle(container);
    renderer.setClearColor(style.getPropertyValue('--twin-bg').trim(), 1);
    for (const [color, token] of themedColors) {
      color.setStyle(style.getPropertyValue(token).trim());
    }
  }

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = pmrem.fromScene(room, 0.04);
  scene.environment = environment.texture;
  room.dispose();
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 20);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.35;
  controls.maxDistance = 2.6;
  controls.maxPolarAngle = Math.PI / 2 - 0.02;

  const centers = snapshot.screens.map(screenCenter);
  const framingMeshes: THREE.Mesh[] = [];
  const cameraFramePoints: THREE.Vector3[] = [];

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.8);
  keyLight.position.set(0.7, 1.1, 0.8);
  scene.add(keyLight);
  scene.add(new THREE.AmbientLight(0xffffff, 0.35));

  const resolution = new THREE.Vector2(1, 1);
  const lineMaterial = new LineMaterial({
    linewidth: 1.2,
    transparent: true,
    opacity: 0.8,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });
  lineMaterial.polygonOffset = true;
  lineMaterial.polygonOffsetFactor = -4;
  lineMaterial.polygonOffsetUnits = -4;

  const glass = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.18,
    depthWrite: true,
    toneMapped: false,
  });
  const outline = hullMaterial(resolution);
  themedColors.push(
    [lineMaterial.color, '--twin-edge'],
    [glass.color, '--twin-fill'],
    [outline.uniforms.uColor.value, '--twin-outline'],
  );
  const screenTextures = new Map<string, THREE.CanvasTexture>();
  const screenHits: {
    screen: TwinScreenSnapshot;
    group: THREE.Group;
    mesh: THREE.Mesh;
  }[] = [];
  const disposeScene = () => {
    controls.dispose();
    for (const texture of screenTextures.values()) texture.dispose();
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>([glass, outline, lineMaterial]);
    scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.geometry) geometries.add(mesh.geometry);
      if (Array.isArray(mesh.material)) {
        for (const material of mesh.material) materials.add(material);
      } else if (mesh.material) materials.add(mesh.material);
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    environment.dispose();
    renderer.dispose();
  };

  const robotRoot = new THREE.Group();
  robotRoot.rotation.x = -Math.PI / 2;
  scene.add(robotRoot);

  const groups = new Map<string, THREE.Group>();
  const loader = new STLLoader();
  const cameraProps =
    snapshot.cameras ?? (snapshot.camera ? [snapshot.camera] : []);
  const total =
    visual.links.filter((link) => link.mesh).length + cameraProps.length;
  let loaded = 0;
  for (const link of visual.links) {
    const group = new THREE.Group();
    group.position.set(
      link.originMm[0] / 1000,
      link.originMm[1] / 1000,
      link.originMm[2] / 1000,
    );
    if (link.axis) group.userData.axis = new THREE.Vector3(...link.axis);
    const parent = link.parent ? groups.get(link.parent) : robotRoot;
    (parent ?? robotRoot).add(group);
    groups.set(link.name, group);
    if (!link.mesh) continue;
    const raw = await loader
      .loadAsync(`${visual.assetBaseUrl}${link.mesh}`)
      .catch((error) => {
        disposeScene();
        throw error;
      });
    const geometry = mergeVertices(raw, 1e-5);
    raw.dispose();
    geometry.computeVertexNormals();
    const body = new THREE.Mesh(geometry, glass);
    group.add(body);
    framingMeshes.push(body);
    const hull = new THREE.Mesh(geometry, outline);
    hull.renderOrder = 1;
    group.add(hull);
    const edges = new THREE.EdgesGeometry(geometry, 42);
    const positions = edges.attributes.position.array as Float32Array;
    edges.dispose();
    if (positions.length >= 6) {
      const lineGeometry = new LineSegmentsGeometry();
      lineGeometry.setPositions(Array.from(positions));
      const line = new LineSegments2(lineGeometry, lineMaterial);
      line.renderOrder = 2;
      group.add(line);
    }
    loaded += 1;
    options.onProgress?.(loaded, total);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  // The tool is three independent parts: the flange is fixed to the wrist, the
  // connector is fixed under it, and the pen slides inside the connector. The
  // pen's tip is driven by the tool profile, so adjusting the real pen changes
  // the slide, never the STL length.
  const mount = groups.get(visual.toolMountLink) ?? groups.get('link5');
  const mountOffsetMm = visual.toolMountOffsetMm ?? [0, 0, 0];
  if (mount) {
    const addToolPart = (
      part: THREE.BufferGeometry,
      parent: THREE.Object3D,
    ) => {
      const body = new THREE.Mesh(part, glass);
      parent.add(body);
      framingMeshes.push(body);
      const hull = new THREE.Mesh(part, outline);
      hull.renderOrder = 1;
      parent.add(hull);
      const edgeGeometry = new THREE.EdgesGeometry(part, 30);
      const edgePositions = edgeGeometry.getAttribute('position')
        .array as Float32Array;
      edgeGeometry.dispose();
      if (edgePositions.length < 6) return;
      const lineGeometry = new LineSegmentsGeometry();
      lineGeometry.setPositions(Array.from(edgePositions));
      const line = new LineSegments2(lineGeometry, lineMaterial);
      line.renderOrder = 2;
      parent.add(line);
    };
    const loadPart = async (name: string) => {
      const raw = await loader.loadAsync(
        `${visual.assetBaseUrl}${encodeURIComponent(name)}`,
      );
      const geometry = mergeVertices(raw, 1e-5);
      raw.dispose();
      geometry.computeVertexNormals();
      geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      if (!box) throw new Error(`Empty tool part: ${name}`);
      geometry.translate(
        -(box.min.x + box.max.x) / 2,
        0,
        -(box.min.z + box.max.z) / 2,
      );
      return geometry;
    };
    try {
      const mountZ = mountOffsetMm[2] / 1000;

      const flange = await loadPart('MG400_End_Flange_3D.stp.STL');
      // Flange: 20 mm-wide disc on the outer side, 11 mm collar toward the
      // wrist. Its lower face is the outer surface; the machine's thin cylinder
      // ends flush with it, and the collar wraps the cylinder above.
      flange.rotateX(-Math.PI / 2);
      flange.translate(0, 0, mountZ);
      addToolPart(flange, mount);

      const connector = await loadPart('MG400末端连接件.STL');
      // Connector: 39 mm top flange seats on the flange outer face, with the
      // sleeve extending down to receive the pen.
      connector.rotateX(Math.PI / 2);
      connector.computeBoundingBox();
      const connectorBox = connector.boundingBox;
      if (!connectorBox) throw new Error('Empty connector');
      connector.translate(0, 0, mountZ - connectorBox.max.z);
      addToolPart(connector, mount);

      const pen = await loadPart('MG400末端触控笔.STL');
      // Pen: rigid; its upper end stays inside the connector and its nib is
      // placed at the profile's flange→tip point.
      pen.rotateX(-Math.PI / 2);
      pen.computeBoundingBox();
      const penBox = pen.boundingBox;
      if (!penBox) throw new Error('Empty pen');
      const penLength = penBox.max.z - penBox.min.z;
      pen.translate(0, 0, -penBox.max.z); // top at 0, nib at -penLength
      const penGroup = new THREE.Group();
      penGroup.position.set(
        (mountOffsetMm[0] + visualTipOffsetMm.x) / 1000,
        (mountOffsetMm[1] + visualTipOffsetMm.y) / 1000,
        mountZ + visualTipOffsetMm.z / 1000 + penLength,
      );
      addToolPart(pen, penGroup);
      mount.add(penGroup);
    } catch (error) {
      // The twin must still render if an optional tool asset is absent.
      console.warn('Twin tool asset could not be loaded', error);
    }
  }

  // Screens: one slab per calibrated screen, textured with its corrected stream.
  for (const screen of snapshot.screens) {
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.copy(screenMatrix(screen));
    group.matrixWorldNeedsUpdate = true;
    scene.add(group);

    const width = screen.physicalWidthMm / 1000;
    const height = screen.physicalHeightMm / 1000;
    const bezel = 0.0015;
    const thickness = 0.008;
    const bodyWidth = width + bezel * 2;
    const bodyHeight = height + bezel * 2;
    const shape = roundedRect(
      bodyWidth,
      bodyHeight,
      Math.min(bodyWidth, bodyHeight) * 0.06,
    );
    const bodyGeometry = new THREE.ExtrudeGeometry(shape, {
      depth: thickness,
      bevelEnabled: false,
      curveSegments: 24,
    });
    bodyGeometry.translate(0, 0, -thickness);
    const body = new THREE.Mesh(
      bodyGeometry,
      new THREE.MeshStandardMaterial({
        color: 0x15181e,
        metalness: 0.35,
        roughness: 0.55,
      }),
    );
    group.add(body);
    framingMeshes.push(body);

    const canvas = screenCanvases[screen.id];
    if (canvas) {
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = Math.min(
        4,
        renderer.capabilities.getMaxAnisotropy(),
      );
      const display = new THREE.Mesh(
        new THREE.PlaneGeometry(width, height),
        new THREE.MeshBasicMaterial({ map: texture, toneMapped: false }),
      );
      display.position.z = 0.0003;
      group.add(display);
      screenTextures.set(screen.id, texture);
    }

    // Invisible pick plane: the textured display can be missing while the
    // screen is still calibrated, and a full-size plane keeps bezel clicks
    // from resolving to the wrong page coordinate.
    const pick = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({
        visible: false,
        side: THREE.DoubleSide,
      }),
    );
    pick.position.z = 0.0006;
    group.add(pick);
    screenHits.push({ screen, group, mesh: pick });

    const border = new THREE.LineSegments(
      new THREE.EdgesGeometry(bodyGeometry),
      new THREE.LineBasicMaterial({
        transparent: true,
        opacity: 0.45,
        toneMapped: false,
      }),
    );
    themedColors.push([border.material.color, '--twin-edge']);
    group.add(border);
  }

  // The estimated camera poses share the robot's Z-up base frame.
  const cameraPropsRoot = new THREE.Group();
  cameraPropsRoot.rotation.x = -Math.PI / 2;
  scene.add(cameraPropsRoot);
  const cameraGeometry = new Map<
    string,
    { body: THREE.BufferGeometry; edges: THREE.EdgesGeometry }
  >();
  for (const cameraProp of cameraProps) {
    const pose = new THREE.Group();
    pose.position.copy(cameraProp.positionMm).multiplyScalar(0.001);
    pose.quaternion.copy(cameraProp.quaternion);
    cameraPropsRoot.add(pose);
    const accent =
      cameraProp.role === 'eye-level' ? '--twin-eye-level' : '--twin-accent';

    const frame =
      cameraProp.role === 'eye-level'
        ? (cameraProp.screenFootprintMm ?? [])
        : cameraProp.frameCornersMm;
    const corners = frame.map((p) =>
      new THREE.Vector3(p.x, p.y, p.z).multiplyScalar(0.001),
    );
    const lens = new THREE.Vector3();
    for (const point of [lens, ...corners]) {
      cameraFramePoints.push(pose.localToWorld(point.clone()));
    }
    if (corners.length >= 3) {
      const segments = corners.flatMap((corner, i) => [
        lens,
        corner,
        corner,
        corners[(i + 1) % corners.length],
      ]);
      const boundary = new THREE.LineBasicMaterial({
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
        toneMapped: false,
      });
      const footprint = new THREE.MeshBasicMaterial({
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.07,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
        toneMapped: false,
      });
      themedColors.push([boundary.color, accent], [footprint.color, accent]);
      const area = new THREE.BufferGeometry().setFromPoints(corners);
      area.setIndex(corners.slice(2).flatMap((_, i) => [0, i + 1, i + 2]));
      pose.add(
        new THREE.Mesh(area, footprint),
        new THREE.LineSegments(
          new THREE.BufferGeometry().setFromPoints(segments),
          boundary,
        ),
      );
    }

    try {
      let geometry = cameraGeometry.get(cameraProp.modelUrl);
      if (!geometry) {
        const raw = await loader.loadAsync(cameraProp.modelUrl);
        // The camera STL is in millimetres, so weld at 0.01 mm.
        const body = mergeVertices(raw, 0.01);
        raw.dispose();
        body.computeVertexNormals();
        geometry = { body, edges: new THREE.EdgesGeometry(body, 65) };
        cameraGeometry.set(cameraProp.modelUrl, geometry);
      }

      const bodyMaterial = new THREE.MeshStandardMaterial({
        color: 0x3a424e,
        metalness: 0.45,
        roughness: 0.5,
        side: THREE.DoubleSide,
      });
      const edgeMaterial = new THREE.LineBasicMaterial({
        transparent: true,
        opacity: 0.35,
        toneMapped: false,
      });
      const ringMaterial = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.95,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      const haloMaterial = new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.28,
        toneMapped: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      themedColors.push(
        [edgeMaterial.color, '--twin-edge'],
        [ringMaterial.color, accent],
        [haloMaterial.color, accent],
      );

      const body = new THREE.Mesh(geometry.body, bodyMaterial);
      body.scale.setScalar(cameraProp.assetUnits === 'mm' ? 0.001 : 1);
      // The group origin is the lens centre, so shift the source mesh by the
      // lens point measured in the STL's own coordinates.
      body.position.set(
        -cameraProp.lensOffsetMm.x / 1000,
        -cameraProp.lensOffsetMm.y / 1000,
        -cameraProp.lensOffsetMm.z / 1000,
      );
      body.add(new THREE.LineSegments(geometry.edges, edgeMaterial));

      pose.add(body);
      framingMeshes.push(body);

      // The STL bezel faces +Y. Its annular lip starts at a 9.7 mm
      // radius; both bands share the front plane at the lens anchor.
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.0098, 0.0103, 64),
        ringMaterial,
      );
      ring.rotation.x = -Math.PI / 2;
      pose.add(ring);
      ring.add(
        new THREE.Mesh(
          new THREE.RingGeometry(0.0103, 0.0107, 64),
          haloMaterial,
        ),
      );
    } catch (error) {
      // The camera is a presentation prop; arm and screens must still render.
      console.warn('Twin camera asset could not be loaded', error);
    }
    loaded += 1;
    options.onProgress?.(loaded, total);
  }

  const gridY = (centers[0]?.y ?? -0.2) - 0.03;
  const grid = new THREE.GridHelper(1.2, 24, 0xc4c4c4, 0xffffff);
  grid.position.y = gridY;
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = 0.5;
  themedColors.push([grid.material.color, '--twin-grid']);
  scene.add(grid);

  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  const themeObserver = new MutationObserver(applyTheme);
  for (
    let node: HTMLElement | null = container;
    node;
    node = node.parentElement
  ) {
    themeObserver.observe(node, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
  scheme.addEventListener('change', applyTheme);
  applyTheme();

  const overheadCamera =
    cameraProps.find(({ role }) => role === 'overhead') ?? snapshot.camera;
  const eyeLevelCamera = cameraProps.find(({ role }) => role === 'eye-level');
  let cameraView: TwinCameraSnapshot | undefined;
  let autoFrame = true;
  let viewGoal: { position: THREE.Vector3; target: THREE.Vector3 } | undefined;
  controls.addEventListener('start', () => {
    autoFrame = false;
    viewGoal = undefined;
  });
  const screenUp = snapshot.screens.length
    ? toWorld(snapshot.screens[0].yAxis).normalize().negate()
    : new THREE.Vector3(0, 0, -1);
  const applyCameraViewFov = () => {
    if (!cameraView) return;
    const topRight = cameraView.frameCornersMm[1];
    const aspect = camera.aspect || 1;
    camera.fov = THREE.MathUtils.radToDeg(
      2 * Math.atan(Math.max(topRight.z, topRight.x / aspect) / topRight.y),
    );
    camera.updateProjectionMatrix();
  };

  const home = visual.homeJointDegrees ?? new Array(6).fill(0);
  const targetJoints = home.map((value) => value * DEG);
  const currentJoints = [...targetJoints];
  let active = false;
  let aligned = false;
  let alignmentGoal: THREE.Vector3 | undefined;

  const resolveAngle = (name: string, visited = new Set<string>()): number => {
    if (visited.has(name)) return 0;
    visited.add(name);
    const link = visual.links.find((item) => item.name === name);
    if (!link) return 0;
    if (link.jointIndex) {
      const value = currentJoints[link.jointIndex - 1] ?? 0;
      return value * (link.jointSign ?? 1) + (link.jointOffsetDeg ?? 0) * DEG;
    }
    if (link.mimic) {
      return (
        resolveAngle(link.mimic.link, visited) * link.mimic.multiplier +
        (link.mimic.offsetDeg ?? 0) * DEG
      );
    }
    return 0;
  };

  const applyJoints = () => {
    for (const link of visual.links) {
      const group = groups.get(link.name);
      const axis = group?.userData.axis as THREE.Vector3 | undefined;
      if (!group || !axis) continue;
      group.quaternion.setFromAxisAngle(
        axis,
        link.jointIndex || link.mimic ? resolveAngle(link.name) : 0,
      );
    }
    robotRoot.updateMatrixWorld(true);
  };
  applyJoints();

  const overviewRotation = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().lookAt(
      new THREE.Vector3(0.42, 0.46, 0.52),
      new THREE.Vector3(),
      new THREE.Vector3(0, 1, 0),
    ),
  );
  const worldToOverview = overviewRotation.clone().invert();
  const placeView = (
    position: THREE.Vector3,
    target: THREE.Vector3,
    animate: boolean,
  ) => {
    if (animate) viewGoal = { position, target };
    else {
      viewGoal = undefined;
      camera.position.copy(position);
      controls.target.copy(target);
      controls.update();
    }
  };
  const frameOverview = (animate: boolean) => {
    const halfHeight = Math.tan((DEFAULT_FOV * DEG) / 2) * OVERVIEW_FILL;
    const halfWidth = halfHeight * camera.aspect;
    const bounds = new THREE.Box3();
    const point = new THREE.Vector3();
    const includePoint = () => {
      point.applyQuaternion(worldToOverview);
      // The available half-width at depth z is halfWidth * (cameraZ - z).
      // Collect both sides of that constraint, likewise for the height.
      bounds.min.x = Math.min(bounds.min.x, point.x - halfWidth * point.z);
      bounds.max.x = Math.max(bounds.max.x, point.x + halfWidth * point.z);
      bounds.min.y = Math.min(bounds.min.y, point.y - halfHeight * point.z);
      bounds.max.y = Math.max(bounds.max.y, point.y + halfHeight * point.z);
      bounds.min.z = Math.min(bounds.min.z, point.z);
      bounds.max.z = Math.max(bounds.max.z, point.z);
    };

    for (const mesh of framingMeshes) {
      const { geometry } = mesh;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      if (!box || box.isEmpty()) continue;
      mesh.updateWorldMatrix(true, false);
      for (const x of [box.min.x, box.max.x]) {
        for (const y of [box.min.y, box.max.y]) {
          for (const z of [box.min.z, box.max.z]) {
            point.set(x, y, z).applyMatrix4(mesh.matrixWorld);
            includePoint();
          }
        }
      }
    }
    for (const worldPoint of cameraFramePoints) {
      point.copy(worldPoint);
      includePoint();
    }
    if (bounds.min.z === Number.POSITIVE_INFINITY) return;

    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const cameraZ = Math.max(
      size.x / (2 * halfWidth),
      size.y / (2 * halfHeight),
      bounds.max.z + camera.near * 2,
      center.z + controls.minDistance,
    );
    const target = center.clone().applyQuaternion(overviewRotation);
    const position = center.setZ(cameraZ).applyQuaternion(overviewRotation);
    controls.maxDistance = Math.max(2.6, position.distanceTo(target));
    placeView(position, target, animate);
  };

  const resize = (initial = false) => {
    const width = container.clientWidth || 640;
    const height = container.clientHeight || 420;
    if (width < 2 || height < 2) return;
    const aspect = width / height;
    const aspectChanged = camera.aspect !== aspect;
    camera.aspect = aspect;
    if (cameraView) applyCameraViewFov();
    else camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    if (autoFrame && (initial || aspectChanged)) {
      frameOverview(Boolean(viewGoal));
    }
    const buffer = new THREE.Vector2(
      renderer.domElement.width,
      renderer.domElement.height,
    );
    resolution.copy(buffer);
    lineMaterial.resolution.copy(buffer);
    outline.uniforms.uResolution.value.copy(buffer);
  };
  const observer = new ResizeObserver(() => resize());
  observer.observe(container);
  resize(true);

  let last = performance.now();
  const applyViewPreset = (preset: TwinViewPreset, animate = true) => {
    autoFrame = false;
    viewGoal = undefined;
    cameraView = undefined;
    if (preset === 'overhead-camera') cameraView = overheadCamera;
    if (preset === 'eye-level-camera') cameraView = eyeLevelCamera;
    const focusScreen = preset === 'screen' && centers.length > 0;
    cameraPropsRoot.visible = !cameraView && !focusScreen;
    if (cameraView) {
      controls.enabled = false;
      grid.visible = false;
      const quaternion = new THREE.Quaternion(
        cameraView.quaternion.x,
        cameraView.quaternion.y,
        cameraView.quaternion.z,
        cameraView.quaternion.w,
      );
      const forward = toWorldDirection(
        new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion),
      );
      const up = toWorldDirection(
        new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion),
      );
      camera.position.copy(toWorld(cameraView.positionMm));
      camera.up.copy(up);
      camera.lookAt(camera.position.clone().add(forward));
      applyCameraViewFov();
      return;
    }
    controls.enabled = true;
    camera.fov = DEFAULT_FOV;
    camera.up.set(0, 1, 0);
    grid.visible = true;
    if (focusScreen) {
      camera.up.copy(screenUp);
      const target = centers
        .reduce((sum, point) => sum.add(point), new THREE.Vector3())
        .multiplyScalar(1 / centers.length);
      placeView(
        target.clone().add(new THREE.Vector3(0, 0.45, 0.02)),
        target,
        animate,
      );
    } else {
      autoFrame = true;
      frameOverview(animate);
    }
    camera.updateProjectionMatrix();
  };

  const pickMeshes = screenHits.map(({ mesh }) => mesh);
  let tapEnabled = false;
  let tapStart:
    | { pointerId: number; x: number; y: number; screenId: string }
    | undefined;
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const tapTimers = new Set<number>();

  const pickScreen = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0) || !pickMeshes.length)
      return undefined;
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects(pickMeshes, false)[0];
    if (!hit) return undefined;
    const target = screenHits.find(({ mesh }) => mesh === hit.object);
    if (!target) return undefined;
    const local = hit.point
      .clone()
      .applyMatrix4(new THREE.Matrix4().copy(target.group.matrix).invert());
    const point = screenTapPoint(target.screen, {
      xMm: local.x * 1000,
      yMm: local.y * 1000,
    });
    return point ? { target, local, point } : undefined;
  };

  const showTap = (group: THREE.Group, local: THREE.Vector3) => {
    const marker = new THREE.Mesh(
      new THREE.RingGeometry(0.0024, 0.0038, 32),
      new THREE.MeshBasicMaterial({
        color: 0x2f9bff,
        transparent: true,
        opacity: 0.95,
        side: THREE.DoubleSide,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    marker.position.set(local.x, local.y, 0.0015);
    marker.renderOrder = 10;
    group.add(marker);
    const timer = window.setTimeout(() => {
      tapTimers.delete(timer);
      group.remove(marker);
      marker.geometry.dispose();
      (marker.material as THREE.Material).dispose();
    }, 900);
    tapTimers.add(timer);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!tapEnabled || !event.isPrimary || event.button !== 0) return;
    const picked = pickScreen(event);
    if (!picked) return;
    tapStart = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      screenId: picked.target.screen.id,
    };
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!tapEnabled) return;
    if (tapStart && tapStart.pointerId === event.pointerId) {
      if (
        Math.hypot(event.clientX - tapStart.x, event.clientY - tapStart.y) >
        TAP_MOVE_TOLERANCE_PX
      )
        tapStart = undefined;
      return;
    }
    canvas.style.cursor = pickScreen(event) ? 'pointer' : 'crosshair';
  };
  const onPointerUp = (event: PointerEvent) => {
    if (!tapEnabled) return;
    const start = tapStart;
    tapStart = undefined;
    if (!start || start.pointerId !== event.pointerId) return;
    if (
      Math.hypot(event.clientX - start.x, event.clientY - start.y) >
      TAP_MOVE_TOLERANCE_PX
    )
      return;
    const picked = pickScreen(event);
    if (!picked || picked.target.screen.id !== start.screenId) return;
    showTap(picked.target.group, picked.local);
    options.onScreenTap?.({
      screenId: picked.target.screen.id,
      point: picked.point,
    });
  };
  const cancelTap = () => {
    tapStart = undefined;
  };
  const onPointerLeave = () => {
    tapStart = undefined;
    if (tapEnabled) canvas.style.cursor = 'crosshair';
  };
  canvas.addEventListener('pointerdown', onPointerDown, { passive: true });
  canvas.addEventListener('pointermove', onPointerMove, { passive: true });
  canvas.addEventListener('pointerup', onPointerUp, { passive: true });
  canvas.addEventListener('pointercancel', cancelTap);
  canvas.addEventListener('pointerleave', onPointerLeave);

  renderer.setAnimationLoop(() => {
    if (!active) return;
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    const ease = 1 - Math.exp(-dt * 18);
    if (alignmentGoal) {
      robotRoot.position.lerp(alignmentGoal, ease);
      if (robotRoot.position.distanceToSquared(alignmentGoal) < 1e-8) {
        robotRoot.position.copy(alignmentGoal);
        alignmentGoal = undefined;
      }
      grid.position.y = robotRoot.position.y;
    }
    for (let index = 0; index < currentJoints.length; index += 1) {
      const goal = targetJoints[index] ?? 0;
      currentJoints[index] += (goal - currentJoints[index]) * ease;
    }
    applyJoints();
    if (viewGoal) {
      camera.position.lerp(viewGoal.position, 0.18);
      controls.target.lerp(viewGoal.target, 0.18);
      if (
        camera.position.distanceTo(viewGoal.position) < 0.0015 &&
        controls.target.distanceTo(viewGoal.target) < 0.0015
      )
        viewGoal = undefined;
    }
    if (!cameraView) controls.update();
    renderer.render(scene, camera);
  });

  const onLost = (event: Event) => {
    event.preventDefault();
  };
  canvas.addEventListener('webglcontextlost', onLost);

  return {
    setJoints(values) {
      for (let index = 0; index < targetJoints.length; index += 1) {
        const value = values[index];
        if (Number.isFinite(value)) targetJoints[index] = value * DEG;
      }
      if (!active) {
        currentJoints.splice(0, currentJoints.length, ...targetJoints);
        applyJoints();
      }
    },
    alignToPose(positionMm) {
      if (aligned || !mount) return aligned;
      // Fit using the received joint angles, before any display interpolation.
      const displayedJoints = active ? [...currentJoints] : undefined;
      currentJoints.splice(0, currentJoints.length, ...targetJoints);
      applyJoints();
      const measured = toWorld(positionMm);
      const current = mount.localToWorld(
        new THREE.Vector3(...mountOffsetMm).multiplyScalar(0.001),
      );
      const delta = measured.sub(current);
      if (displayedJoints) {
        currentJoints.splice(0, currentJoints.length, ...displayedJoints);
        applyJoints();
      }
      if (!Number.isFinite(delta.length()) || delta.length() > 0.6)
        return false;
      // The URDF base frame and the controller's Base frame differ by a constant
      // mount offset. Align once from an idle measured pose; re-applying the
      // correction while the arm moves would make the base chase the tool.
      if (active) {
        // A late measurement can correct the model without moving the camera.
        alignmentGoal = robotRoot.position.clone().add(delta);
      } else {
        robotRoot.position.add(delta);
        robotRoot.updateMatrixWorld(true);
        grid.position.y = robotRoot.position.y;
      }
      aligned = true;
      return true;
    },
    setViewPreset(preset, animate) {
      applyViewPreset(preset, animate);
    },
    setScreenTapEnabled(enabled) {
      tapEnabled = enabled;
      tapStart = undefined;
      canvas.style.cursor = enabled ? 'crosshair' : '';
    },
    markScreenTexture(id) {
      const texture = screenTextures.get(id);
      if (texture) texture.needsUpdate = true;
    },
    setActive(next) {
      active = next;
      if (next) {
        last = performance.now();
        resize();
      }
    },
    resetView() {
      applyViewPreset('default');
    },
    dispose() {
      themeObserver.disconnect();
      scheme.removeEventListener('change', applyTheme);
      observer.disconnect();
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', cancelTap);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.style.cursor = '';
      for (const timer of tapTimers) window.clearTimeout(timer);
      tapTimers.clear();
      renderer.setAnimationLoop(null);
      disposeScene();
    },
  };
}
