import type { FixtureScene, ScriptEvent } from './fixture.ts';
import {
  DEFAULT_WORLD,
  TRANSFORM_STRIDE,
  VELOCITY_STRIDE,
  type BodyId,
  type PhysicsEngine,
  type PhysicsWorld,
  type WorldDesc,
} from './types.ts';

export interface SimulationOptions {
  /**
   * Order in which the initial bodies are inserted, as scene indices. Defaults to scene order.
   * The determinism suite shuffles it to test order sensitivity.
   */
  readonly insertionOrder?: readonly number[];
}

/**
 * Runs one fixture scene on one engine: builds the world, plays the scripted events at their step
 * and reads state back in scene order, whatever order the bodies went in. Benchmarks, determinism
 * checks, tests and the viewer all drive engines through this class.
 */
export class Simulation {
  readonly world: PhysicsWorld;
  readonly worldDesc: WorldDesc;
  /** Scene index to engine body id. */
  readonly ids: BodyId[] = [];
  private stepCount = 0;
  private nextEvent = 0;
  private transformScratch: Float32Array = new Float32Array(0);
  private velocityScratch: Float32Array = new Float32Array(0);

  readonly engine: PhysicsEngine;
  readonly scene: FixtureScene;

  constructor(
    engine: PhysicsEngine,
    scene: FixtureScene,
    options: SimulationOptions = {},
  ) {
    this.engine = engine;
    this.scene = scene;
    this.worldDesc = { ...DEFAULT_WORLD, ...scene.world };
    this.world = engine.createWorld(this.worldDesc);
    const order = options.insertionOrder ?? scene.bodies.map((_, i) => i);
    if (order.length !== scene.bodies.length) throw new Error('insertionOrder must list every body once');
    for (const index of order) {
      const desc = scene.bodies[index];
      if (!desc) throw new Error(`insertionOrder has an unknown body index ${index}`);
      this.ids[index] = this.world.addBody(desc);
    }
  }

  get step(): number {
    return this.stepCount;
  }

  /** Bodies in scene order, including bodies added by events so far. */
  get bodyCount(): number {
    return this.ids.length;
  }

  advance(): void {
    const events = this.scene.events;
    while (this.nextEvent < events.length && (events[this.nextEvent] as ScriptEvent).step <= this.stepCount) {
      this.apply(events[this.nextEvent] as ScriptEvent);
      this.nextEvent++;
    }
    this.world.step();
    this.stepCount++;
  }

  /** Transforms in scene order, `TRANSFORM_STRIDE` floats per body. */
  readTransforms(out: Float32Array = new Float32Array(this.bodyCount * TRANSFORM_STRIDE)): Float32Array {
    this.transformScratch = this.readRemapped(this.transformScratch, out, TRANSFORM_STRIDE, (b) => this.world.readTransforms(b));
    return out;
  }

  /** Velocities in scene order, `VELOCITY_STRIDE` floats per body. */
  readVelocities(out: Float32Array = new Float32Array(this.bodyCount * VELOCITY_STRIDE)): Float32Array {
    this.velocityScratch = this.readRemapped(this.velocityScratch, out, VELOCITY_STRIDE, (b) => this.world.readVelocities(b));
    return out;
  }

  /** Transforms then velocities, in scene order: the state the determinism suite hashes. */
  readState(): Float32Array {
    const n = this.bodyCount;
    const state = new Float32Array(n * (TRANSFORM_STRIDE + VELOCITY_STRIDE));
    this.readTransforms(state.subarray(0, n * TRANSFORM_STRIDE));
    this.readVelocities(state.subarray(n * TRANSFORM_STRIDE));
    return state;
  }

  /** Snapshot of the world plus the script position, or undefined when the engine has none. */
  snapshot(): { data: Uint8Array; step: number; nextEvent: number; bodyIds: BodyId[] } | undefined {
    const data = this.world.snapshot?.();
    return data && { data, step: this.stepCount, nextEvent: this.nextEvent, bodyIds: [...this.ids] };
  }

  /** Restore a `snapshot()` taken from a simulation of the same scene. */
  restore(snapshot: NonNullable<ReturnType<Simulation['snapshot']>>): void {
    if (!this.world.restore) throw new Error(`${this.engine.key} cannot restore snapshots`);
    this.world.restore(snapshot.data);
    this.stepCount = snapshot.step;
    this.nextEvent = snapshot.nextEvent;
    this.ids.length = 0;
    this.ids.push(...snapshot.bodyIds);
  }

  destroy(): void {
    this.world.destroy();
  }

  private apply(event: ScriptEvent): void {
    switch (event.kind) {
      case 'add':
        this.ids.push(this.world.addBody(event.desc));
        return;
      case 'remove':
        this.world.removeBody(this.id(event.body));
        return;
      case 'impulse':
        this.world.applyImpulse(this.id(event.body), event.value);
        return;
      case 'velocity':
        this.world.setLinearVelocity(this.id(event.body), event.value);
        return;
      case 'kinematic':
        this.world.setKinematicTarget(this.id(event.body), event.position, event.rotation);
        return;
    }
  }

  private id(sceneIndex: number): BodyId {
    const id = this.ids[sceneIndex];
    if (id === undefined) throw new Error(`Event refers to body ${sceneIndex}, which does not exist yet`);
    return id;
  }

  private readRemapped(
    scratch: Float32Array,
    out: Float32Array,
    stride: number,
    read: (buffer: Float32Array) => void,
  ): Float32Array {
    const worldCount = this.world.bodyCount;
    if (scratch.length < worldCount * stride) scratch = new Float32Array(worldCount * stride);
    read(scratch);
    for (let i = 0; i < this.ids.length; i++) {
      const from = (this.ids[i] as number) * stride;
      out.set(scratch.subarray(from, from + stride), i * stride);
    }
    return scratch;
  }
}
