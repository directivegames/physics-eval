import type PhysXNS from 'physx-js-webidl';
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

export type PhysXModule = Awaited<ReturnType<typeof PhysXNS>>;
type Actor = PhysXNS.PxRigidStatic | PhysXNS.PxRigidDynamic;

export type PhysXVariant = 'pgs' | 'tgs' | 'tgs-det';

const VARIANT_NOTES: Record<PhysXVariant, string> = {
  pgs: 'PGS solver (the PhysX default).',
  tgs: 'TGS solver.',
  'tgs-det': 'TGS solver with eENABLE_ENHANCED_DETERMINISM.',
};

/** Segments used to approximate a cylinder with a convex mesh. */
const CYLINDER_SEGMENTS = 24;
/** PhysX capsules and cylinders run along local X; this turns them to run along Y. */
const X_TO_Y: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];

/** Objects shared by every world: PhysX allows one foundation per process. */
interface PhysXSdk {
  readonly P: PhysXModule;
  readonly physics: PhysXNS.PxPhysics;
  readonly cooking: PhysXNS.PxCookingParams;
}

let sdk: PhysXSdk | undefined;

function getSdk(P: PhysXModule): PhysXSdk {
  if (sdk) return sdk;
  const version = P.PHYSICS_VERSION;
  const allocator = new P.PxDefaultAllocator();
  const errorCallback = new P.PxDefaultErrorCallback();
  const foundation = P.CreateFoundation(version, allocator, errorCallback);
  const tolerances = new P.PxTolerancesScale();
  const physics = P.CreatePhysics(version, foundation, tolerances);
  const cooking = new P.PxCookingParams(tolerances);
  sdk = { P, physics, cooking };
  return sdk;
}

export function physxVersionString(P: PhysXModule): string {
  const v = P.PHYSICS_VERSION;
  return `${(v >> 24) & 0xff}.${(v >> 16) & 0xff}.${(v >> 8) & 0xff}`;
}

export function createPhysXEngine(P: PhysXModule, variant: PhysXVariant, packageVersion: string): PhysicsEngine {
  const shared = getSdk(P);
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: false,
    ccd: true,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: 1,
    settingsNotes: [
      VARIANT_NOTES[variant],
      `physx-js-webidl ${packageVersion}, single-threaded CPU dispatcher.`,
      'solverIterations -> setSolverIterationCounts(minPositionIters = solverIterations, minVelocityIters = 1).',
      'substeps -> simulate/fetchResults called `substeps` times with dt / substeps.',
      'Combine rules map to PxCombineMode on every material; PhysX uses the higher-priority mode of the pair.',
      `Cylinders are cooked as ${CYLINDER_SEGMENTS}-sided convex meshes.`,
      'ccd -> speculative CCD (eENABLE_SPECULATIVE_CCD); swept CCD needs a custom filter shader.',
      'allowSleep false -> sleep threshold 0 on every dynamic body.',
      'Max angular velocity raised from 100 to 1000 rad/s.',
      'No snapshot: PhysX has no full simulation-state serialization.',
    ],
  };
  return {
    key: `physx/${variant}`,
    name: 'PhysX',
    variant,
    version: physxVersionString(P),
    capabilities,
    createWorld: (desc) => new PhysXPhysicsWorld(shared, variant, desc),
  };
}

class PhysXPhysicsWorld implements PhysicsWorld {
  private readonly P: PhysXModule;
  private readonly scene: PhysXNS.PxScene;
  private readonly dispatcher: PhysXNS.PxDefaultCpuDispatcher;
  private actors: (Actor | null)[] = [];
  private dynamic: boolean[] = [];
  /** Actor pointer to body id, for raycast hits. */
  private idByPointer = new Map<number, BodyId>();
  private materials = new Map<string, PhysXNS.PxMaterial>();
  private readonly shapeFlags: PhysXNS.PxShapeFlags;
  private readonly filterData: PhysXNS.PxFilterData;

  private readonly v: PhysXNS.PxVec3;
  private readonly v2: PhysXNS.PxVec3;
  private readonly q: PhysXNS.PxQuat;
  private readonly pose: PhysXNS.PxTransform;
  private readonly rayHit: PhysXNS.PxRaycastBuffer10;

  private readonly sdk: PhysXSdk;
  private readonly desc: WorldDesc;

