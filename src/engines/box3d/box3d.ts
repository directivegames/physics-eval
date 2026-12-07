import type { b3BodyId, b3MeshData, b3Quat, b3Vec3, b3WorldId, Box3DModule as B3Module } from 'box3d.js';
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

export type Box3DModule = B3Module;

/** Sides of the hull that stands in for a cylinder, as for PhysX. */
const CYLINDER_SIDES = 24;

export type Box3DVariant = 'wasm' | 'wasm-mt';

/** Workers for the threaded build. Box3D counts the calling thread as one, so this is 5 threads, as for threaded Jolt. */
export const BOX3D_MT_WORKERS = 5;

export function createBox3DEngine(b3: Box3DModule, variant: Box3DVariant = 'wasm'): PhysicsEngine {
  const v = b3.b3GetVersion();
  const workers = variant === 'wasm-mt' ? BOX3D_MT_WORKERS : 0;
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex', 'trimesh'],
    snapshot: false,
    ccd: true,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: Math.max(1, workers),
    settingsNotes: [
      variant === 'wasm-mt'
        ? `box3d.js/mt: pthreads build of Box3D, workerCount ${workers} (the caller and ${workers - 1} threads). Needs SharedArrayBuffer (cross-origin isolation in a browser).`
        : 'box3d.js: single-threaded WASM build of Box3D (workerCount 0).',
      'solverIterations -> the subStepCount of b3World_Step. Box3D solves with substeps (soft step), not iterations.',
      'substeps -> step() calls b3World_Step `substeps` times with dt / substeps.',
      'Friction combines as the geometric mean and restitution as the max: the JS bindings cannot change it. ' +
        'For equal frictions this equals average, min and max.',
      `Cylinders are ${CYLINDER_SIDES}-sided convex hulls (b3CreateCylinder).`,
      'ccd -> isBullet (continuous collision against moving bodies too). Continuous against static bodies is on for every body.',
      'Box3D can record and replay a world, but not save and restore its state, so snapshot is off.',
    ],
  };
  return {
    key: `box3d/${variant}`,
    name: 'Box3D',
    variant,
    version: `${v.major}.${v.minor}.${v.revision}`,
    capabilities,
    createWorld: (desc) => new Box3DPhysicsWorld(b3, desc, workers),
  };
}

class Box3DPhysicsWorld implements PhysicsWorld {
  private readonly world: b3WorldId;
  private bodies: (b3BodyId | null)[] = [];
  private isStatic: boolean[] = [];
  /** Box3D body index to body id, for raycast hits. */
  private readonly idByIndex = new Map<number, BodyId>();
  /** Triangle meshes must outlive the world: the world keeps a pointer into them. */
  private readonly meshes: b3MeshData[] = [];

  // Scratch arrays the getters fill in place.
  private readonly p: b3Vec3 = [0, 0, 0];
  private readonly q: b3Quat = [0, 0, 0, 1];
  private readonly lv: b3Vec3 = [0, 0, 0];
  private readonly av: b3Vec3 = [0, 0, 0];

  private readonly b3: Box3DModule;
  private readonly desc: WorldDesc;

  constructor(
    b3: Box3DModule,
    desc: WorldDesc,
    workers: number,
  ) {
    this.b3 = b3;
    this.desc = desc;
    const def = b3.b3DefaultWorldDef();
    def.gravity = [...desc.gravity];
    def.enableSleep = desc.allowSleep;
    def.workerCount = workers;
    this.world = b3.b3CreateWorld(def);
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const b3 = this.b3;
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const def = b3.b3DefaultBodyDef();
    def.type =
      desc.type === 'static'
        ? b3.b3BodyType.b3_staticBody
        : desc.type === 'kinematic'
          ? b3.b3BodyType.b3_kinematicBody
          : b3.b3BodyType.b3_dynamicBody;
    def.position = [...desc.position];
    if (desc.rotation) def.rotation = [...desc.rotation];
    if (desc.linearVelocity) def.linearVelocity = [...desc.linearVelocity];
    if (desc.angularVelocity) def.angularVelocity = [...desc.angularVelocity];
    def.linearDamping = desc.linearDamping ?? 0;
    def.angularDamping = desc.angularDamping ?? 0;
    def.enableSleep = this.desc.allowSleep;
    def.isBullet = desc.ccd ?? false;
    const body = b3.b3CreateBody(this.world, def);

    const shapeDef = b3.b3DefaultShapeDef();
    shapeDef.density = material.density;
    shapeDef.baseMaterial = { ...shapeDef.baseMaterial, friction: material.friction, restitution: material.restitution };
    this.createShape(body, shapeDef, desc.shape);

    const id = this.bodies.length;
    this.bodies.push(body);
    this.isStatic.push(desc.type === 'static');
    this.idByIndex.set(body.index1, id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    this.b3.b3DestroyBody(body);
    this.idByIndex.delete(body.index1);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) this.b3.b3World_Step(this.world, dt, this.desc.solverIterations);
  }

