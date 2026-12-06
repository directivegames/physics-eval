import * as THREE from 'three';
import { ConvexGeometry } from 'three/addons/geometries/ConvexGeometry.js';
import { TRANSFORM_STRIDE, type BodyDesc } from '../core/types.ts';

const STATIC_COLOR = new THREE.Color(0x6b7280);
const KINEMATIC_COLOR = new THREE.Color(0xf59e0b);

/** Body colour from its index, so the same body has the same colour on every engine. */
function bodyColor(index: number, desc: BodyDesc): THREE.Color {
  if (desc.type === 'static') return STATIC_COLOR;
  if (desc.type === 'kinematic') return KINEMATIC_COLOR;
  return new THREE.Color().setHSL(((index * 0.618034) % 1 + 1) % 1, 0.55, 0.55);
}

interface InstancedGroup {
  readonly mesh: THREE.InstancedMesh;
  readonly bodies: number[];
  /** Per-instance scale applied to a unit geometry. */
  readonly scales: THREE.Vector3[];
}

/**
 * Three.js objects for a scene's bodies. Boxes, spheres and cylinders are instanced (one draw call
 * each, unit geometry scaled per instance); capsules, hulls and meshes get their own mesh.
 */
export class BodyMeshes {
  readonly root = new THREE.Group();
  private readonly groups = new Map<string, InstancedGroup>();
  private readonly singles: { mesh: THREE.Mesh; body: number }[] = [];
  private readonly material = new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.05 });
  private bodyTotal = 0;

  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly hidden = new THREE.Matrix4().makeScale(0, 0, 0);

  /** Create objects for `bodies`, whose index is the scene index. */
  constructor(bodies: readonly BodyDesc[]) {
    const pending = new Map<string, { geometry: THREE.BufferGeometry; items: { body: number; scale: THREE.Vector3 }[] }>();
    const instanced = (key: string, geometry: () => THREE.BufferGeometry, body: number, scale: THREE.Vector3): void => {
      let entry = pending.get(key);
      if (!entry) pending.set(key, (entry = { geometry: geometry(), items: [] }));
      entry.items.push({ body, scale });
    };

    bodies.forEach((desc, body) => {
      const s = desc.shape;
      switch (s.type) {
        case 'box':
          instanced('box', () => new THREE.BoxGeometry(2, 2, 2), body, new THREE.Vector3(...s.halfExtents));
          break;
        case 'sphere':
          instanced('sphere', () => new THREE.SphereGeometry(1, 20, 14), body, new THREE.Vector3(s.radius, s.radius, s.radius));
          break;
        case 'cylinder':
          instanced('cylinder', () => new THREE.CylinderGeometry(1, 1, 2, 20), body, new THREE.Vector3(s.radius, s.halfHeight, s.radius));
          break;
        case 'capsule':
          this.addSingle(new THREE.CapsuleGeometry(s.radius, s.halfHeight * 2, 6, 16), body, desc);
          break;
        case 'convex': {
          const points: THREE.Vector3[] = [];
          for (let i = 0; i + 2 < s.points.length; i += 3) points.push(new THREE.Vector3(s.points[i], s.points[i + 1], s.points[i + 2]));
          this.addSingle(new ConvexGeometry(points), body, desc);
          break;
        }
        case 'trimesh': {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.BufferAttribute(s.vertices, 3));
          geometry.setIndex(new THREE.BufferAttribute(s.indices, 1));
          geometry.computeVertexNormals();
          this.addSingle(geometry, body, desc);
          break;
        }
      }
    });

    for (const [key, { geometry, items }] of pending) {
      const mesh = new THREE.InstancedMesh(geometry, this.material, items.length);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      items.forEach((item, i) => mesh.setColorAt(i, bodyColor(item.body, bodies[item.body] as BodyDesc)));
      this.groups.set(key, { mesh, bodies: items.map((i) => i.body), scales: items.map((i) => i.scale) });
      this.root.add(mesh);
    }
    this.bodyTotal = bodies.length;
  }

  get bodyCount(): number {
    return this.bodyTotal;
  }

  /** Apply transforms in scene order (`TRANSFORM_STRIDE` floats per body). `alive(i)` false hides a body. */
  update(transforms: Float32Array, alive: (body: number) => boolean): void {
    for (const group of this.groups.values()) {
      group.bodies.forEach((body, i) => {
        if (!alive(body)) {
          group.mesh.setMatrixAt(i, this.hidden);
          return;
        }
        this.read(transforms, body);
        this.matrix.compose(this.position, this.rotation, group.scales[i] as THREE.Vector3);
        group.mesh.setMatrixAt(i, this.matrix);
      });
      group.mesh.instanceMatrix.needsUpdate = true;
    }
    for (const { mesh, body } of this.singles) {
      mesh.visible = alive(body);
      if (!mesh.visible) continue;
      this.read(transforms, body);
      mesh.position.copy(this.position);
      mesh.quaternion.copy(this.rotation);
    }
  }

  dispose(): void {
    for (const group of this.groups.values()) {
      group.mesh.geometry.dispose();
      group.mesh.dispose();
    }
    for (const { mesh } of this.singles) mesh.geometry.dispose();
    this.material.dispose();
    this.root.removeFromParent();
  }

  private addSingle(geometry: THREE.BufferGeometry, body: number, desc: BodyDesc): void {
    const material = this.material.clone();
    material.color = bodyColor(body, desc);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    this.singles.push({ mesh, body });
    this.root.add(mesh);
  }

  private read(transforms: Float32Array, body: number): void {
    const o = body * TRANSFORM_STRIDE;
    this.position.set(transforms[o] as number, transforms[o + 1] as number, transforms[o + 2] as number);
    this.rotation.set(transforms[o + 3] as number, transforms[o + 4] as number, transforms[o + 5] as number, transforms[o + 6] as number);
  }
}