  constructor(
    sdk: PhysXSdk,
    variant: PhysXVariant,
    desc: WorldDesc,
  ) {
    this.sdk = sdk;
    this.desc = desc;
    const P = (this.P = sdk.P);
    const tolerances = new P.PxTolerancesScale();
    const sceneDesc = new P.PxSceneDesc(tolerances);
    P.destroy(tolerances);
    const gravity = new P.PxVec3(...desc.gravity);
    sceneDesc.gravity = gravity;
    P.destroy(gravity);
    this.dispatcher = P.DefaultCpuDispatcherCreate(0);
    sceneDesc.cpuDispatcher = this.dispatcher;
    sceneDesc.filterShader = P.DefaultFilterShader();
    sceneDesc.solverType = variant === 'pgs' ? P.PxSolverTypeEnum.ePGS : P.PxSolverTypeEnum.eTGS;
    if (variant === 'tgs-det') sceneDesc.flags.raise(P.PxSceneFlagEnum.eENABLE_ENHANCED_DETERMINISM);
    this.scene = sdk.physics.createScene(sceneDesc);
    P.destroy(sceneDesc);

    this.shapeFlags = new P.PxShapeFlags(P.PxShapeFlagEnum.eSCENE_QUERY_SHAPE | P.PxShapeFlagEnum.eSIMULATION_SHAPE);
    this.v = new P.PxVec3();
    this.v2 = new P.PxVec3();
    this.q = new P.PxQuat(0, 0, 0, 1);
    this.pose = new P.PxTransform(P.PxIDENTITYEnum.PxIdentity);
    this.rayHit = new P.PxRaycastBuffer10();
    this.filterData = new P.PxFilterData(1, 1, 0, 0);
  }

  get bodyCount(): number {
    return this.actors.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const P = this.P;
    const physics = this.sdk.physics;
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    this.setPose(desc.position, desc.rotation ?? [0, 0, 0, 1]);

    const isDynamic = desc.type !== 'static';
    const actor: Actor = isDynamic ? physics.createRigidDynamic(this.pose) : physics.createRigidStatic(this.pose);
    const geometry = this.geometry(desc.shape);
    const shape = physics.createShape(geometry.geometry, this.material(material.friction, material.restitution), true, this.shapeFlags);
    // The bindings' DefaultFilterShader only collides shapes whose filter words overlap
    // ((a.word0 & b.word1) && (b.word0 & a.word1)), and new shapes have all-zero filter data.
    shape.setSimulationFilterData(this.filterData);
    if (desc.shape.type === 'capsule') {
      this.setPose([0, 0, 0], X_TO_Y);
      shape.setLocalPose(this.pose);
    }
    actor.attachShape(shape);
    shape.release();
    geometry.release();

    if (isDynamic) {
      const body = actor as PhysXNS.PxRigidDynamic;
      if (desc.type === 'kinematic') body.setRigidBodyFlag(P.PxRigidBodyFlagEnum.eKINEMATIC, true);
      // The bindings put static methods on the prototype; the typings declare them as static.
      (P.PxRigidBodyExt.prototype as unknown as typeof P.PxRigidBodyExt).updateMassAndInertia(body, material.density);
      body.setSolverIterationCounts(this.desc.solverIterations, 1);
      body.setLinearDamping(desc.linearDamping ?? 0);
      body.setAngularDamping(desc.angularDamping ?? 0);
      body.setMaxAngularVelocity(1000);
      if (!this.desc.allowSleep) body.setSleepThreshold(0);
      if (desc.ccd) body.setRigidBodyFlag(P.PxRigidBodyFlagEnum.eENABLE_SPECULATIVE_CCD, true);
      if (desc.type === 'dynamic') {
        if (desc.linearVelocity) body.setLinearVelocity(this.vec(desc.linearVelocity));
        if (desc.angularVelocity) body.setAngularVelocity(this.vec(desc.angularVelocity));
      }
    }
    this.scene.addActor(actor);

    const id = this.actors.length;
    this.actors.push(actor);
    this.dynamic.push(desc.type === 'dynamic');
    this.idByPointer.set(pointer(actor), id);
    return id;
  }

