import type { BodyDesc, Quat, ShapeDesc, Vec3 } from '../core/types.ts';
import type { Rng } from '../core/rng.ts';

/*
 * Scene inputs must be bit-identical on every platform, or a cross-platform determinism failure
 * could come from the fixture rather than the engine. So these helpers use only +, -, *, / and
 * Math.sqrt (all correctly rounded in IEEE-754), never Math.sin, cos or other transcendental
 * functions, whose results differ between JS engines.
 */

export const IDENTITY: Quat = [0, 0, 0, 1];

/** Uniformly distributed random rotation, from a rejection-sampled 4D point. */
export function randomRotation(rng: Rng): Quat {
  for (;;) {
    const x = rng.range(-1, 1);
    const y = rng.range(-1, 1);
    const z = rng.range(-1, 1);
    const w = rng.range(-1, 1);
    const lengthSq = x * x + y * y + z * z + w * w;
    if (lengthSq > 1e-4 && lengthSq <= 1) {
      const inv = 1 / Math.sqrt(lengthSq);
      return [x * inv, y * inv, z * inv, w * inv];
    }
  }
}

/** Random points on a unit sphere, scaled by `radius`, for a convex hull. */
export function randomConvexPoints(rng: Rng, count: number, radius: number): Float32Array {
  const points = new Float32Array(count * 3);
  for (let i = 0; i < count; ) {
    const x = rng.range(-1, 1);
    const y = rng.range(-1, 1);
    const z = rng.range(-1, 1);
    const lengthSq = x * x + y * y + z * z;
    if (lengthSq < 1e-4 || lengthSq > 1) continue;
    const s = radius / Math.sqrt(lengthSq);
    points.set([x * s, y * s, z * s], i * 3);
    i++;
  }
  return points;
}

/** A static box whose top face is at y = 0. */
export function ground(halfSize: number, friction = 0.5): BodyDesc {
  return {
    type: 'static',
    shape: { type: 'box', halfExtents: [halfSize, 0.5, halfSize] },
    position: [0, -0.5, 0],
    material: { friction },
  };
}

/** Static box walls around a square area, `height` tall, standing on y = 0. */
export function walls(halfSize: number, height: number, thickness = 0.5): BodyDesc[] {
  const h = height / 2;
  const t = thickness / 2;
  const box = (halfExtents: Vec3, position: Vec3): BodyDesc => ({
    type: 'static',
    shape: { type: 'box', halfExtents },
    position,
  });
  return [
    box([halfSize + thickness, h, t], [0, h, halfSize + t]),
    box([halfSize + thickness, h, t], [0, h, -halfSize - t]),
    box([t, h, halfSize], [halfSize + t, h, 0]),
    box([t, h, halfSize], [-halfSize - t, h, 0]),
  ];
}

/** Rough bounding radius, for spacing bodies out. */
export function boundingRadius(shape: ShapeDesc): number {
  switch (shape.type) {
    case 'box': {
      const [x, y, z] = shape.halfExtents;
      return Math.sqrt(x * x + y * y + z * z);
    }
    case 'sphere':
      return shape.radius;
    case 'capsule':
    case 'cylinder':
      return shape.halfHeight + shape.radius;
    case 'convex':
    case 'trimesh': {
      const points = shape.type === 'convex' ? shape.points : shape.vertices;
      let max = 0;
      for (let i = 0; i + 2 < points.length; i += 3) {
        const x = points[i] as number;
        const y = points[i + 1] as number;
        const z = points[i + 2] as number;
        max = Math.max(max, x * x + y * y + z * z);
      }
      return Math.sqrt(max);
    }
  }
}
