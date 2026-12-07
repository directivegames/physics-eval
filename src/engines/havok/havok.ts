import type {
  HavokPhysicsWithBindings,
  HP_BodyId,
  HP_CollectorId,
  HP_ShapeId,
  HP_WorldId,
  MaterialCombine,
  QTransform,
} from '@babylonjs/havok';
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

export type HavokModule = HavokPhysicsWithBindings;

export function createHavokEngine(HK: HavokModule, version: string): PhysicsEngine {
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: false,
    ccd: false,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: 1,
    settingsNotes: [
      'Havok as shipped for Babylon.js (@babylonjs/havok): single-threaded WASM, the same plugin API Babylon uses.',
      'solverIterations has no setting in the JS API; Havok uses its own solver settings.',
      'substeps -> step() calls HP_World_Step `substeps` times with dt / substeps.',
      'Friction and restitution combine rules map 1:1 (Havok supports average, min, max, multiply and geometric mean).',
      'No CCD switch in the JS API: the ccd flag is ignored.',
      'Sleep off -> ActivationControl.ALWAYS_ACTIVE on every body.',
      'No snapshot or restore in the JS API.',
    ],
  };
  return {
    key: 'havok/wasm',
    name: 'Havok',
    variant: 'wasm',
    version,
    capabilities,
    createWorld: (desc) => new HavokPhysicsWorld(HK, desc),
  };
}

function combine(HK: HavokModule, rule: CombineRule): MaterialCombine {
  switch (rule) {
    case 'average':
      return HK.MaterialCombine.ARITHMETIC_MEAN;
    case 'min':
      return HK.MaterialCombine.MINIMUM;
    case 'max':
      return HK.MaterialCombine.MAXIMUM;
    case 'multiply':
      return HK.MaterialCombine.MULTIPLY;
  }
}

interface HavokBody {
  readonly id: HP_BodyId;
  readonly shape: HP_ShapeId;
  readonly isStatic: boolean;
}

class HavokPhysicsWorld implements PhysicsWorld {
  private readonly world: HP_WorldId;
  private readonly collector: HP_CollectorId;
  private bodies: (HavokBody | null)[] = [];
  /** Havok body handle to body id, for raycast hits. */
  private readonly idByHandle = new Map<bigint, BodyId>();
  private readonly frictionRule: MaterialCombine;
  private readonly restitutionRule: MaterialCombine;
  private readonly noBody: HP_BodyId = [BigInt(0)];

  private readonly HK: HavokModule;
  private readonly desc: WorldDesc;

