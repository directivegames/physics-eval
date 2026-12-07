/**
 * Behaviour every adapter must show before its benchmark numbers count. Each test builds a tiny
 * world through the shared interface only, so a new adapter is covered by adding it to the registry.
 */
import { hashFloats } from '../src/core/hash.ts';
import { Simulation } from '../src/core/simulation.ts';
import {
  DEFAULT_WORLD,
  RAY_HIT_STRIDE,
  TRANSFORM_STRIDE,
  VELOCITY_STRIDE,
  type BodyDesc,
  type PhysicsEngine,
  type PhysicsWorld,
} from '../src/core/types.ts';
import { ENGINES, loadEngine, resolveEngineKeys } from '../src/engines/registry.ts';
import { buildScene } from '../src/fixtures/index.ts';

const groundBox: BodyDesc = { type: 'static', shape: { type: 'box', halfExtents: [20, 0.5, 20] }, position: [0, -0.5, 0] };

function transform(world: PhysicsWorld, id: number): Float32Array {
  const out = new Float32Array(world.bodyCount * TRANSFORM_STRIDE);
  world.readTransforms(out);
  return out.subarray(id * TRANSFORM_STRIDE, (id + 1) * TRANSFORM_STRIDE);
}

function velocity(world: PhysicsWorld, id: number): Float32Array {
  const out = new Float32Array(world.bodyCount * VELOCITY_STRIDE);
  world.readVelocities(out);
  return out.subarray(id * VELOCITY_STRIDE, (id + 1) * VELOCITY_STRIDE);
}

function steps(world: PhysicsWorld, n: number): void {
  for (let i = 0; i < n; i++) world.step();
}

// ENGINE=havok,box3d pnpm test runs only those engines (same syntax as --engine).
const selected = new Set(resolveEngineKeys(process.env['ENGINE'] ?? 'all'));

