import type { Fixture } from '../core/fixture.ts';
import { Rng } from '../core/rng.ts';
import type { BodyDesc, ShapeDesc } from '../core/types.ts';
import { boundingRadius, ground, randomConvexPoints, randomRotation, walls } from './helpers.ts';

type ShapeMaker = (rng: Rng) => ShapeDesc;

const MIXED: readonly ShapeMaker[] = [
  (rng) => ({ type: 'box', halfExtents: [rng.range(0.2, 0.5), rng.range(0.2, 0.5), rng.range(0.2, 0.5)] }),
  (rng) => ({ type: 'sphere', radius: rng.range(0.2, 0.5) }),
  (rng) => ({ type: 'capsule', halfHeight: rng.range(0.2, 0.4), radius: rng.range(0.15, 0.3) }),
  (rng) => ({ type: 'cylinder', halfHeight: rng.range(0.2, 0.4), radius: rng.range(0.2, 0.4) }),
  (rng) => ({ type: 'convex', points: randomConvexPoints(rng, 12, rng.range(0.3, 0.5)) }),
];

/**
 * Detailed rock-like hulls: 24 to 40 points on a sphere, stretched or flattened along each axis.
 * 40 is near Box3D's ceiling: it refuses a hull with more than 255 half-edges (about 44 corners).
 */
const CONVEX: readonly ShapeMaker[] = [
  (rng) => {
    const count = 24 + Math.floor(rng.range(0, 17));
    const points = randomConvexPoints(rng, count, rng.range(0.3, 0.5));
    const scale = [rng.range(0.6, 1), rng.range(0.6, 1), rng.range(0.6, 1)];
    for (let i = 0; i < points.length; i++) points[i] = (points[i] as number) * (scale[i % 3] as number);
    return { type: 'convex', points };
  },
];

interface PileOptions {
  readonly id: string;
  readonly description: string;
  readonly count: number;
  readonly steps: number;
  readonly shapes: readonly ShapeMaker[];
}

/**
 * `count` bodies dropped in layers into a walled pit that grows with the count. Tests broad and
 * narrow phase throughput and contact solving at scale.
 */
function makePile({ id, description, count: defaultCount, steps, shapes }: PileOptions): Fixture {
  return {
    id,
    description,
    focus: 'throughput',
    defaults: { count: defaultCount, seed: 1 },
    build({ count, seed }) {
      const rng = new Rng(seed);
      const pit = Math.max(3, Math.ceil(Math.sqrt(count) * 0.3));
      const bodies: BodyDesc[] = [ground(pit + 10), ...walls(pit, 6)];

      const spacing = 1.1;
      const perLayer = Math.max(1, Math.floor((2 * pit) / spacing)) ** 2;
      const side = Math.sqrt(perLayer);
      for (let i = 0; i < count; i++) {
        const shape = rng.pick(shapes)(rng);
        const layer = Math.floor(i / perLayer);
        const cell = i % perLayer;
        const x = -pit + spacing / 2 + (cell % side) * spacing + rng.range(-0.05, 0.05);
        const z = -pit + spacing / 2 + Math.floor(cell / side) * spacing + rng.range(-0.05, 0.05);
        const y = 2 + layer * spacing + boundingRadius(shape);
        bodies.push({
          type: 'dynamic',
          shape,
          position: [x, y, z],
          rotation: randomRotation(rng),
          material: { friction: 0.6, restitution: 0.1 },
        });
      }
      const height = 2 + (count / perLayer) * spacing;
      return {
        world: {},
        bodies,
        events: [],
        steps,
        camera: { position: [pit * 1.6, height * 0.8 + pit, pit * 2.2], target: [0, height * 0.25, 0] },
      };
    },
  };
}

export const pile = makePile({
  id: 'pile',
  description: 'Mixed shapes falling into a walled pit; count = dynamic bodies',
  count: 1000,
  steps: 600,
  shapes: MIXED,
});

/** The mixed pile at 10 times the size. Fewer steps: the bodies settle in the same time. */
export const pile10k = makePile({
  id: 'pile-10k',
  description: 'The mixed pile with 10,000 bodies; count = dynamic bodies',
  count: 10_000,
  steps: 300,
  shapes: MIXED,
});

export const convexPile = makePile({
  id: 'convex-pile',
  description: 'Convex hulls (rock shapes) only, falling into a walled pit; count = dynamic bodies',
  count: 1000,
  steps: 600,
  shapes: CONVEX,
});