  readTransforms(out: Float32Array): void {
    const { p, q } = this;
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * TRANSFORM_STRIDE;
      const body = this.bodies[id];
      if (!body) {
        out.fill(0, o, o + TRANSFORM_STRIDE);
        out[o + 6] = 1;
        continue;
      }
      this.b3.b3Body_GetTransform(p, q, body);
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
    const { lv, av } = this;
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.bodies[id];
      if (!body || this.isStatic[id]) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      this.b3.b3Body_GetLinearVelocity(lv, body);
      this.b3.b3Body_GetAngularVelocity(av, body);
      out[o] = lv[0];
      out[o + 1] = lv[1];
      out[o + 2] = lv[2];
      out[o + 3] = av[0];
      out[o + 4] = av[1];
      out[o + 5] = av[2];
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    this.b3.b3Body_ApplyLinearImpulseToCenter(this.body(id), [...impulse], true);
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    this.b3.b3Body_SetLinearVelocity(this.body(id), [...velocity]);
  }

  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    this.b3.b3Body_SetTargetTransform(this.body(id), { position: [...position], quaternion: [...rotation] }, this.desc.dt, true);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const b3 = this.b3;
    const filter = b3.b3DefaultQueryFilter();
    const count = Math.floor(rays.length / RAY_STRIDE);
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      const origin: b3Vec3 = [rays[r] as number, rays[r + 1] as number, rays[r + 2] as number];
      const translation: b3Vec3 = [
        (rays[r + 3] as number) * maxDistance,
        (rays[r + 4] as number) * maxDistance,
        (rays[r + 5] as number) * maxDistance,
      ];
      const result = b3.b3World_CastRayClosest(this.world, origin, translation, filter);
      const h = i * RAY_HIT_STRIDE;
      const id = result.hit ? this.idByIndex.get(b3.b3Shape_GetBody(result.shapeId).index1) : undefined;
      if (id !== undefined) {
        hits[h] = result.fraction * maxDistance;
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
    this.b3.b3DestroyWorld(this.world);
    for (const mesh of this.meshes) this.b3.b3DestroyMesh(mesh);
    this.meshes.length = 0;
    this.bodies = [];
    this.idByIndex.clear();
  }

  private body(id: BodyId): b3BodyId {
    const body = this.bodies[id];
    if (!body) throw new Error(`Box3D: body ${id} does not exist`);
    return body;
  }

  private createShape(body: b3BodyId, def: ReturnType<Box3DModule['b3DefaultShapeDef']>, shape: ShapeDesc): void {
    const b3 = this.b3;
    switch (shape.type) {
      case 'box':
        b3.b3CreateBoxShape(body, def, ...shape.halfExtents);
        return;
      case 'sphere':
        b3.b3CreateSphereShape(body, def, { center: [0, 0, 0], radius: shape.radius });
        return;
      case 'capsule':
        b3.b3CreateCapsuleShape(body, def, { center1: [0, -shape.halfHeight, 0], center2: [0, shape.halfHeight, 0], radius: shape.radius });
        return;
      case 'cylinder': {
        // b3CreateCylinder(height, radius, yOffset, sides) spans y = yOffset .. yOffset + height.
        const hull = b3.b3CreateCylinder(shape.halfHeight * 2, shape.radius, -shape.halfHeight, CYLINDER_SIDES);
        if (!hull) throw new Error('Box3D: cylinder hull could not be built');
        b3.b3CreateHullShape(body, def, hull);
        b3.b3DestroyHull(hull);
        return;
      }
      case 'convex': {
        const hull = b3.b3CreateHull(shape.points);
        if (!hull) throw new Error('Box3D: convex hull could not be built from the points');
        b3.b3CreateHullShape(body, def, hull);
        b3.b3DestroyHull(hull);
        return;
      }
      case 'trimesh': {
        const mesh = b3.b3CreateMesh(shape.vertices, shape.indices);
        if (!mesh) throw new Error('Box3D: triangle mesh could not be built');
        this.meshes.push(mesh);
        b3.b3CreateMeshShape(body, def, mesh, [1, 1, 1]);
        return;
      }
    }
  }
}
