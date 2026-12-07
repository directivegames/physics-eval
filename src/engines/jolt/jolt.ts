import type Jolt from 'jolt-physics/wasm-compat';
import {
  DEFAULT_MATERIAL,
  RAY_HIT_STRIDE,
  RAY_STRIDE,
  TRANSFORM_STRIDE,
  VELOCITY_STRIDE,
  type BodyDesc,
  type BodyId,
  type Capabilities,
  type PhysicsEngine,
  type PhysicsWorld,
  type Quat,
  type ShapeDesc,
  type Vec3,
  type WorldDesc,
} from '../../core/types.ts';

export type JoltModule = typeof Jolt;
type JoltBody = Jolt.Body;

const LAYER_STATIC = 0;
const LAYER_MOVING = 1;

export type JoltVariant = 'wasm' | 'wasm-mt';

/** Worker threads for the multithreaded build: fixed, so results compare across machines with enough cores. */
export const JOLT_MT_WORKERS = 4;

export function createJoltEngine(J: JoltModule, version: string, variant: JoltVariant = 'wasm'): PhysicsEngine {
  const workers = variant === 'wasm-mt' ? JOLT_MT_WORKERS : 0;
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: true,
    ccd: true,
    kinematic: true,
    // The npm build is not compiled with JPH_CROSS_PLATFORM_DETERMINISTIC.
    crossPlatformDeterministic: false,
    threads: workers + 1,
    settingsNotes: [
      variant === 'wasm-mt'
        ? `wasm-compat-multithread build: WASM threads, ${workers} worker threads plus the caller (JoltSettings.mMaxWorkerThreads). Needs SharedArrayBuffer (cross-origin isolation in a browser).`
        : 'wasm-compat build (single-threaded, WASM embedded in the JS).',
      'At most 10240 contact constraints: the JS build has a temp allocator that is fixed at 10 MB. Bigger scenes drop contacts.',
      'solverIterations -> PhysicsSettings.mNumVelocitySteps; mNumPositionSteps stays at its default (2).',
      'substeps -> JoltInterface.Step(dt, substeps) collision steps.',
      'Friction always combines as the geometric mean and restitution as the max: the JS bindings cannot change it. ' +
        'For equal frictions this equals average, min and max.',
      'Box and cylinder shapes use Jolt\'s default 0.05 m convex radius (rounded edges).',
      'ccd -> EMotionQuality_LinearCast.',
      'Snapshots use SaveState/RestoreState: restore expects the same set of bodies as when the snapshot was taken.',
    ],
  };
  return {
    key: `jolt/${variant}`,
    name: 'Jolt',
    variant,
    version,
    capabilities,
    createWorld: (desc) => new JoltPhysicsWorld(J, desc, workers),
  };
}

class JoltPhysicsWorld implements PhysicsWorld {
  private readonly jolt: Jolt.JoltInterface;
  private readonly system: Jolt.PhysicsSystem;
  private readonly bodyInterface: Jolt.BodyInterface;
  private bodies: (JoltBody | null)[] = [];
  /** Jolt BodyID (index and sequence) to body id, for raycast hits. */
  private idByJoltId = new Map<number, BodyId>();

  // Scratch values, reused so calls do not allocate in the WASM heap.
  private readonly v: Jolt.Vec3;
  private readonly rv: Jolt.RVec3;
  private readonly q: Jolt.Quat;
  private readonly ray: Jolt.RRayCast;
  private readonly raySettings: Jolt.RayCastSettings;
  private readonly bpFilter: Jolt.DefaultBroadPhaseLayerFilter;
  private readonly layerFilter: Jolt.DefaultObjectLayerFilter;
  private readonly bodyFilter: Jolt.BodyFilter;
  private readonly shapeFilter: Jolt.ShapeFilter;

  private readonly J: JoltModule;
  private readonly desc: WorldDesc;