for (const entry of ENGINES.filter((e) => selected.has(e.key))) {
  QUnit.module(`conformance: ${entry.key}`, (hooks) => {
    let engine: PhysicsEngine;
    hooks.before(async (assert) => {
      // Loading can pass QUnit's 3 s default: jolt/wasm-mt takes about 4 s on an Apple M1 Max.
      assert.timeout(30_000);
      engine = await loadEngine(entry.key);
    });

    QUnit.test('reports its identity and capabilities', (assert) => {
      assert.strictEqual(engine.key, entry.key);
      assert.ok(engine.version.length > 0, `version ${engine.version}`);
      assert.ok(engine.capabilities.shapes.includes('box'));
    });

    QUnit.test('free fall follows gravity', (assert) => {
      const world = engine.createWorld(DEFAULT_WORLD);
      const id = world.addBody({ type: 'dynamic', shape: { type: 'sphere', radius: 0.5 }, position: [0, 100, 0] });
      steps(world, 60); // 1 s
      const y = transform(world, id)[1] as number;
      const vy = velocity(world, id)[1] as number;
      // Semi-implicit Euler: y = 100 - g t^2 / 2 within one step's worth of error.
      assert.ok(Math.abs(y - (100 - 9.81 / 2)) < 0.2, `y = ${y}`);
      assert.ok(Math.abs(vy + 9.81) < 0.05, `vy = ${vy}`);
      world.destroy();
    });

    QUnit.test('a sphere comes to rest on the ground', (assert) => {
      const world = engine.createWorld(DEFAULT_WORLD);
      world.addBody(groundBox);
      const id = world.addBody({ type: 'dynamic', shape: { type: 'sphere', radius: 0.5 }, position: [0, 3, 0] });
      steps(world, 180);
      const y = transform(world, id)[1] as number;
      const v = velocity(world, id);
      assert.ok(Math.abs(y - 0.5) < 0.03, `y = ${y}`);
      assert.ok(Math.hypot(v[0] as number, v[1] as number, v[2] as number) < 0.05, 'at rest');
      world.destroy();
    });

    QUnit.test('static bodies do not move and report zero velocity', (assert) => {
      const world = engine.createWorld(DEFAULT_WORLD);
      const id = world.addBody(groundBox);
      steps(world, 10);
      assert.deepEqual(Array.from(transform(world, id)), [0, -0.5, 0, 0, 0, 0, 1]);
      assert.deepEqual(Array.from(velocity(world, id)), [0, 0, 0, 0, 0, 0]);
      world.destroy();
    });

    QUnit.test('an impulse changes velocity by impulse / mass', (assert) => {
      const world = engine.createWorld({ ...DEFAULT_WORLD, gravity: [0, 0, 0] });
      // 1 m cube at density 1000 -> 1000 kg.
      const id = world.addBody({
        type: 'dynamic',
        shape: { type: 'box', halfExtents: [0.5, 0.5, 0.5] },
        position: [0, 5, 0],
        material: { density: 1000 },
      });
      world.applyImpulse(id, [2000, 0, 0]);
      world.step();
      const vx = velocity(world, id)[0] as number;
      assert.ok(Math.abs(vx - 2) < 0.01, `vx = ${vx}`);
      world.destroy();
    });

    QUnit.test('a raycast hits the right body at the right distance', (assert) => {
      const world = engine.createWorld(DEFAULT_WORLD);
      const ground = world.addBody(groundBox);
      const box = world.addBody({ type: 'static', shape: { type: 'box', halfExtents: [1, 1, 1] }, position: [5, 1, 0] });
      world.step();
      const rays = new Float32Array([0, 10, 0, 0, -1, 0, 5, 10, 0, 0, -1, 0, 0, 10, 0, 0, 1, 0]);
      const hits = new Float32Array(3 * RAY_HIT_STRIDE);
      const count = world.raycastBatch(rays, 100, hits);
      assert.strictEqual(count, 2);
      assert.ok(Math.abs((hits[0] as number) - 10) < 1e-3, `ground distance ${hits[0]}`);
      assert.strictEqual(hits[1], ground);
      assert.ok(Math.abs((hits[2] as number) - 8) < 1e-3, `box distance ${hits[2]}`);
      assert.strictEqual(hits[3], box);
      assert.strictEqual(hits[4], -1, 'upward ray misses');
      world.destroy();
    });

    QUnit.test('removed bodies are gone', (assert) => {
      const world = engine.createWorld(DEFAULT_WORLD);
      world.addBody(groundBox);
      const box = world.addBody({ type: 'static', shape: { type: 'box', halfExtents: [1, 1, 1] }, position: [0, 1, 0] });
      world.removeBody(box);
      world.step();
      assert.false(world.isAlive(box));
      assert.strictEqual(world.bodyCount, 2, 'ids are not reused');
      const hits = new Float32Array(RAY_HIT_STRIDE);
      world.raycastBatch(new Float32Array([0, 10, 0, 0, -1, 0]), 100, hits);
      assert.ok(Math.abs((hits[0] as number) - 10) < 1e-3, 'ray reaches the ground through the removed box');
      world.destroy();
    });

    QUnit.test('a kinematic body reaches its target', (assert) => {
      if (!engine.capabilities.kinematic) return assert.expect(0);
      const world = engine.createWorld(DEFAULT_WORLD);
      const id = world.addBody({ type: 'kinematic', shape: { type: 'box', halfExtents: [0.5, 0.5, 0.5] }, position: [0, 1, 0] });
      world.setKinematicTarget(id, [1, 1, 0], [0, 0, 0, 1]);
      world.step();
      const t = transform(world, id);
      assert.ok(Math.abs((t[0] as number) - 1) < 1e-4, `x = ${t[0]}`);
      world.destroy();
    });

    QUnit.test('every shape type it claims can be simulated', (assert) => {
      const scene = buildScene('pile', { count: 60, seed: 3 });
      const sim = new Simulation(engine, scene);
      for (let i = 0; i < 120; i++) sim.advance();
      const state = sim.readState();
      assert.ok(state.every(Number.isFinite), 'state stays finite');
      const transforms = sim.readTransforms();
      let escaped = 0;
      for (let i = 0; i < sim.bodyCount; i++) if ((transforms[i * TRANSFORM_STRIDE + 1] as number) < -1) escaped++;
      assert.strictEqual(escaped, 0, 'nothing fell through the ground');
      sim.destroy();
    });

    QUnit.test('two runs in one process give bit-identical state', (assert) => {
      const scene = buildScene('pile', { count: 80, seed: 7 });
      const run = (): string => {
        const sim = new Simulation(engine, scene);
        for (let i = 0; i < 150; i++) sim.advance();
        const hash = hashFloats(sim.readState());
        sim.destroy();
        return hash;
      };
      assert.strictEqual(run(), run());
    });

    QUnit.test('snapshot and restore replays the same steps', (assert) => {
      if (!engine.capabilities.snapshot) return assert.expect(0);
      const scene = buildScene('dominoes', { count: 20, seed: 1 });
      const sim = new Simulation(engine, scene);
      for (let i = 0; i < 20; i++) sim.advance();
      const snapshot = sim.snapshot();
      assert.ok(snapshot, 'snapshot taken');
      for (let i = 0; i < 100; i++) sim.advance();
      const first = hashFloats(sim.readState());
      sim.restore(snapshot!);
      assert.strictEqual(sim.step, 20);
      for (let i = 0; i < 100; i++) sim.advance();
      assert.strictEqual(hashFloats(sim.readState()), first);
      sim.destroy();
    });
  });
}
