/**
 * The engine-neutral description of a physics scene and the interface every engine adapter implements.
 *
 * Conventions shared by every adapter:
 * - Right-handed, Y up, metres, kilograms, seconds.
 * - Quaternions are `[x, y, z, w]`.
 * - Capsules and cylinders are aligned with their local Y axis.
 * - One `PhysicsWorld.step()` advances the world by exactly `WorldDesc.dt`.
 */

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];

export type ShapeDesc =
  | { readonly type: 'box'; readonly halfExtents: Vec3 }
  | { readonly type: 'sphere'; readonly radius: number }
  | { readonly type: 'capsule'; readonly halfHeight: number; readonly radius: number }
  | { readonly type: 'cylinder'; readonly halfHeight: number; readonly radius: number }
  | { readonly type: 'convex'; readonly points: Float32Array }
  | { readonly type: 'trimesh'; readonly vertices: Float32Array; readonly indices: Uint32Array };

export type ShapeType = ShapeDesc['type'];

export type BodyType = 'static' | 'dynamic' | 'kinematic';

export interface MaterialDesc {
  readonly friction: number;
  readonly restitution: number;
  /** kg/m³. Ignored for static and kinematic bodies. */
  readonly density: number;
}

export interface BodyDesc {
  readonly type: BodyType;
  readonly shape: ShapeDesc;
  readonly position: Vec3;
  readonly rotation?: Quat;
  readonly material?: Partial<MaterialDesc>;
  readonly linearVelocity?: Vec3;
  readonly angularVelocity?: Vec3;
  readonly linearDamping?: number;
  readonly angularDamping?: number;
  /** Continuous collision detection for fast bodies. */
  readonly ccd?: boolean;
}

/**
 * How two materials combine. Engines default to different rules (Rapier: average, Jolt: geometric
 * mean, Bullet: multiply), so the world states one and each adapter maps it as closely as it can.
 * Jolt cannot change its rule from JS, and Bullet can only multiply; both reach the geometric mean.
 * Average, min, max and geometric mean agree whenever the two values are equal, so `average` is the
 * default that every engine matches for same-material contacts.
 */
export type CombineRule = 'multiply' | 'average' | 'min' | 'max';

export interface WorldDesc {
  readonly gravity: Vec3;
  /** Fixed timestep in seconds for one `step()`. */
  readonly dt: number;
  /** Velocity solver iterations. Each adapter maps this to its closest setting. */
  readonly solverIterations: number;
  /** Internal substeps per `step()`. 1 means none. */
  readonly substeps: number;
  readonly allowSleep: boolean;
  readonly frictionCombine: CombineRule;
  readonly restitutionCombine: CombineRule;
}

export const DEFAULT_WORLD: WorldDesc = {
  gravity: [0, -9.81, 0],
  dt: 1 / 60,
  solverIterations: 4,
  substeps: 1,
  allowSleep: false,
  frictionCombine: 'average',
  restitutionCombine: 'max',
};

export const DEFAULT_MATERIAL: MaterialDesc = { friction: 0.5, restitution: 0, density: 1000 };

/** Opaque per-world body id. Ids are dense, start at 0, follow insertion order and are never reused. */
export type BodyId = number;

/** Floats per body written by `readTransforms`: position xyz, rotation xyzw. */
export const TRANSFORM_STRIDE = 7;
/** Floats per body written by `readVelocities`: linear xyz, angular xyz. */
export const VELOCITY_STRIDE = 6;
/** Floats per ray read by `raycastBatch`: origin xyz, unit direction xyz. */
export const RAY_STRIDE = 6;
/** Floats per ray written by `raycastBatch`: hit distance (or -1), body id (or -1). */
export const RAY_HIT_STRIDE = 2;

/** What an adapter supports and how it mapped the shared settings. Reported with every result. */
export interface Capabilities {
  readonly shapes: readonly ShapeType[];
  readonly snapshot: boolean;
  readonly ccd: boolean;
  readonly kinematic: boolean;
  /** The build claims cross-platform bit-exact results. */
  readonly crossPlatformDeterministic: boolean;
  readonly threads: number;
  /** Free-form notes on how `WorldDesc` maps to the engine's own settings, and what does not map. */
  readonly settingsNotes: readonly string[];
}

export interface PhysicsWorld {
  /** Number of ids handed out so far, including removed bodies. */
  readonly bodyCount: number;
  addBody(desc: BodyDesc): BodyId;
  removeBody(id: BodyId): void;
  isAlive(id: BodyId): boolean;

  /** Advance by one `WorldDesc.dt`. */
  step(): void;

  /**
   * Write `TRANSFORM_STRIDE` floats for every id in `[0, bodyCount)` into `out`.
   * Removed bodies write position 0 and the identity rotation.
   */
  readTransforms(out: Float32Array): void;
  /** Like `readTransforms`, with `VELOCITY_STRIDE` floats per id. Static and removed bodies write zeros. */
  readVelocities(out: Float32Array): void;

  applyImpulse(id: BodyId, impulse: Vec3): void;
  setLinearVelocity(id: BodyId, velocity: Vec3): void;
  /** Move a kinematic body to this pose by the end of the next step. */
  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void;

  /**
   * Cast `rays.length / RAY_STRIDE` rays, each up to `maxDistance`, and write `RAY_HIT_STRIDE`
   * floats per ray into `hits`. Returns the number of rays that hit something.
   */
  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number;

  /** Full world state, when `Capabilities.snapshot` is true. */
  snapshot?(): Uint8Array;
  restore?(data: Uint8Array): void;

  destroy(): void;
}

export interface PhysicsEngine {
  /** Registry key, such as `rapier/simd`. */
  readonly key: string;
  readonly name: string;
  readonly variant: string;
  /** Version reported by the engine itself, or its package version. */
  readonly version: string;
  readonly capabilities: Capabilities;
  createWorld(desc: WorldDesc): PhysicsWorld;
}
