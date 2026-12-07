import * as CANNON from 'cannon-es';
import { Vector3 } from 'three';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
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

/** Sides of the polyhedron that stands in for a cylinder, as for Box3D and PhysX. */
const CYLINDER_SIDES = 24;

const combine = (rule: CombineRule, a: number, b: number): number =>
  rule === 'average' ? (a + b) / 2 : rule === 'multiply' ? a * b : rule === 'min' ? Math.min(a, b) : Math.max(a, b);

/**
 * cannon-es: the maintained fork of cannon.js, a physics engine written in JavaScript. No
 * WebAssembly. Long the usual choice with three.js.
 */
export function createCannonEngine(version: string): PhysicsEngine {
  const capabilities: Capabilities = {
    shapes: ['box', 'sphere', 'capsule', 'cylinder', 'convex'],
    snapshot: false,
    ccd: false,
    kinematic: true,
    crossPlatformDeterministic: false,
    threads: 1,
    settingsNotes: [
      'Plain JavaScript, no WebAssembly. Single-threaded.',
      'Broad phase: SAPBroadphase (sweep and prune). The default NaiveBroadphase tests every pair and is far too slow for the piles.',
      'solverIterations -> world.solver.iterations (Gauss-Seidel).',
      'substeps -> step() calls world.step `substeps` times with dt / substeps.',
      'Combine rules: one ContactMaterial per pair of materials, with the friction and restitution the shared rule gives. ' +
        'Without it cannon-es multiplies the two values.',
      'Mass is density times the shape volume. cannon-es works out inertia from the bounding box of the body, not from the exact shape.',
      `Capsules are a cylinder and two spheres in one body. Cylinders are ${CYLINDER_SIDES}-sided polyhedra (CANNON.Cylinder).`,
      'Convex hulls: three.js ConvexHull finds the faces that CANNON.ConvexPolyhedron needs.',
      'Damping uses cannon-es\'s own formula, v *= (1 - damping)^dt; the scenes use none.',
      'No continuous collision detection, no save and restore. Triangle meshes collide only with spheres and planes, so they are left out.',
    ],
  };
  return {
    key: 'cannon/js',
    name: 'cannon-es',
    variant: 'js',
    version,
    capabilities,
    createWorld: (desc) => new CannonPhysicsWorld(desc),
  };
}

class CannonPhysicsWorld implements PhysicsWorld {
  private readonly world: CANNON.World;
  private bodies: (CANNON.Body | null)[] = [];
  private readonly ourId = new Map<number, BodyId>();
  /** One material per friction and restitution pair; every pair of them has a ContactMaterial. */
  private readonly materials = new Map<string, { material: CANNON.Material; friction: number; restitution: number }>();
  private readonly rayResult = new CANNON.RaycastResult();
  private readonly from = new CANNON.Vec3();
  private readonly to = new CANNON.Vec3();

  private readonly desc: WorldDesc;

  constructor(desc: WorldDesc) {
    this.desc = desc;
    this.world = new CANNON.World({ gravity: new CANNON.Vec3(...desc.gravity), allowSleep: desc.allowSleep });
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    (this.world.solver as CANNON.GSSolver).iterations = desc.solverIterations;
  }

  get bodyCount(): number {
    return this.bodies.length;
  }

  addBody(desc: BodyDesc): BodyId {
    const material = { ...DEFAULT_MATERIAL, ...desc.material };
    const dynamic = desc.type === 'dynamic';
    const body = new CANNON.Body({
      mass: dynamic ? material.density * shapeVolume(desc.shape) : 0,
      type: dynamic ? CANNON.Body.DYNAMIC : desc.type === 'kinematic' ? CANNON.Body.KINEMATIC : CANNON.Body.STATIC,
      position: new CANNON.Vec3(...desc.position),
      quaternion: desc.rotation ? new CANNON.Quaternion(...desc.rotation) : new CANNON.Quaternion(0, 0, 0, 1),
      material: this.material(material.friction, material.restitution),
      linearDamping: desc.linearDamping ?? 0,
      angularDamping: desc.angularDamping ?? 0,
      allowSleep: this.desc.allowSleep,
    });
    this.addShape(body, desc.shape);
    if (desc.linearVelocity) body.velocity.set(...desc.linearVelocity);
    if (desc.angularVelocity) body.angularVelocity.set(...desc.angularVelocity);
    this.world.addBody(body);
    const id = this.bodies.length;
    this.bodies.push(body);
    this.ourId.set(body.id, id);
    return id;
  }

  removeBody(id: BodyId): void {
    const body = this.body(id);
    this.world.removeBody(body);
    this.ourId.delete(body.id);
    this.bodies[id] = null;
  }

  isAlive(id: BodyId): boolean {
    return this.bodies[id] != null;
  }

  step(): void {
    const substeps = Math.max(1, this.desc.substeps);
    const dt = this.desc.dt / substeps;
    for (let i = 0; i < substeps; i++) this.world.step(dt);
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
      const p = body.position;
      const q = body.quaternion;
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
    for (let id = 0; id < this.bodies.length; id++) {
      const o = id * VELOCITY_STRIDE;
      const body = this.bodies[id];
      if (!body || body.type === CANNON.Body.STATIC) {
        out.fill(0, o, o + VELOCITY_STRIDE);
        continue;
      }
      const lv = body.velocity;
      const av = body.angularVelocity;
      out[o] = lv.x;
      out[o + 1] = lv.y;
      out[o + 2] = lv.z;
      out[o + 3] = av.x;
      out[o + 4] = av.y;
      out[o + 5] = av.z;
    }
  }

