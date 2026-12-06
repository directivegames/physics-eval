import type { BodyDesc, Quat, Vec3, WorldDesc } from './types.ts';

/**
 * A scripted input. `body` is the index into the scene's body list, where bodies added by `add`
 * events follow the initial bodies in event order.
 */
export type ScriptEvent =
  | { readonly step: number; readonly kind: 'impulse'; readonly body: number; readonly value: Vec3 }
  | { readonly step: number; readonly kind: 'velocity'; readonly body: number; readonly value: Vec3 }
  | { readonly step: number; readonly kind: 'kinematic'; readonly body: number; readonly position: Vec3; readonly rotation: Quat }
  | { readonly step: number; readonly kind: 'add'; readonly desc: BodyDesc }
  | { readonly step: number; readonly kind: 'remove'; readonly body: number };

export interface FixtureParams {
  /** Size knob. Its meaning is per fixture (bodies, rows, dominoes). */
  readonly count: number;
  readonly seed: number;
}

/** A fully built scene: plain data, the same for every engine. */
export interface FixtureScene {
  readonly world: Partial<WorldDesc>;
  readonly bodies: readonly BodyDesc[];
  /** Sorted by step. */
  readonly events: readonly ScriptEvent[];
  /** Steps a benchmark or determinism run should take. */
  readonly steps: number;
  readonly camera: { readonly position: Vec3; readonly target: Vec3 };
}

export interface Fixture {
  readonly id: string;
  readonly description: string;
  /** What the fixture is meant to stress. */
  readonly focus: 'stability' | 'throughput' | 'joints' | 'queries' | 'churn' | 'correctness';
  readonly defaults: FixtureParams;
  build(params: FixtureParams): FixtureScene;
}
