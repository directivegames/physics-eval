import type AmmoNS from 'ammojs-typed/wasm';
import { shapeVolume } from '../../core/geometry.ts';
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

export type AmmoModule = typeof AmmoNS;

const CF_KINEMATIC_OBJECT = 2;
const DISABLE_DEACTIVATION = 4;

interface AmmoBody {
  readonly body: AmmoNS.btRigidBody;
  readonly motionState: AmmoNS.btDefaultMotionState;
  readonly shape: AmmoNS.btCollisionShape;
  /** Objects the shape refers to, freed with the body. */
  readonly extra: unknown[];
  readonly isStatic: boolean;
}

export function createAmmoEngine(A: AmmoModule, packageVersion: string): PhysicsEngine {
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: false,
    ccd: true,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: 1,
    settingsNotes: [
      `ammo.js (Bullet) WASM build from ammojs-typed ${packageVersion}.`,
      'btDiscreteDynamicsWorld with btDbvtBroadphase and btSequentialImpulseConstraintSolver.',
      'solverIterations -> btContactSolverInfo.m_numIterations.',
      'substeps -> stepSimulation(dt / substeps, 0) called `substeps` times (no interpolation).',
      'Bullet always multiplies friction and restitution. For any rule but multiply, each body gets sqrt(value), so a pair ' +
        'combines as the geometric mean: equal to average, min and max for equal values. A restitution max with a 0-restitution partner gives 0.',
      'Mass = density x volume, computed in JS (Bullet takes a mass); convex hull inertia comes from Bullet\'s bounding-box estimate.',
      'Convex hulls keep Bullet\'s default 0.04 m collision margin, which makes them slightly larger.',
      'ccd -> motion threshold and swept-sphere radius from the shape size.',
      'Trimeshes are btBvhTriangleMeshShape and can only be static.',
      'No snapshot: Bullet has no simulation-state serialization in ammo.js.',
    ],
  };
  return {
    key: 'ammo/wasm',
    name: 'Ammo (Bullet)',
    variant: 'wasm',
    version: packageVersion,
    capabilities,
    createWorld: (desc) => new AmmoPhysicsWorld(A, desc),
  };
}

function combinedValue(rule: CombineRule, value: number): number {
  return rule === 'multiply' ? value : Math.sqrt(value);
}

class AmmoPhysicsWorld implements PhysicsWorld {
  private readonly world: AmmoNS.btDiscreteDynamicsWorld;
  private readonly parts: unknown[];
  private bodies: (AmmoBody | null)[] = [];
  private readonly v: AmmoNS.btVector3;
  private readonly v2: AmmoNS.btVector3;
  private readonly q: AmmoNS.btQuaternion;
  private readonly transform: AmmoNS.btTransform;

  private readonly A: AmmoModule;
  private readonly desc: WorldDesc;

