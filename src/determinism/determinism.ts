import type { FixtureParams } from '../core/fixture.ts';
import { hashFloats, maxPositionError } from '../core/hash.ts';
import { Rng } from '../core/rng.ts';
import { Simulation } from '../core/simulation.ts';
import { TRANSFORM_STRIDE, type PhysicsEngine } from '../core/types.ts';
import { loadEngine } from '../engines/registry.ts';
import { buildScene, fixture } from '../fixtures/index.ts';

export interface DeterminismOptions {
  readonly engine: string;
  readonly fixture: string;
  readonly params?: Partial<FixtureParams>;
  readonly steps?: number;
  /** Hash the state every this many steps. */
  readonly checkpointEvery: number;
  /** Only record the reference trace; skip the in-process checks. */
  readonly traceOnly?: boolean;
}

export interface Checkpoint {
  readonly step: number;
  readonly hash: string;
}

/** One comparison between a reference run and another run. */
export interface Comparison {
  readonly name: string;
  /** `skipped` when the engine cannot do it (such as no snapshot support). */
  readonly status: 'match' | 'diverged' | 'skipped';
  /** First checkpoint step whose hash differs. */
  readonly firstDivergentStep?: number;
  /** Largest body position difference at the final step, in metres. */
  readonly finalPositionError?: number;
  readonly note?: string;
}

export interface DeterminismResult {
  readonly engine: string;
  readonly engineVersion: string;
  readonly crossPlatformDeterministic: boolean;
  readonly fixture: string;
  readonly params: FixtureParams;
  readonly steps: number;
  /** Hashes of the reference run. Other processes and platforms compare against these. */
  readonly trace: readonly Checkpoint[];
  readonly finalTransforms: number[];
  readonly comparisons: readonly Comparison[];
}

interface Run {
  readonly trace: Checkpoint[];
  readonly finalTransforms: Float32Array;
}

function play(sim: Simulation, steps: number, every: number, trace: Checkpoint[] = []): Run {
  while (sim.step < steps) {
    sim.advance();
    if (sim.step % every === 0 || sim.step === steps) trace.push({ step: sim.step, hash: hashFloats(sim.readState()) });
  }
  return { trace, finalTransforms: sim.readTransforms() };
}

export function compareTraces(name: string, reference: readonly Checkpoint[], other: readonly Checkpoint[]): Comparison {
  const byStep = new Map(other.map((c) => [c.step, c.hash]));
  const diverged = reference.find((c) => byStep.get(c.step) !== c.hash);
  return diverged ? { name, status: 'diverged', firstDivergentStep: diverged.step } : { name, status: 'match' };
}

/**
 * Run a fixture several ways on one engine and compare each to a reference run:
 * - `same-process`: a second fresh world in this process.
 * - `snapshot-restore`: snapshot halfway, play to the end, restore, play to the end again.
 * - `insertion-order`: the same bodies inserted in a shuffled order. Most engines are expected to
 *   diverge here; the size of the drift is the interesting number.
 * Fresh-process and cross-platform comparisons use the returned `trace` (see the CLI).
 */
export async function runDeterminism(options: DeterminismOptions): Promise<DeterminismResult> {
  const engine = await loadEngine(options.engine);
  const scene = buildScene(options.fixture, options.params);
  const params = { ...fixture(options.fixture).defaults, ...options.params };
  const steps = options.steps ?? scene.steps;
  const every = options.checkpointEvery;

  const referenceSim = new Simulation(engine, scene);
  const reference = play(referenceSim, steps, every);
  referenceSim.destroy();

  const comparisons: Comparison[] = [];
  if (!options.traceOnly) {
    comparisons.push(sameProcess(engine, scene, steps, every, reference));
    comparisons.push(snapshotRestore(engine, scene, steps, every, reference));
    comparisons.push(insertionOrder(engine, scene, steps, every, reference));
  }

  return {
    engine: engine.key,
    engineVersion: engine.version,
    crossPlatformDeterministic: engine.capabilities.crossPlatformDeterministic,
    fixture: options.fixture,
    params,
    steps,
    trace: reference.trace,
    finalTransforms: Array.from(reference.finalTransforms),
    comparisons,
  };
}

type Scene = ReturnType<typeof buildScene>;

function withError(comparison: Comparison, a: Float32Array, b: Float32Array): Comparison {
  return comparison.status === 'diverged'
    ? { ...comparison, finalPositionError: maxPositionError(a, b, TRANSFORM_STRIDE) }
    : comparison;
}

function sameProcess(engine: PhysicsEngine, scene: Scene, steps: number, every: number, reference: Run): Comparison {
  const sim = new Simulation(engine, scene);
  const run = play(sim, steps, every);
  sim.destroy();
  return withError(compareTraces('same-process', reference.trace, run.trace), reference.finalTransforms, run.finalTransforms);
}

function snapshotRestore(engine: PhysicsEngine, scene: Scene, steps: number, every: number, reference: Run): Comparison {
  if (!engine.capabilities.snapshot) return { name: 'snapshot-restore', status: 'skipped', note: 'no snapshot support' };
  const sim = new Simulation(engine, scene);
  const half = Math.floor(steps / 2 / every) * every;
  const trace: Checkpoint[] = [];
  play(sim, half, every, trace);
  const snapshot = sim.snapshot();
  if (!snapshot) return { name: 'snapshot-restore', status: 'skipped', note: 'snapshot() returned nothing' };
  // Play on from the snapshot once, then restore and replay the same steps: both must match the reference.
  play(sim, steps, every, []);
  sim.restore(snapshot);
  const replayed = play(sim, steps, every, trace);
  sim.destroy();
  const comparison = compareTraces('snapshot-restore', reference.trace, replayed.trace);
  return {
    ...withError(comparison, reference.finalTransforms, replayed.finalTransforms),
    note: `snapshot at step ${half}, ${snapshot.data.byteLength} bytes`,
  };
}

function insertionOrder(engine: PhysicsEngine, scene: Scene, steps: number, every: number, reference: Run): Comparison {
  const order = new Rng(0x5eed).shuffle(scene.bodies.map((_, i) => i));
  const sim = new Simulation(engine, scene, { insertionOrder: order });
  const run = play(sim, steps, every);
  sim.destroy();
  return withError(compareTraces('insertion-order', reference.trace, run.trace), reference.finalTransforms, run.finalTransforms);
}
