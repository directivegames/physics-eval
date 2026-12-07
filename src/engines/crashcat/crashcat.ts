import * as C from 'crashcat';
import {
  DEFAULT_MATERIAL,
  RAY_HIT_STRIDE,
  RAY_STRIDE,
  TRANSFORM_STRIDE,
  VELOCITY_STRIDE,
  type BodyDesc,
  type BodyId,
  type Capabilities,
  type CombineRule,
  type PhysicsEngine,
  type PhysicsWorld,
  type Quat,
  type ShapeDesc,
  type Vec3,
  type WorldDesc,
} from '../../core/types.ts';

type CrashcatWorld = ReturnType<typeof C.createWorld>;
type CrashcatBody = ReturnType<typeof C.rigidBody.create>;

const COMBINE: Record<CombineRule, C.MaterialCombineMode> = {
  average: C.MaterialCombineMode.AVERAGE,
  multiply: C.MaterialCombineMode.MULTIPLY,
  min: C.MaterialCombineMode.MIN,
  max: C.MaterialCombineMode.MAX,
};

let registered = false;

/**
 * crashcat: a physics engine written in TypeScript, modelled on Jolt. No WebAssembly: it runs as
 * plain JavaScript, so it has no module to load and compile.
 */
export function createCrashcatEngine(version: string): PhysicsEngine {
  if (!registered) {
    C.registerAll();
    registered = true;
  }
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: true,
    ccd: true,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: 1,
    settingsNotes: [
      'Plain JavaScript (TypeScript), no WebAssembly. Single-threaded.',
      'solverIterations -> settings.solver.velocityIterations; positionIterations stays at its default (2), as for Jolt.',
      'substeps -> step() calls updateWorld `substeps` times with dt / substeps.',
      'frictionCombine and restitutionCombine -> the combine mode of every body, so every pair uses the shared rule.',
      'Box, cylinder and convex shapes keep crashcat\'s default convex radius (rounded edges), as for Jolt.',
      'ccd -> MotionQuality.LINEAR_CAST.',
      'Snapshots are the whole world as JSON (the world is a plain object); restore replaces it.',
    ],
  };
  return {
    key: 'crashcat/js',
    name: 'crashcat',
    variant: 'js',
    version,
    capabilities,
    createWorld: (desc) => new CrashcatPhysicsWorld(desc),
  };
}

class CrashcatPhysicsWorld implements PhysicsWorld {
  private world: CrashcatWorld;
  private readonly moving: number;
  private readonly still: number;
  /** Our body id to crashcat's body id, or -1 once removed. */
  private ids: number[] = [];
  private isStatic: boolean[] = [];
  /** crashcat's body id to ours, for raycast hits. */
  private readonly ourId = new Map<number, BodyId>();
  private readonly rayFilter: ReturnType<typeof C.filter.create>;
  private readonly raySettings = C.createDefaultCastRaySettings();
  private readonly rayCollector = C.createClosestCastRayCollector();

  private readonly desc: WorldDesc;

  constructor(desc: WorldDesc) {
    this.desc = desc;
    const settings = C.createWorldSettings();
    const movingBp = C.addBroadphaseLayer(settings);
    const stillBp = C.addBroadphaseLayer(settings);
    this.moving = C.addObjectLayer(settings, movingBp);
    this.still = C.addObjectLayer(settings, stillBp);
    C.enableCollision(settings, this.moving, this.still);
    C.enableCollision(settings, this.moving, this.moving);
    settings.gravity = [...desc.gravity];
    settings.solver.velocityIterations = desc.solverIterations;
    settings.sleeping.allowSleeping = desc.allowSleep;
    this.world = C.createWorld(settings);
    this.rayFilter = C.filter.create(settings.layers);
  }

  get bodyCount(): number {
    return this.ids.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const motionType =
      desc.type === 'static' ? C.MotionType.STATIC : desc.type === 'kinematic' ? C.MotionType.KINEMATIC : C.MotionType.DYNAMIC;
    const body = C.rigidBody.create(this.world, {
      shape: this.createShape(desc.shape, material.density),
      motionType,
      objectLayer: desc.type === 'static' ? this.still : this.moving,
      position: [...desc.position],
      quaternion: desc.rotation ? [...desc.rotation] : [0, 0, 0, 1],
      friction: material.friction,
      restitution: material.restitution,
      frictionCombineMode: COMBINE[this.desc.frictionCombine],
      restitutionCombineMode: COMBINE[this.desc.restitutionCombine],
      linearDamping: desc.linearDamping ?? 0,
      angularDamping: desc.angularDamping ?? 0,
      allowSleeping: this.desc.allowSleep,
      motionQuality: desc.ccd ? C.MotionQuality.LINEAR_CAST : C.MotionQuality.DISCRETE,
    });
    if (desc.linearVelocity) C.rigidBody.setLinearVelocity(this.world, body, [...desc.linearVelocity]);
    if (desc.angularVelocity) C.rigidBody.setAngularVelocity(this.world, body, [...desc.angularVelocity]);
    const id = this.ids.length;
    this.ids.push(body.id);
    this.isStatic.push(desc.type === 'static');
    this.ourId.set(body.id, id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    C.rigidBody.remove(this.world, body);
    this.ourId.delete(this.ids[id] as number);
    this.ids[id] = -1;
  }

  isAlive(id: BodyId): boolean {
    return (this.ids[id] ?? -1) >= 0;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) C.updateWorld(this.world, undefined, dt);
  }

