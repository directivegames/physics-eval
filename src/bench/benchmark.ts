import type { FixtureParams } from '../core/fixture.ts';
import { hashFloats } from '../core/hash.ts';
import { Simulation } from '../core/simulation.ts';
import { summarize, type TimingStats } from '../core/stats.ts';
import type { Capabilities } from '../core/types.ts';
import { loadEngine } from '../engines/registry.ts';
import { buildScene, fixture } from '../fixtures/index.ts';

export interface BenchOptions {
  readonly engine: string;
  readonly fixture: string;
  readonly params?: Partial<FixtureParams>;
  /** Fresh worlds to build and run. */
  readonly runs: number;
  /** Steps per run whose time is not recorded, so JIT, caches and the first contacts settle. */
  readonly warmup: number;
  /** Steps per run, warm-up included. Defaults to the fixture's own step count. */
  readonly steps?: number;
  /** Seconds one run may take, building included. A run that takes longer stops, and the result is marked too slow. */
  readonly budgetSeconds?: number;
}

/** Set when a run went over the time budget: the engine is too slow on this scene to time in full. */
export interface TooSlow {
  readonly budgetSeconds: number;
  /** Steps done when the budget ran out. */
  readonly step: number;
  /** Mean step time up to then, warm-up included. */
  readonly msPerStep: number;
}

export interface BenchRun {
  readonly buildMs: number;
  readonly step: TimingStats;
  readonly readback: TimingStats;
  readonly finalHash: string;
}

export interface BenchResult {
  readonly engine: string;
  readonly engineVersion: string;
  readonly capabilities: Capabilities;
  readonly fixture: string;
  readonly params: FixtureParams;
  readonly bodies: number;
  readonly steps: number;
  readonly warmup: number;
  /** Import, WASM compile and init. Only meaningful in a fresh process. */
  readonly loadMs: number;
  /**
   * How the process ran TypeScript: 'node' is Node's own type stripping. Results from before
   * 2026-12-07 have no value: they ran under the tsx loader, which rewrote each engine's JavaScript
   * as it loaded, so their load times are too high.
   */
  readonly loader?: 'node';
  readonly runs: readonly BenchRun[];
  /** Every run ended in the same state. */
  readonly runsAgree: boolean;
  /** Present when the scene was too slow to time in full; `runs` is then empty. */
  readonly tooSlow?: TooSlow;
}

/** Benchmark one engine on one fixture in this process. */
export async function runBenchmark(options: BenchOptions): Promise<BenchResult> {
  const loadStart = performance.now();
  const engine = await loadEngine(options.engine);
  const loadMs = performance.now() - loadStart;

  const scene = buildScene(options.fixture, options.params);
  const params = { ...fixture(options.fixture).defaults, ...options.params };
  const steps = options.steps ?? scene.steps;
  const warmup = Math.min(options.warmup, steps - 1);
  const runs: BenchRun[] = [];
  const budgetMs = (options.budgetSeconds ?? Infinity) * 1000;
  let tooSlow: TooSlow | undefined;

  for (let r = 0; r < options.runs && !tooSlow; r++) {
    const buildStart = performance.now();
    const sim = new Simulation(engine, scene);
    const buildMs = performance.now() - buildStart;

    const stepTimes = new Float64Array(steps - warmup);
    const readTimes = new Float64Array(steps - warmup);
    let transforms = new Float32Array(0);
    for (let s = 0; s < steps; s++) {
      const t0 = performance.now();
      sim.advance();
      const t1 = performance.now();
      if (t1 - buildStart > budgetMs) {
        tooSlow = { budgetSeconds: budgetMs / 1000, step: s + 1, msPerStep: (t1 - buildStart - buildMs) / (s + 1) };
        break;
      }
      if (transforms.length !== sim.world.bodyCount * 7) transforms = new Float32Array(sim.world.bodyCount * 7);
      sim.world.readTransforms(transforms);
      const t2 = performance.now();
      if (s >= warmup) {
        stepTimes[s - warmup] = t1 - t0;
        readTimes[s - warmup] = t2 - t1;
      }
    }
    if (tooSlow) {
      sim.destroy();
      break;
    }
    runs.push({
      buildMs,
      step: summarize(stepTimes),
      readback: summarize(readTimes),
      finalHash: hashFloats(sim.readState()),
    });
    sim.destroy();
  }

  return {
    engine: engine.key,
    engineVersion: engine.version,
    capabilities: engine.capabilities,
    fixture: options.fixture,
    params,
    bodies: scene.bodies.length,
    steps,
    warmup,
    loadMs,
    loader: 'node',
    runs: tooSlow ? [] : runs,
    runsAgree: !tooSlow && runs.every((run) => run.finalHash === runs[0]?.finalHash),
    ...(tooSlow ? { tooSlow } : {}),
  };
}