  applyImpulse(id: BodyId, impulse: Vec3): void {
    const body = this.body(id);
    body.wakeUp();
    body.applyImpulse(new CANNON.Vec3(...impulse));
  }

  setLinearVelocity(id: BodyId, velocity: Vec3): void {
    const body = this.body(id);
    body.wakeUp();
    body.velocity.set(...velocity);
  }

  /** cannon-es has no kinematic target: set the velocities that reach the pose in one step. */
  setKinematicTarget(id: BodyId, position: Vec3, rotation: Quat): void {
    const body = this.body(id);
    const dt = this.desc.dt;
    body.velocity.set((position[0] - body.position.x) / dt, (position[1] - body.position.y) / dt, (position[2] - body.position.z) / dt);
    // Rotation still to go: target * conjugate(current), taken the short way round.
    const target = new CANNON.Quaternion(...rotation);
    const delta = target.mult(body.quaternion.conjugate());
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const s = Math.sqrt(delta.x * delta.x + delta.y * delta.y + delta.z * delta.z);
    if (s < 1e-9) {
      body.angularVelocity.set(0, 0, 0);
      return;
    }
    const angle = 2 * Math.atan2(s, delta.w);
    const k = angle / (s * dt);
    body.angularVelocity.set(delta.x * k, delta.y * k, delta.z * k);
  }

  raycastBatch(rays: Float32Array, maxDistance: number, hits: Float32Array): number {
    const count = Math.floor(rays.length / RAY_STRIDE);
    const { from, to, rayResult } = this;
    let hitCount = 0;
    for (let i = 0; i < count; i++) {
      const r = i * RAY_STRIDE;
      from.set(rays[r] as number, rays[r + 1] as number, rays[r + 2] as number);
      to.set(
        from.x + (rays[r + 3] as number) * maxDistance,
        from.y + (rays[r + 4] as number) * maxDistance,
        from.z + (rays[r + 5] as number) * maxDistance,
      );
      rayResult.reset();
      const hit = this.world.raycastClosest(from, to, { skipBackfaces: true }, rayResult);
      const h = i * RAY_HIT_STRIDE;
      const id = hit && rayResult.body ? this.ourId.get(rayResult.body.id) : undefined;
      if (id !== undefined) {
        hits[h] = rayResult.distance;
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
    for (const body of this.bodies) if (body) this.world.removeBody(body);
    this.bodies = [];
    this.ourId.clear();
  }

  private body(id: BodyId): CANNON.Body {
    const body = this.bodies[id];
    if (!body) throw new Error(`cannon-es: body ${id} does not exist`);
    return body;
  }

  /**
   * The material for this friction and restitution. Its own values stay unset (-1), so cannon-es
   * uses the ContactMaterial of each pair instead of multiplying.
   */
  private material(friction: number, restitution: number): CANNON.Material {
    const key = `${friction}|${restitution}`;
    const known = this.materials.get(key);
    if (known) return known.material;
    const material = new CANNON.Material(key);
    const entry = { material, friction, restitution };
    this.materials.set(key, entry);
    for (const other of this.materials.values()) {
      this.world.addContactMaterial(
        new CANNON.ContactMaterial(material, other.material, {
          friction: combine(this.desc.frictionCombine, friction, other.friction),
          restitution: combine(this.desc.restitutionCombine, restitution, other.restitution),
        }),
      );
    }
    return material;
  }

  private addShape(body: CANNON.Body, shape: ShapeDesc): void {
    switch (shape.type) {
      case 'box':
        body.addShape(new CANNON.Box(new CANNON.Vec3(...shape.halfExtents)));
        return;
      case 'sphere':
        body.addShape(new CANNON.Sphere(shape.radius));
        return;
      case 'capsule':
        body.addShape(new CANNON.Cylinder(shape.radius, shape.radius, shape.halfHeight * 2, CYLINDER_SIDES));
        body.addShape(new CANNON.Sphere(shape.radius), new CANNON.Vec3(0, shape.halfHeight, 0));
        body.addShape(new CANNON.Sphere(shape.radius), new CANNON.Vec3(0, -shape.halfHeight, 0));
        return;
      case 'cylinder':
        body.addShape(new CANNON.Cylinder(shape.radius, shape.radius, shape.halfHeight * 2, CYLINDER_SIDES));
        return;
      case 'convex':
        body.addShape(convexPolyhedron(shape.points));
        return;
      case 'trimesh':
        throw new Error('cannon-es: triangle meshes are not supported here (they collide only with spheres and planes)');
    }
  }
}

/** A ConvexPolyhedron from a point cloud: three.js ConvexHull gives the faces, wound outwards. */
function convexPolyhedron(flat: Float32Array): CANNON.ConvexPolyhedron {
  const points: Vector3[] = [];
  for (let i = 0; i + 2 < flat.length; i += 3) points.push(new Vector3(flat[i], flat[i + 1], flat[i + 2]));
  const hull = new ConvexHull().setFromPoints(points);
  const index = new Map<Vector3, number>();
  const vertices: CANNON.Vec3[] = [];
  const faces: number[][] = [];
  for (const face of hull.faces) {
    const loop: number[] = [];
    let edge = face.edge;
    do {
      const p = edge.head().point;
      let i = index.get(p);
      if (i === undefined) {
        i = vertices.length;
        index.set(p, i);
        vertices.push(new CANNON.Vec3(p.x, p.y, p.z));
      }
      loop.push(i);
      edge = edge.next;
    } while (edge !== face.edge);
    faces.push(loop);
  }
  return new CANNON.ConvexPolyhedron({ vertices, faces });
}