  constructor(
    A: AmmoModule,
    desc: WorldDesc,
  ) {
    this.A = A;
    this.desc = desc;
    const configuration = new A.btDefaultCollisionConfiguration();
    const dispatcher = new A.btCollisionDispatcher(configuration);
    const broadphase = new A.btDbvtBroadphase();
    const solver = new A.btSequentialImpulseConstraintSolver();
    this.world = new A.btDiscreteDynamicsWorld(dispatcher, broadphase, solver, configuration);
    this.parts = [solver, broadphase, dispatcher, configuration];
    this.v = new A.btVector3(...desc.gravity);
    this.world.setGravity(this.v);
    this.world.getSolverInfo().set_m_numIterations(desc.solverIterations);
    this.v2 = new A.btVector3(0, 0, 0);
    this.q = new A.btQuaternion(0, 0, 0, 1);
    this.transform = new A.btTransform();
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const A = this.A;
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const { shape, extra } = this.shape(desc.shape);
    const isDynamic = desc.type === 'dynamic';
    const mass = isDynamic ? material.density * shapeVolume(desc.shape) : 0;

    this.setTransform(desc.position, desc.rotation ?? [0, 0, 0, 1]);
    const motionState = new A.btDefaultMotionState(this.transform);
    const inertia = new A.btVector3(0, 0, 0);
    if (isDynamic) shape.calculateLocalInertia(mass, inertia);
    const info = new A.btRigidBodyConstructionInfo(mass, motionState, shape, inertia);
    const body = new A.btRigidBody(info);
    A.destroy(info);
    A.destroy(inertia);

    body.setFriction(combinedValue(this.desc.frictionCombine, material.friction));
    body.setRestitution(combinedValue(this.desc.restitutionCombine, material.restitution));
    body.setDamping(desc.linearDamping ?? 0, desc.angularDamping ?? 0);
    if (desc.type === 'kinematic') body.setCollisionFlags(body.getCollisionFlags() | CF_KINEMATIC_OBJECT);
    if (desc.type === 'kinematic' || (isDynamic && !this.desc.allowSleep)) body.setActivationState(DISABLE_DEACTIVATION);
    if (isDynamic) {
      if (desc.linearVelocity) body.setLinearVelocity(this.vec(desc.linearVelocity));
      if (desc.angularVelocity) body.setAngularVelocity(this.vec(desc.angularVelocity));
      if (desc.ccd) {
        const size = smallestExtent(desc.shape);
        body.setCcdMotionThreshold(size * 0.5);
        body.setCcdSweptSphereRadius(size * 0.4);
      }
    }
    const id = this.bodies.length;
    body.setUserIndex(id);
    this.world.addRigidBody(body);
    this.bodies.push({ body, motionState, shape, extra, isStatic: desc.type === 'static' });
    return id;
  }

