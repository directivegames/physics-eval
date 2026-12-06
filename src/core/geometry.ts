import type { ShapeDesc } from './types.ts';

/**
 * Volume of a shape in m³. Engines that take a mass instead of a density (Bullet) use it, so every
 * engine gives a body the same mass.
 */
export function shapeVolume(shape: ShapeDesc): number {
  switch (shape.type) {
    case 'box': {
      const [x, y, z] = shape.halfExtents;
      return 8 * x * y * z;
    }
    case 'sphere':
      return (4 / 3) * Math.PI * shape.radius ** 3;
    case 'capsule':
      return Math.PI * shape.radius ** 2 * (2 * shape.halfHeight) + (4 / 3) * Math.PI * shape.radius ** 3;
    case 'cylinder':
      return Math.PI * shape.radius ** 2 * (2 * shape.halfHeight);
    case 'convex':
      return convexHullVolume(shape.points);
    case 'trimesh':
      return 0;
  }
}

type P3 = [number, number, number];

const sub = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: P3, b: P3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: P3, b: P3): P3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Volume of the convex hull of a small point set (fixture hulls have about a dozen points).
 * Finds every face plane by brute force (all triples with every point on one side), merges
 * coplanar points into one polygon per plane, and sums the pyramids from the centroid.
 */
export function convexHullVolume(flat: Float32Array): number {
  const points: P3[] = [];
  for (let i = 0; i + 2 < flat.length; i += 3) points.push([flat[i] as number, flat[i + 1] as number, flat[i + 2] as number]);
  const n = points.length;
  if (n < 4) return 0;

  let scale = 0;
  for (const p of points) scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  const eps = 1e-6 * Math.max(scale, 1e-9);
  const centroid: P3 = [0, 0, 0];
  for (const p of points) for (let k = 0; k < 3; k++) centroid[k] = (centroid[k] as number) + p[k]! / n;

  const planes: { normal: P3; offset: number }[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const a = points[i]!;
        const raw = cross(sub(points[j]!, a), sub(points[k]!, a));
        const length = Math.sqrt(dot(raw, raw));
        if (length < eps * eps) continue;
        let normal: P3 = [raw[0] / length, raw[1] / length, raw[2] / length];
        let offset = dot(normal, a);
        // Orient outward: the centroid is on the inside.
        if (dot(normal, centroid) > offset) {
          normal = [-normal[0], -normal[1], -normal[2]];
          offset = -offset;
        }
        if (!points.every((p) => dot(normal, p) <= offset + eps)) continue;
        const seen = planes.some((pl) => Math.abs(pl.offset - offset) < eps && dot(pl.normal, normal) > 1 - 1e-9);
        if (!seen) planes.push({ normal, offset });
      }
    }
  }

  let volume = 0;
  for (const { normal, offset } of planes) {
    const onPlane = points.filter((p) => Math.abs(dot(normal, p) - offset) <= eps);
    const height = offset - dot(normal, centroid);
    volume += (polygonArea(onPlane, normal) * height) / 3;
  }
  return volume;
}

/** Area of the convex polygon formed by coplanar points, using a 2D hull in the plane. */
function polygonArea(points: P3[], normal: P3): number {
  const helper: P3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = cross(normal, helper);
  const uLength = Math.sqrt(dot(u, u));
  const uu: P3 = [u[0] / uLength, u[1] / uLength, u[2] / uLength];
  const vv = cross(normal, uu);
  const flat = points.map((p) => [dot(p, uu), dot(p, vv)] as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of flat) {
    while (lower.length >= 2 && turn(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = flat.length - 1; i >= 0; i--) {
    const p = flat[i]!;
    while (upper.length >= 2 && turn(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  let area = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(area) / 2;
}