  removeBody(id: BodyId): void {
    const actor = this.actor(id);
    this.idByPointer.delete(pointer(actor));
    this.scene.removeActor(actor);
    actor.release();
    this.actors[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.actors[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) {
      this.scene.simulate(dt);
      this.scene.fetchResults(true);
    }
  }

  readTransforms(out: Float32Array): void {
    for (let id = 0; id < this.actors.length; id++) {
      const o = id * TRANSFORM_STRIDE;
      const actor = this.actors[id];
      if (!actor) {
        out.fill(0, o, o + TRANSFORM_STRIDE);
        out[o + 6] = 1;
        continue;
      }
      const pose = actor.getGlobalPose();
      const p = pose.p;
      const q = pose.q;
      out[o] = p.x;
      out[o + 1] = p.y;
      out[o + 2] = p.z;
      out[o + 3] = q.x;
      out[o + 4] = q.y;
      out[o + 5] = q.z;
      out[o + 6] = q.w;
    }
  }

  readVelocities(out: Float32Array): void {
    for (let id = 0; id < this.actors.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const actor = this.actors[id];
      if (!actor || !(actor as PhysXNS.PxRigidDynamic).getLinearVelocity) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const body = actor as PhysXNS.PxRigidDynamic;
      const l = body.getLinearVelocity();
      out[o] = l.x;
      out[o + 1] = l.y;
      out[o + 2] = l.z;
      const a = body.getAngularVelocity();
      out[o + 3] = a.x;
      out[o + 4] = a.y;
      out[o + 5] = a.z;
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    this.dynamicBody(id).addForce(this.vec(impulse), this.P.PxForceModeEnum.eIMPULSE, true);
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    this.dynamicBody(id).setLinearVelocity(this.vec(velocity), true);
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    this.setPose(position, rotation);
    this.dynamicBody(id).setKinematicTarget(this.pose);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      this.v.x = rays[r] as number;
      this.v.y = rays[r + 1] as number;
      this.v.z = rays[r + 2] as number;
      this.v2.x = rays[r + 3] as number;
      this.v2.y = rays[r + 4] as number;
      this.v2.z = rays[r + 5] as number;
      const h = i * RAY_HIT_STRIDE;
      // With no query filter callback these bindings report hits as touches, not a block, so take
      // the nearest of all hits.
      let best: PhysXNS.PxRaycastHit | undefined;
      if (this.scene.raycast(this.v, this.v2, maxDistance, this.rayHit)) {
        const n = this.rayHit.getNbAnyHits();
        for (let k = 0; k < n; k++) {
          const hit = this.rayHit.getAnyHit(k);
          if (!best || hit.distance < best.distance) best = hit;
        }
      }
      const id = best ? this.idByPointer.get(pointer(best.actor)) : undefined;
      if (best && id !== undefined) {
        hits[h] = best.distance;
        hits[h + 1] = id;
        hitCount++;
      } else {
        hits[h] = -1;
        hits[h + 1] = -1;
      }
    }
    return hitCount;
  }

  destroy(): void {
    const P = this.P;
    for (const actor of this.actors) {
      if (!actor) continue;
      this.scene.removeActor(actor);
      actor.release();
    }
    this.scene.release();
    P.destroy(this.dispatcher);
    for (const material of this.materials.values()) material.release();
    for (const scratch of [this.shapeFlags, this.filterData, this.v, this.v2, this.q, this.pose, this.rayHit]) P.destroy(scratch);
    this.actors = [];
    this.idByPointer.clear();
    this.materials.clear();
  }

  private actor(id: BodyId): Actor {
    const actor = this.actors[id];
    if (!actor) throw new Error(`PhysX: body ${id} does not exist`);
    return actor;
  }

  private dynamicBody(id: BodyId): PhysXNS.PxRigidDynamic {
    return this.actor(id) as PhysXNS.PxRigidDynamic;
  }

  private vec(v: Vec3): PhysXNS.PxVec3 {
    this.v.x = v[0];
    this.v.y = v[1];
    this.v.z = v[2];
    return this.v;
  }

  private setPose(position: Vec3, rotation: Quat): void {
    const p = this.pose.p;
    p.x = position[0];
    p.y = position[1];
    p.z = position[2];
    this.pose.p = p;
    const q = this.pose.q;
    q.x = rotation[0];
    q.y = rotation[1];
    q.z = rotation[2];
    q.w = rotation[3];
    this.pose.q = q;
  }

  private material(friction: number, restitution: number): PhysXNS.PxMaterial {
    const key = `${friction}/${restitution}`;
    let material = this.materials.get(key);
    if (!material) {
      material = this.sdk.physics.createMaterial(friction, friction, restitution);
      material.setFrictionCombineMode(combineMode(this.P, this.desc.frictionCombine));
      material.setRestitutionCombineMode(combineMode(this.P, this.desc.restitutionCombine));
      this.materials.set(key, material);
    }
    return material;
  }

  /** A geometry for the shape, and how to free it (and any cooked mesh) once a PxShape holds it. */
  private geometry(shape: ShapeDesc): { geometry: PhysXNS.PxGeometry; release(): void } {
    const P = this.P;
    const plain = (geometry: PhysXNS.PxGeometry) => ({ geometry, release: () => P.destroy(geometry) });
    switch (shape.type) {
      case 'box':
        return plain(new P.PxBoxGeometry(...shape.halfExtents));
      case 'sphere':
        return plain(new P.PxSphereGeometry(shape.radius));
      case 'capsule':
        return plain(new P.PxCapsuleGeometry(shape.radius, shape.halfHeight));
      case 'cylinder':
        return this.convexGeometry(cylinderPoints(shape.halfHeight, shape.radius));
      case 'convex':
        return this.convexGeometry(shape.points);
      case 'trimesh':
        return this.meshGeometry(shape.vertices, shape.indices);
    }
  }

  private convexGeometry(points: Float32Array): { geometry: PhysXNS.PxGeometry; release(): void } {
    const P = this.P;
    const list = new P.PxArray_PxVec3(points.length / 3);
    for (let i = 0; i < points.length / 3; i++) {
      this.v.x = points[i * 3] as number;
      this.v.y = points[i * 3 + 1] as number;
      this.v.z = points[i * 3 + 2] as number;
      list.set(i, this.v);
    }
    const desc = new P.PxConvexMeshDesc();
    desc.points.count = points.length / 3;
    desc.points.stride = 12;
    desc.points.data = list.begin();
    desc.flags = new P.PxConvexFlags(P.PxConvexFlagEnum.eCOMPUTE_CONVEX);
    const mesh = P.CreateConvexMesh(this.sdk.cooking, desc);
    P.destroy(desc);
    P.destroy(list);
    if (!mesh) throw new Error('PhysX: convex mesh cooking failed');
    const geometry = new P.PxConvexMeshGeometry(mesh);
    return {
      geometry,
      release: () => {
        P.destroy(geometry);
        mesh.release();
      },
    };
  }

  private meshGeometry(vertices: Float32Array, indices: Uint32Array): { geometry: PhysXNS.PxGeometry; release(): void } {
    const P = this.P;
    const points = new P.PxArray_PxVec3(vertices.length / 3);
    for (let i = 0; i < vertices.length / 3; i++) {
      this.v.x = vertices[i * 3] as number;
      this.v.y = vertices[i * 3 + 1] as number;
      this.v.z = vertices[i * 3 + 2] as number;
      points.set(i, this.v);
    }
    const triangles = new P.PxArray_PxU32();
    for (const index of indices) triangles.pushBack(index);
    const desc = new P.PxTriangleMeshDesc();
    desc.points.count = vertices.length / 3;
    desc.points.stride = 12;
    desc.points.data = points.begin();
    desc.triangles.count = indices.length / 3;
    desc.triangles.stride = 12;
    desc.triangles.data = triangles.begin();
    const mesh = P.CreateTriangleMesh(this.sdk.cooking, desc);
    P.destroy(desc);
    P.destroy(points);
    P.destroy(triangles);
    if (!mesh) throw new Error('PhysX: triangle mesh cooking failed');
    const geometry = new P.PxTriangleMeshGeometry(mesh);
    return {
      geometry,
      release: () => {
        P.destroy(geometry);
        mesh.release();
      },
    };
  }
}

function combineMode(P: PhysXModule, rule: CombineRule): PhysXNS.PxCombineModeEnum {
  switch (rule) {
    case 'average':
      return P.PxCombineModeEnum.eAVERAGE;
    case 'min':
      return P.PxCombineModeEnum.eMIN;
    case 'multiply':
      return P.PxCombineModeEnum.eMULTIPLY;
    case 'max':
      return P.PxCombineModeEnum.eMAX;
  }
}

/** Emscripten wrapper objects expose their heap address as `ptr`. */
function pointer(object: unknown): number {
  return (object as { ptr: number }).ptr;
}

/** Points of a Y-axis cylinder around the origin, as a convex hull input. */
function cylinderPoints(halfHeight: number, radius: number): Float32Array {
  const points = new Float32Array(CYLINDER_SEGMENTS * 2 * 3);
  for (let i = 0; i < CYLINDER_SEGMENTS; i++) {
    const angle = (i / CYLINDER_SEGMENTS) * Math.PI * 2;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    points.set([x, halfHeight, z, x, -halfHeight, z], i * 6);
  }
  return points;
}