  constructor(
    J: JoltModule,
    desc: WorldDesc,
    workers = 0,
  ) {
    this.J = J;
    this.desc = desc;
    const objectFilter = new J.ObjectLayerPairFilterTable(2);
    objectFilter.EnableCollision(LAYER_STATIC, LAYER_MOVING);
    objectFilter.EnableCollision(LAYER_MOVING, LAYER_MOVING);
    const bpStatic = new J.BroadPhaseLayer(LAYER_STATIC);
    const bpMoving = new J.BroadPhaseLayer(LAYER_MOVING);
    const bpInterface = new J.BroadPhaseLayerInterfaceTable(2, 2);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_STATIC, bpStatic);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_MOVING, bpMoving);
    J.destroy(bpStatic);
    J.destroy(bpMoving);

    const settings = new J.JoltSettings();
    settings.mMaxBodies = 65536;
    settings.mMaxBodyPairs = 65536;
    // The JS build has a fixed 10 MB temp allocator; the contact buffer must fit in it.
    settings.mMaxContactConstraints = 10240;
    if (workers > 0) settings.mMaxWorkerThreads = workers;
    settings.mObjectLayerPairFilter = objectFilter;
    settings.mBroadPhaseLayerInterface = bpInterface;
    settings.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bpInterface, 2, objectFilter, 2);
    this.jolt = new J.JoltInterface(settings);
    J.destroy(settings);

    this.system = this.jolt.GetPhysicsSystem();
    this.bodyInterface = this.system.GetBodyInterface();
    this.v = new J.Vec3(...desc.gravity);
    this.system.SetGravity(this.v);
    const physics = this.system.GetPhysicsSettings();
    physics.mNumVelocitySteps = desc.solverIterations;
    physics.mAllowSleeping = desc.allowSleep;
    this.system.SetPhysicsSettings(physics);

    this.rv = new J.RVec3();
    this.q = new J.Quat();
    this.ray = new J.RRayCast();
    this.raySettings = new J.RayCastSettings();
    this.bpFilter = new J.DefaultBroadPhaseLayerFilter(this.jolt.GetObjectVsBroadPhaseLayerFilter(), LAYER_MOVING);
    this.layerFilter = new J.DefaultObjectLayerFilter(this.jolt.GetObjectLayerPairFilter(), LAYER_MOVING);
    this.bodyFilter = new J.BodyFilter();
    this.shapeFilter = new J.ShapeFilter();
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const J = this.J;
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const shape = this.shape(desc.shape, material.density);
    const motion =
      desc.type === 'static' ? J.EMotionType_Static : desc.type === 'kinematic' ? J.EMotionType_Kinematic : J.EMotionType_Dynamic;
    const position = new J.RVec3(...desc.position);
    const rotation = new J.Quat(...(desc.rotation ?? [0, 0, 0, 1]));
    const settings = new J.BodyCreationSettings(shape, position, rotation, motion, desc.type === 'static' ? LAYER_STATIC : LAYER_MOVING);
    J.destroy(position);
    J.destroy(rotation);
    settings.mFriction = material.friction;
    settings.mRestitution = material.restitution;
    settings.mAllowSleeping = this.desc.allowSleep;
    // Jolt defaults to 0.05 linear damping; the shared interface means none unless asked.
    settings.mLinearDamping = desc.linearDamping ?? 0;
    settings.mAngularDamping = desc.angularDamping ?? 0;
    if (desc.ccd) settings.mMotionQuality = J.EMotionQuality_LinearCast;
    if (desc.linearVelocity) settings.mLinearVelocity = this.vec(desc.linearVelocity);
    if (desc.angularVelocity) settings.mAngularVelocity = this.vec(desc.angularVelocity);

    const body = this.bodyInterface.CreateBody(settings);
    J.destroy(settings);
    // The body now holds its own reference to the shape.
    shape.Release();
    this.bodyInterface.AddBody(body.GetID(), J.EActivation_Activate);

    const id = this.bodies.length;
    this.bodies.push(body);
    this.idByJoltId.set(body.GetID().GetIndexAndSequenceNumber(), id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    const joltId = body.GetID();
    this.idByJoltId.delete(joltId.GetIndexAndSequenceNumber());
    this.bodyInterface.RemoveBody(joltId);
    this.bodyInterface.DestroyBody(joltId);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    this.jolt.Step(this.desc.dt, Math.max(1, this.desc.substeps));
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
      const p = body.GetPosition();
      out[o] = p.GetX();
      out[o + 1] = p.GetY();
      out[o + 2] = p.GetZ();
      const r = body.GetRotation();
      out[o + 3] = r.GetX();
      out[o + 4] = r.GetY();
      out[o + 5] = r.GetZ();
      out[o + 6] = r.GetW();
    }
  }

  readVelocities(out: Float32Array): void {
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.bodies[id];
      if (!body || body.IsStatic()) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const l = body.GetLinearVelocity();
      out[o] = l.GetX();
      out[o + 1] = l.GetY();
      out[o + 2] = l.GetZ();
      const a = body.GetAngularVelocity();
      out[o + 3] = a.GetX();
      out[o + 4] = a.GetY();
      out[o + 5] = a.GetZ();
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    this.bodyInterface.AddImpulse(this.body(id).GetID(), this.vec(impulse));
    this.bodyInterface.ActivateBody(this.body(id).GetID());
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    this.bodyInterface.SetLinearVelocity(this.body(id).GetID(), this.vec(velocity));
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    this.rv.Set(...position);
    this.q.Set(...rotation);
    this.bodyInterface.MoveKinematic(this.body(id).GetID(), this.rv, this.q, this.desc.dt);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const query = this.system.GetNarrowPhaseQuery();
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      // Jolt rays run from origin to origin + direction, so scale the direction by the range.
      this.rv.Set(rays[r] as number, rays[r + 1] as number, rays[r + 2] as number);
      this.v.Set((rays[r + 3] as number) * maxDistance, (rays[r + 4] as number) * maxDistance, (rays[r + 5] as number) * maxDistance);
      this.ray.mOrigin = this.rv;
      this.ray.mDirection = this.v;
      const collector = new this.J.CastRayClosestHitCollisionCollector();
      query.CastRay(this.ray, this.raySettings, collector, this.bpFilter, this.layerFilter, this.bodyFilter, this.shapeFilter);
      const h = i * RAY_HIT_STRIDE;
      const id = collector.HadHit() ? this.idByJoltId.get(collector.mHit.mBodyID.GetIndexAndSequenceNumber()) : undefined;
      if (id !== undefined) {
        hits[h] = collector.mHit.mFraction * maxDistance;
        hits[h + 1] = id;
        hitCount++;
      } else {
        hits[h] = -1;
        hits[h + 1] = -1;
      }
      this.J.destroy(collector);
    }
    return hitCount;
  }

  snapshot(): Uint8Array {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const J = this.J;
    const recorder = new J.StateRecorderJS();
    recorder.WriteBytes = (data: number, length: number): void => {
      chunks.push(J.HEAPU8.slice(data, data + length));
      size += length;
    };
    recorder.ReadBytes = () => {
      throw new Error('not reading');
    };
    recorder.IsEOF = () => false;
    recorder.IsFailed = () => false;
    this.system.SaveState(recorder);
    J.destroy(recorder);
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  restore(data: Uint8Array): void {
    const J = this.J;
    let offset = 0;
    let failed = false;
    const recorder = new J.StateRecorderJS();
    recorder.ReadBytes = (target: number, length: number): void => {
      if (offset + length > data.length) {
        failed = true;
        return;
      }
      J.HEAPU8.set(data.subarray(offset, offset + length), target);
      offset += length;
    };
    recorder.WriteBytes = () => {
      throw new Error('not writing');
    };
    recorder.IsEOF = () => offset >= data.length;
    recorder.IsFailed = () => failed;
    const ok = this.system.RestoreState(recorder);
    J.destroy(recorder);
    if (!ok || failed) throw new Error('Jolt: RestoreState failed');
  }

  destroy(): void {
    const J = this.J;
    for (const scratch of [this.v, this.rv, this.q, this.ray, this.raySettings, this.bpFilter, this.layerFilter, this.bodyFilter, this.shapeFilter]) {
      J.destroy(scratch);
    }
    J.destroy(this.jolt);
    this.bodies = [];
    this.idByJoltId.clear();
  }

  private body(id: BodyId): JoltBody {
    const body = this.bodies[id];
    if (!body) throw new Error(`Jolt: body ${id} does not exist`);
    return body;
  }

  /** Copy into the scratch Vec3. Only valid until the next call. */
  private vec(v: Vec3): Jolt.Vec3 {
    this.v.Set(...v);
    return this.v;
  }

  private shape(shape: ShapeDesc, density: number): Jolt.Shape {
    const J = this.J;
    let result: Jolt.Shape;
    switch (shape.type) {
      case 'box': {
        const half = new J.Vec3(...shape.halfExtents);
        result = new J.BoxShape(half, Math.min(0.05, ...shape.halfExtents.map((h) => h * 0.5)));
        J.destroy(half);
        break;
      }
      case 'sphere':
        result = new J.SphereShape(shape.radius);
        break;
      case 'capsule':
        result = new J.CapsuleShape(shape.halfHeight, shape.radius);
        break;
      case 'cylinder':
        result = new J.CylinderShape(shape.halfHeight, shape.radius, Math.min(0.05, shape.halfHeight * 0.5, shape.radius * 0.5));
        break;
      case 'convex': {
        const settings = new J.ConvexHullShapeSettings();
        for (let i = 0; i + 2 < shape.points.length; i += 3) {
          this.v.Set(shape.points[i] as number, shape.points[i + 1] as number, shape.points[i + 2] as number);
          settings.mPoints.push_back(this.v);
        }
        settings.mDensity = density;
        result = this.create(settings, 'convex hull');
        break;
      }
      case 'trimesh': {
        const vertices = new J.VertexList();
        for (let i = 0; i + 2 < shape.vertices.length; i += 3) {
          const f = new J.Float3(shape.vertices[i] as number, shape.vertices[i + 1] as number, shape.vertices[i + 2] as number);
          vertices.push_back(f);
          J.destroy(f);
        }
        const triangles = new J.IndexedTriangleList();
        for (let i = 0; i + 2 < shape.indices.length; i += 3) {
          const t = new J.IndexedTriangle(shape.indices[i] as number, shape.indices[i + 1] as number, shape.indices[i + 2] as number, 0);
          triangles.push_back(t);
          J.destroy(t);
        }
        const materials = new J.PhysicsMaterialList();
        const settings = new J.MeshShapeSettings(vertices, triangles, materials);
        J.destroy(vertices);
        J.destroy(triangles);
        J.destroy(materials);
        result = this.create(settings, 'mesh');
        break;
      }
    }
    // Return holding one reference, released in addBody once the body has its own.
    // Shapes built from settings already hold it (and come back typed as plain Shape, so their
    // density goes on the settings); directly constructed ones start at zero.
    if (shape.type !== 'convex' && shape.type !== 'trimesh') {
      (result as Jolt.ConvexShape).SetDensity(density);
      result.AddRef();
    }
    return result;
  }

  /** Build a shape from settings, then free the settings. The shape comes back holding one reference. */
  private create(settings: Jolt.ShapeSettings, what: string): Jolt.Shape {
    settings.AddRef();
    const result = settings.Create();
    if (!result.IsValid()) {
      const error = result.GetError().c_str();
      settings.Release();
      throw new Error(`Jolt: could not build ${what}: ${error}`);
    }
    const shape = result.Get();
    // The settings cache a reference to the shape and drop it when released.
    shape.AddRef();
    settings.Release();
    return shape;
  }
}