  removeBody(id: BodyId): void {
    const entry = this.entry(id);
    this.world.removeRigidBody(entry.body);
    this.free(entry);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) this.world.stepSimulation(dt, 0);
  }

  readTransforms(out: Float32Array): void {
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * TRANSFORM_STRIDE;
      const entry = this.bodies[id];
      if (!entry) {
        out.fill(0, o, o + TRANSFORM_STRIDE);
        out[o + 6] = 1;
        continue;
      }
      const t = entry.body.getWorldTransform();
      const p = t.getOrigin();
      out[o] = p.x();
      out[o + 1] = p.y();
      out[o + 2] = p.z();
      const r = t.getRotation();
      out[o + 3] = r.x();
      out[o + 4] = r.y();
      out[o + 5] = r.z();
      out[o + 6] = r.w();
    }
  }

  readVelocities(out: Float32Array): void {
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const entry = this.bodies[id];
      if (!entry || entry.isStatic) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const l = entry.body.getLinearVelocity();
      out[o] = l.x();
      out[o + 1] = l.y();
      out[o + 2] = l.z();
      const a = entry.body.getAngularVelocity();
      out[o + 3] = a.x();
      out[o + 4] = a.y();
      out[o + 5] = a.z();
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    const body = this.entry(id).body;
    body.activate();
    body.applyCentralImpulse(this.vec(impulse));
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    const body = this.entry(id).body;
    body.activate();
    body.setLinearVelocity(this.vec(velocity));
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    // Bullet reads kinematic poses from the motion state at the start of the next step and
    // derives the body's velocity from the move.
    this.setTransform(position, rotation);
    this.entry(id).motionState.setWorldTransform(this.transform);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const A = this.A;
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      const ox = rays[r] as number;
      const oy = rays[r + 1] as number;
      const oz = rays[r + 2] as number;
      this.v.setValue(ox, oy, oz);
      this.v2.setValue(ox + (rays[r + 3] as number) * maxDistance, oy + (rays[r + 4] as number) * maxDistance, oz + (rays[r + 5] as number) * maxDistance);
      const callback = new A.ClosestRayResultCallback(this.v, this.v2);
      this.world.rayTest(this.v, this.v2, callback);
      const h = i * RAY_HIT_STRIDE;
      if (callback.hasHit()) {
        hits[h] = callback.get_m_closestHitFraction() * maxDistance;
        hits[h + 1] = callback.get_m_collisionObject().getUserIndex();
        hitCount++;
      } else {
        hits[h] = -1;
        hits[h + 1] = -1;
      }
      A.destroy(callback);
    }
    return hitCount;
  }

  destroy(): void {
    const A = this.A;
    for (const entry of this.bodies) {
      if (!entry) continue;
      this.world.removeRigidBody(entry.body);
      this.free(entry);
    }
    A.destroy(this.world);
    for (const part of this.parts) A.destroy(part);
    for (const scratch of [this.v, this.v2, this.q, this.transform]) A.destroy(scratch);
    this.bodies = [];
  }

  private entry(id: BodyId): AmmoBody {
    const entry = this.bodies[id];
    if (!entry) throw new Error(`Ammo: body ${id} does not exist`);
    return entry;
  }

  private free(entry: AmmoBody): void {
    const A = this.A;
    A.destroy(entry.body);
    A.destroy(entry.motionState);
    A.destroy(entry.shape);
    for (const part of entry.extra) A.destroy(part);
  }

  private vec(v: Vec3): AmmoNS.btVector3 {
    this.v.setValue(v[0], v[1], v[2]);
    return this.v;
  }

  private setTransform(position: Vec3, rotation: Quat): void {
    this.transform.setIdentity();
    this.v.setValue(...position);
    this.transform.setOrigin(this.v);
    this.q.setValue(...rotation);
    this.transform.setRotation(this.q);
  }

  /** The Bullet shape, plus objects it refers to that must outlive it (freed with the body). */
  private shape(shape: ShapeDesc): { shape: AmmoNS.btCollisionShape; extra: unknown[] } {
    const A = this.A;
    switch (shape.type) {
      case 'box':
        return { shape: new A.btBoxShape(this.vec(shape.halfExtents)), extra: [] };
      case 'sphere':
        return { shape: new A.btSphereShape(shape.radius), extra: [] };
      case 'capsule':
        return { shape: new A.btCapsuleShape(shape.radius, shape.halfHeight * 2), extra: [] };
      case 'cylinder':
        return { shape: new A.btCylinderShape(this.vec([shape.radius, shape.halfHeight, shape.radius])), extra: [] };
      case 'convex': {
        const hull = new A.btConvexHullShape();
        const count = shape.points.length / 3;
        for (let i = 0; i < count; i++) {
          this.v.setValue(shape.points[i * 3] as number, shape.points[i * 3 + 1] as number, shape.points[i * 3 + 2] as number);
          hull.addPoint(this.v, i === count - 1);
        }
        return { shape: hull, extra: [] };
      }
      case 'trimesh': {
        const mesh = new A.btTriangleMesh(true, false);
        const corner = (index: number, out: AmmoNS.btVector3): AmmoNS.btVector3 => {
          out.setValue(shape.vertices[index * 3] as number, shape.vertices[index * 3 + 1] as number, shape.vertices[index * 3 + 2] as number);
          return out;
        };
        const c = new A.btVector3(0, 0, 0);
        for (let i = 0; i + 2 < shape.indices.length; i += 3) {
          mesh.addTriangle(
            corner(shape.indices[i] as number, this.v),
            corner(shape.indices[i + 1] as number, this.v2),
            corner(shape.indices[i + 2] as number, c),
          );
        }
        A.destroy(c);
        return { shape: new A.btBvhTriangleMeshShape(mesh, true, true), extra: [mesh] };
      }
    }
  }
}

function smallestExtent(shape: ShapeDesc): number {
  switch (shape.type) {
    case 'box':
      return Math.min(...shape.halfExtents);
    case 'sphere':
    case 'capsule':
    case 'cylinder':
      return shape.radius;
    default:
      return 0.1;
  }
}