  readTransforms(out: Float32Array): void {
    for (let id = 0; id < this.ids.length; id++) {
      const o = id * TRANSFORM_STRIDE;
      const body = this.find(id);
      if (!body) {
        out.fill(0, o, o + TRANSFORM_STRIDE);
        out[o + 6] = 1;
        continue;
      }
      const p = body.position;
      const q = body.quaternion;
      out[o] = p[0];
      out[o + 1] = p[1];
      out[o + 2] = p[2];
      out[o + 3] = q[0];
      out[o + 4] = q[1];
      out[o + 5] = q[2];
      out[o + 6] = q[3];
    }
  }

  readVelocities(out: Float32Array): void {
    for (let id = 0; id < this.ids.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.find(id);
      if (!body || this.isStatic[id]) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const lv = body.motionProperties.linearVelocity;
      const av = body.motionProperties.angularVelocity;
      out[o] = lv[0];
      out[o + 1] = lv[1];
      out[o + 2] = lv[2];
      out[o + 3] = av[0];
      out[o + 4] = av[1];
      out[o + 5] = av[2];
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    const body = this.body(id);
    if (body.sleeping) C.rigidBody.wake(this.world, body);
    C.rigidBody.addImpulse(this.world, body, [...impulse]);
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    C.rigidBody.setLinearVelocity(this.world, this.body(id), [...velocity]);
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    C.rigidBody.moveKinematic(this.body(id), [...position], [...rotation], this.desc.dt);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const count = Math.floor(rays.length / RAY_STRIDE);
    const collector = this.rayCollector;
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      collector.reset();
      C.castRay(
        this.world,
        collector,
        this.raySettings,
        [rays[r] as number, rays[r + 1] as number, rays[r + 2] as number],
        [rays[r + 3] as number, rays[r + 4] as number, rays[r + 5] as number],
        maxDistance,
        this.rayFilter,
      );
      const h = i * RAY_HIT_STRIDE;
      const id = collector.hit.status === C.CastRayStatus.COLLIDING ? this.ourId.get(collector.hit.bodyIdB) : undefined;
      if (id !== undefined) {
        hits[h] = collector.hit.fraction * maxDistance;
        hits[h + 1] = id;
        hitCount++;
      } else {
        hits[h] = -1;
        hits[h + 1] = -1;
      }
    }
    return hitCount;
  }

  snapshot(): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(this.world));
  }

  restore(data: Uint8Array): void {
    this.world = JSON.parse(new TextDecoder().decode(data)) as CrashcatWorld;
  }

  destroy(): void {
    this.ids = [];
    this.isStatic = [];
    this.ourId.clear();
  }

  private find(id: BodyId): CrashcatBody | undefined {
    const cid = this.ids[id] ?? -1;
    return cid < 0 ? undefined : (C.rigidBody.get(this.world, cid) ?? undefined);
  }

  private body(id: BodyId): CrashcatBody {
    const body = this.find(id);
    if (!body) throw new Error(`crashcat: body ${id} does not exist`);
    return body;
  }

  private createShape(shape: ShapeDesc, density: number): C.Shape {
    switch (shape.type) {
      case 'box':
        return C.box.create({ halfExtents: [...shape.halfExtents], density });
      case 'sphere':
        return C.sphere.create({ radius: shape.radius, density });
      case 'capsule':
        return C.capsule.create({ halfHeightOfCylinder: shape.halfHeight, radius: shape.radius, density });
      case 'cylinder':
        return C.cylinder.create({ halfHeight: shape.halfHeight, radius: shape.radius, density });
      case 'convex':
        return C.convexHull.create({ positions: Array.from(shape.points), density });
      case 'trimesh':
        return C.triangleMesh.create({ positions: Array.from(shape.vertices), indices: Array.from(shape.indices) });
    }
  }
}