  constructor(
    HK: HavokModule,
    desc: WorldDesc,
  ) {
    this.HK = HK;
    this.desc = desc;
    this.world = check(HK, HK.HP_World_Create());
    HK.HP_World_SetGravity(this.world, [...desc.gravity]);
    HK.HP_World_SetIdealStepTime(this.world, desc.dt / Math.max(1, desc.substeps));
    this.collector = check(HK, HK.HP_QueryCollector_Create(1));
    this.frictionRule = combine(HK, desc.frictionCombine);
    this.restitutionRule = combine(HK, desc.restitutionCombine);
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const HK = this.HK;
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const shape = this.shape(desc.shape);
    HK.HP_Shape_SetMaterial(shape, [material.friction, material.friction, material.restitution, this.frictionRule, this.restitutionRule]);

    const body = check(HK, HK.HP_Body_Create());
    HK.HP_Body_SetShape(body, shape);
    const motion =
      desc.type === 'static' ? HK.MotionType.STATIC : desc.type === 'kinematic' ? HK.MotionType.KINEMATIC : HK.MotionType.DYNAMIC;
    HK.HP_Body_SetMotionType(body, motion);
    if (desc.type === 'dynamic') {
      HK.HP_Shape_SetDensity(shape, material.density);
      HK.HP_Body_SetMassProperties(body, check(HK, HK.HP_Shape_BuildMassProperties(shape)));
    }
    HK.HP_Body_SetQTransform(body, [[...desc.position], [...(desc.rotation ?? [0, 0, 0, 1])]]);
    if (desc.linearVelocity) HK.HP_Body_SetLinearVelocity(body, [...desc.linearVelocity]);
    if (desc.angularVelocity) HK.HP_Body_SetAngularVelocity(body, [...desc.angularVelocity]);
    HK.HP_Body_SetLinearDamping(body, desc.linearDamping ?? 0);
    HK.HP_Body_SetAngularDamping(body, desc.angularDamping ?? 0);
    if (!this.desc.allowSleep && desc.type !== 'static') {
      HK.HP_Body_SetActivationControl(body, HK.ActivationControl.ALWAYS_ACTIVE);
    }
    HK.HP_World_AddBody(this.world, body, false);

    const id = this.bodies.length;
    this.bodies.push({ id: body, shape, isStatic: desc.type === 'static' });
    this.idByHandle.set(body[0], id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    this.HK.HP_World_RemoveBody(this.world, body.id);
    this.HK.HP_Body_Release(body.id);
    this.HK.HP_Shape_Release(body.shape);
    this.idByHandle.delete(body.id[0]);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) this.HK.HP_World_Step(this.world, dt);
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
      const [p, q] = this.HK.HP_Body_GetQTransform(body.id)[1];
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
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.bodies[id];
      if (!body || body.isStatic) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const l = this.HK.HP_Body_GetLinearVelocity(body.id)[1];
      const a = this.HK.HP_Body_GetAngularVelocity(body.id)[1];
      out[o] = l[0];
      out[o + 1] = l[1];
      out[o + 2] = l[2];
      out[o + 3] = a[0];
      out[o + 4] = a[1];
      out[o + 5] = a[2];
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    const body = this.body(id);
    const [position] = this.HK.HP_Body_GetQTransform(body.id)[1];
    this.HK.HP_Body_ApplyImpulse(body.id, position, [...impulse]);
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    this.HK.HP_Body_SetLinearVelocity(this.body(id).id, [...velocity]);
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    const target: QTransform = [[...position], [...rotation]];
    this.HK.HP_Body_SetTargetQTransform(this.body(id).id, target);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const HK = this.HK;
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      const ox = rays[r] as number;
      const oy = rays[r + 1] as number;
      const oz = rays[r + 2] as number;
      const end: [number, number, number] = [
        ox + (rays[r + 3] as number) * maxDistance,
        oy + (rays[r + 4] as number) * maxDistance,
        oz + (rays[r + 5] as number) * maxDistance,
      ];
      HK.HP_World_CastRayWithCollector(this.world, this.collector, [[ox, oy, oz], end, [-1, -1], false, this.noBody]);
      const h = i * RAY_HIT_STRIDE;
      const id = HK.HP_QueryCollector_GetNumHits(this.collector)[1] > 0 ? this.hitId() : undefined;
      if (id !== undefined) {
        hits[h] = id[0] * maxDistance;
        hits[h + 1] = id[1];
        hitCount++;
      } else {
        hits[h] = -1;
        hits[h + 1] = -1;
      }
    }
    return hitCount;
  }

  destroy(): void {
    for (const body of this.bodies) {
      if (!body) continue;
      this.HK.HP_World_RemoveBody(this.world, body.id);
      this.HK.HP_Body_Release(body.id);
      this.HK.HP_Shape_Release(body.shape);
    }
    this.HK.HP_QueryCollector_Release(this.collector);
    this.HK.HP_World_Release(this.world);
    this.bodies = [];
    this.idByHandle.clear();
  }

  /** Fraction and body id of the collector's first hit. */
  private hitId(): [number, BodyId] | undefined {
    const [fraction, contact] = this.HK.HP_QueryCollector_GetCastRayResult(this.collector, 0)[1];
    const id = this.idByHandle.get(contact[0][0]);
    return id === undefined ? undefined : [fraction, id];
  }

  private body(id: BodyId): HavokBody {
    const body = this.bodies[id];
    if (!body) throw new Error(`Havok: body ${id} does not exist`);
    return body;
  }

  private shape(shape: ShapeDesc): HP_ShapeId {
    const HK = this.HK;
    switch (shape.type) {
      case 'box': {
        const [x, y, z] = shape.halfExtents;
        return check(HK, HK.HP_Shape_CreateBox([0, 0, 0], [0, 0, 0, 1], [x * 2, y * 2, z * 2]));
      }
      case 'sphere':
        return check(HK, HK.HP_Shape_CreateSphere([0, 0, 0], shape.radius));
      case 'capsule':
        return check(HK, HK.HP_Shape_CreateCapsule([0, -shape.halfHeight, 0], [0, shape.halfHeight, 0], shape.radius));
      case 'cylinder':
        return check(HK, HK.HP_Shape_CreateCylinder([0, -shape.halfHeight, 0], [0, shape.halfHeight, 0], shape.radius));
      case 'convex':
        return this.withHeapFloats(shape.points, (ptr) => check(HK, HK.HP_Shape_CreateConvexHull(ptr, shape.points.length / 3)));
      case 'trimesh':
        return this.withHeapFloats(shape.vertices, (vertices) => {
          const bytes = shape.indices.length * 4;
          const triangles = HK._malloc(bytes);
          try {
            new Int32Array(HK.HEAPU8.buffer, triangles, shape.indices.length).set(shape.indices);
            return check(HK, HK.HP_Shape_CreateMesh(vertices, shape.vertices.length / 3, triangles, shape.indices.length / 3));
          } finally {
            HK._free(triangles);
          }
        });
    }
  }

  /** Copy floats into the WASM heap for the length of `use`. */
  private withHeapFloats<T>(data: Float32Array, use: (ptr: number) => T): T {
    const HK = this.HK;
    const ptr = HK._malloc(data.length * 4);
    try {
      new Float32Array(HK.HEAPU8.buffer, ptr, data.length).set(data);
      return use(ptr);
    } finally {
      HK._free(ptr);
    }
  }
}

/** Unwrap a `[Result, value]` pair, throwing on anything but RESULT_OK. */
function check<T>(HK: HavokModule, [result, value]: [unknown, T]): T {
  if (result !== HK.Result.RESULT_OK) throw new Error(`Havok call failed with result ${String(result)}`);
  return value;
}
