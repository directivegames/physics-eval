import GUI from 'lil-gui';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { FixtureScene } from '../core/fixture.ts';
import { Simulation } from '../core/simulation.ts';
import { TRANSFORM_STRIDE, type BodyDesc } from '../core/types.ts';
import { ENGINES, loadEngine } from '../engines/registry.ts';
import { buildScene, fixture, FIXTURES } from '../fixtures/index.ts';
import { BodyMeshes } from './bodyMeshes.ts';

/*
 * Viewer: pick an engine and a fixture, watch it run. The same Simulation class drives the
 * benchmarks, so what you see here is exactly what gets measured.
 * URL: ?engine=rapier/simd&fixture=pile&count=500&seed=1
 */

const url = new URLSearchParams(location.search);
const settings = {
  engine: url.get('engine') ?? ENGINES[0]?.key ?? '',
  fixture: url.get('fixture') ?? FIXTURES[0]?.id ?? '',
  count: Number(url.get('count') ?? NaN),
  seed: Number(url.get('seed') ?? 1),
  paused: false,
  /** Physics steps per rendered frame cap, so a slow engine does not spiral. */
  maxStepsPerFrame: 4,
  speed: 1,
};
if (!Number.isFinite(settings.count)) settings.count = fixture(settings.fixture).defaults.count;

// --- three.js setup ---------------------------------------------------------------------------
const container = document.getElementById('app') as HTMLElement;
const hud = document.getElementById('hud') as HTMLElement;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

const scene3d = new THREE.Scene();
scene3d.background = new THREE.Color(0x15171c);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 2000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

scene3d.add(new THREE.HemisphereLight(0xdde4ff, 0x30281e, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
scene3d.add(sun, sun.target);
const grid = new THREE.GridHelper(200, 200, 0x2a2f3a, 0x22262e);
grid.position.y = 0.002;
scene3d.add(grid);

function resize(): void {
  const { clientWidth: w, clientHeight: h } = container;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// --- simulation state ---------------------------------------------------------------------------
let sim: Simulation | undefined;
let scene: FixtureScene | undefined;
let meshes: BodyMeshes | undefined;
let transforms = new Float32Array(0);
let accumulator = 0;
/** Last 60 step times, for the HUD average. */
const stepTimes: number[] = [];
let loading = 0;
let error = '';

/** Initial bodies plus bodies that `add` events have created so far. */
function bodiesSoFar(s: FixtureScene, count: number): BodyDesc[] {
  const added = s.events.flatMap((e) => (e.kind === 'add' ? [e.desc] : []));
  return [...s.bodies, ...added].slice(0, count);
}

function fitShadowCamera(s: FixtureScene): void {
  const [tx, ty, tz] = s.camera.target;
  const reach = Math.max(20, Math.hypot(...s.camera.position.map((v, i) => v - (s.camera.target[i] as number))));
  sun.position.set(tx + reach * 0.5, ty + reach, tz + reach * 0.3);
  sun.target.position.set(tx, ty, tz);
  const cam = sun.shadow.camera;
  cam.left = cam.bottom = -reach;
  cam.right = cam.top = reach;
  cam.far = reach * 4;
  cam.updateProjectionMatrix();
}

async function rebuild(resetCamera: boolean): Promise<void> {
  const token = ++loading;
  error = '';
  try {
    const engine = await loadEngine(settings.engine);
    if (token !== loading) return;
    sim?.destroy();
    meshes?.dispose();
    scene = buildScene(settings.fixture, { count: settings.count, seed: settings.seed });
    sim = new Simulation(engine, scene);
    meshes = new BodyMeshes(scene.bodies);
    scene3d.add(meshes.root);
    accumulator = 0;
    stepTimes.length = 0;
    if (resetCamera) {
      camera.position.set(...scene.camera.position);
      controls.target.set(...scene.camera.target);
    }
    fitShadowCamera(scene);
    syncUrl();
    draw();
  } catch (err) {
    error = String(err);
    console.error(err);
  }
}

function syncUrl(): void {
  const params = new URLSearchParams({
    engine: settings.engine,
    fixture: settings.fixture,
    count: String(settings.count),
    seed: String(settings.seed),
  });
  history.replaceState(null, '', `?${params}`);
}

function stepOnce(): void {
  if (!sim) return;
  const t0 = performance.now();
  sim.advance();
  const ms = performance.now() - t0;
  stepTimes.push(ms);
  if (stepTimes.length > 60) stepTimes.shift();
}

function draw(): void {
  if (!sim || !scene || !meshes) return;
  if (meshes.bodyCount !== sim.bodyCount) {
    meshes.dispose();
    meshes = new BodyMeshes(bodiesSoFar(scene, sim.bodyCount));
    scene3d.add(meshes.root);
  }
  if (transforms.length !== sim.bodyCount * TRANSFORM_STRIDE) transforms = new Float32Array(sim.bodyCount * TRANSFORM_STRIDE);
  sim.readTransforms(transforms);
  const current = sim;
  meshes.update(transforms, (i) => current.world.isAlive(current.ids[i] as number));
}

// --- GUI ----------------------------------------------------------------------------------------
const gui = new GUI({ title: 'physics-eval' });
gui
  .add(settings, 'engine', Object.fromEntries(ENGINES.map((e) => [e.label, e.key])))
  .name('Engine')
  .onChange(() => rebuild(false));
const countController = gui.add(settings, 'count', 1, 20000, 1).name('Count').onFinishChange(() => rebuild(false));
gui
  .add(settings, 'fixture', FIXTURES.map((f) => f.id))
  .name('Fixture')
  .onChange(() => {
    settings.count = fixture(settings.fixture).defaults.count;
    countController.updateDisplay();
    void rebuild(true);
  });
gui.add(settings, 'seed', 1, 1000, 1).name('Seed').onFinishChange(() => rebuild(false));
gui.add(settings, 'speed', 0, 2, 0.05).name('Speed');
gui.add(settings, 'paused').name('Paused');
gui.add({ step: () => (stepOnce(), draw()) }, 'step').name('Step once');
gui.add({ reset: () => rebuild(false) }, 'reset').name('Reset');

// --- loop ---------------------------------------------------------------------------------------
const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const elapsed = Math.min(clock.getDelta(), 0.1);
  if (sim && !settings.paused) {
    const dt = sim.worldDesc.dt;
    accumulator += elapsed * settings.speed;
    let steps = 0;
    while (accumulator >= dt && steps < settings.maxStepsPerFrame) {
      stepOnce();
      accumulator -= dt;
      steps++;
    }
    if (steps === settings.maxStepsPerFrame) accumulator = 0;
    if (steps > 0) draw();
  }
  controls.update();
  renderer.render(scene3d, camera);
  const f = fixture(settings.fixture);
  hud.textContent = error
    ? `Error: ${error}`
    : [
        `${sim?.engine.name ?? '…'} ${sim?.engine.variant ?? ''} ${sim?.engine.version ?? ''}`,
        `${f.id}: ${f.description}`,
        `bodies ${sim?.bodyCount ?? 0}   step ${sim?.step ?? 0} / ${scene?.steps ?? 0}`,
        `physics ${(stepTimes.reduce((a, b) => a + b, 0) / Math.max(1, stepTimes.length)).toFixed(3)} ms/step (last 60)`,
      ].join('\n');
});

void rebuild(true);
