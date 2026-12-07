import type RAPIER_NS from '@dimforge/rapier3d-compat';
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

/** The three Rapier packages share one JS API; only the WASM inside differs. */
export type RapierModule = typeof RAPIER_NS;
type RapierWorld = InstanceType<RapierModule['World']>;
type RapierBody = ReturnType<RapierWorld['createRigidBody']>;

export type RapierVariant = 'compat' | 'simd' | 'deterministic';

const VARIANT_NOTES: Record<RapierVariant, string> = {
  compat: 'Default WASM build.',
  simd: 'WASM SIMD build. Not bit-exact across platforms.',
  deterministic: 'enhanced-determinism build: IEEE-754 software maths, bit-exact across platforms, slower.',
};

export function createRapierEngine(R: RapierModule, variant: RapierVariant): PhysicsEngine {
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: true,
    ccd: true,
    kinematic: true,
    crossPlatformDeterministic: variant === 'deterministic',
    threads: 1,
    settingsNotes: [
      VARIANT_NOTES[variant],
      'solverIterations -> IntegrationParameters.numSolverIterations.',
      'substeps -> step() calls world.step() `substeps` times with dt / substeps.',
      'Combine rules are set on every collider; Rapier picks the larger rule of the pair, so equal rules give the shared rule.',
      'Raycasts see the broad phase as of the last step.',
    ],
  };
  return {
    key: `rapier/${variant}`,
    name: 'Rapier',
    variant,
    version: R.version(),
    capabilities,
    createWorld: (desc) => new RapierPhysicsWorld(R, desc),
  };
}

function combineRule(R: RapierModule, rule: CombineRule): RAPIER_NS.CoefficientCombineRule {
  switch (rule) {
    case 'average':
      return R.CoefficientCombineRule.Average;
    case 'min':
      return R.CoefficientCombineRule.Min;
    case 'multiply':
      return R.CoefficientCombineRule.Multiply;
    case 'max':
      return R.CoefficientCombineRule.Max;
  }
}

class RapierPhysicsWorld implements PhysicsWorld {
  private world: RapierWorld;
  /** Body id to Rapier body, or null once removed. */
  private bodies: (RapierBody | null)[] = [];
  /** Rapier body handle to body id, for raycast hits. */
  private idByHandle = new Map<number, BodyId>();
  private readonly frictionRule: RAPIER_NS.CoefficientCombineRule;
  private readonly restitutionRule: RAPIER_NS.CoefficientCombineRule;

  private readonly R: RapierModule;
  private readonly desc: WorldDesc;

  constructor(
    R: RapierModule,
    desc: WorldDesc,
  ) {
    this.R = R;
    this.desc = desc;
    this.world = new R.World({ x: desc.gravity[0], y: desc.gravity[1], z: desc.gravity[2] });
    this.configure();
    this.frictionRule = combineRule(R, desc.frictionCombine);
    this.restitutionRule = combineRule(R, desc.restitutionCombine);
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const R = this.R;
    const bodyDesc =
      desc.type === 'static'
        ? R.RigidBodyDesc.fixed()
        : desc.type === 'kinematic'
          ? R.RigidBodyDesc.kinematicPositionBased()
          : R.RigidBodyDesc.dynamic();
    const [px, py, pz] = desc.position;
    bodyDesc.setTranslation(px, py, pz);
    if (desc.rotation) bodyDesc.setRotation(quat(desc.rotation));
    if (desc.linearVelocity) bodyDesc.setLinvel(...desc.linearVelocity);
    if (desc.angularVelocity) bodyDesc.setAngvel(vec(desc.angularVelocity));
    if (desc.linearDamping !== undefined) bodyDesc.setLinearDamping(desc.linearDamping);
    if (desc.angularDamping !== undefined) bodyDesc.setAngularDamping(desc.angularDamping);
    bodyDesc.setCanSleep(this.desc.allowSleep);
    if (desc.ccd) bodyDesc.setCcdEnabled(true);

    const body = this.world.createRigidBody(bodyDesc);
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const colliderDesc = this.colliderDesc(desc.shape)
      .setFriction(material.friction)
      .setRestitution(material.restitution)
      .setDensity(material.density)
      .setFrictionCombineRule(this.frictionRule)
      .setRestitutionCombineRule(this.restitutionRule);
    this.world.createCollider(colliderDesc, body);

    const id = this.bodies.length;
    this.bodies.push(body);
    this.idByHandle.set(body.handle, id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    this.idByHandle.delete(body.handle);
    this.world.removeRigidBody(body);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    for (let i = 0; i < substeps; i++) this.world.step();
  }

  readTransforms(out: Float32Array): void {
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * TRANSFORM_STRIDE;
      const body = this.bodies[id];
      if (!body) {
        out.fill(0, o, o + TRANSFORM_STRIDE);
        out[o + 6] = 1;
        continue;
      }
      const t = body.translation();
      const r = body.rotation();
      out[o] = t.x;
      out[o + 1] = t.y;
      out[o + 2] = t.z;
      out[o + 3] = r.x;
      out[o + 4] = r.y;
      out[o + 5] = r.z;
      out[o + 6] = r.w;
    }
  }

  readVelocities(out: Float32Array): void {
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.bodies[id];
      if (!body || body.isFixed()) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const l = body.linvel();
      const a = body.angvel();
      out[o] = l.x;
      out[o + 1] = l.y;
      out[o + 2] = l.z;
      out[o + 3] = a.x;
      out[o + 4] = a.y;
      out[o + 5] = a.z;
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    this.body(id).applyImpulse(vec(impulse), true);
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    this.body(id).setLinvel(vec(velocity), true);
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    const body = this.body(id);
    body.setNextKinematicTranslation(vec(position));
    body.setNextKinematicRotation(quat(rotation));
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const ray = new this.R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      ray.origin = { x: rays[r] as number, y: rays[r + 1] as number, z: rays[r + 2] as number };
      ray.dir = { x: rays[r + 3] as number, y: rays[r + 4] as number, z: rays[r + 5] as number };
      const hit = this.world.castRay(ray, maxDistance, true);
      const h = i * RAY_HIT_STRIDE;
      const parent = hit?.collider.parent();
      const id = parent ? this.idByHandle.get(parent.handle) : undefined;
      if (hit && id !== undefined) {
        hits[h] = hit.timeOfImpact;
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
    return this.world.takeSnapshot();
  }

  restore(data: Uint8Array): void {
    const restored = this.R.World.restoreSnapshot(data);
    this.world.free();
    this.world = restored;
    this.configure();
    // The snapshot keeps body handles, so refresh the JS wrappers.
    this.bodies = this.bodies.map((body) => (body ? this.world.getRigidBody(body.handle) : null));
  }

  destroy(): void {
    this.world.free();
    this.bodies = [];
    this.idByHandle.clear();
  }

  private configure(): void {
    const substeps = Math.max(1, this.desc.substeps);
    this.world.timestep = this.desc.dt / substeps;
    this.world.integrationParameters.numSolverIterations = this.desc.solverIterations;
  }

  private body(id: BodyId): RapierBody {
    const body = this.bodies[id];
    if (!body) throw new Error(`Rapier: body ${id} does not exist`);
    return body;
  }

  private colliderDesc(shape: ShapeDesc): RAPIER_NS.ColliderDesc {
    const C = this.R.ColliderDesc;
    switch (shape.type) {
      case 'box':
        return C.cuboid(...shape.halfExtents);
      case 'sphere':
        return C.ball(shape.radius);
      case 'capsule':
        return C.capsule(shape.halfHeight, shape.radius);
      case 'cylinder':
        return C.cylinder(shape.halfHeight, shape.radius);
      case 'convex': {
        const desc = C.convexHull(shape.points);
        if (!desc) throw new Error('Rapier: convex hull could not be built from the points');
        return desc;
      }
      case 'trimesh':
        return C.trimesh(shape.vertices, shape.indices);
    }
  }
}

function vec(v: Vec3): { x: number; y: number; z: number } {
  return { x: v[0], y: v[1], z: v[2] };
}

function quat(q: Quat): { x: number; y: number; z: number; w: number } {
  return { x: q[0], y: q[1], z: q[2], w: q[3] };
}
