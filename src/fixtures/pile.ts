import type { Fixture } from '../core/fixture.ts';
import { Rng } from '../core/rng.ts';
import type { BodyDesc, ShapeDesc } from '../core/types.ts';
import { boundingRadius, ground, randomConvexPoints, randomRotation, walls } from './helpers.ts';

/**
 * `count` mixed bodies (boxes, spheres, capsules, cylinders, convex hulls) dropped into a walled
 * pit. Tests broad and narrow phase throughput and contact solving at scale.
 */
export const pile: Fixture = {
  id: 'pile',
  description: 'Mixed shapes falling into a walled pit; count = dynamic bodies',
  focus: 'throughput',
  defaults: { count: 1000, seed: 1 },
  build({ count, seed }) {
    const rng = new Rng(seed);
    const pit = Math.max(3, Math.ceil(Math.sqrt(count) * 0.3));
    const bodies: BodyDesc[] = [ground(pit + 10), ...walls(pit, 6)];

    const shapes: (() => ShapeDesc)[] = [
      () => ({ type: 'box', halfExtents: [rng.range(0.2, 0.5), rng.range(0.2, 0.5), rng.range(0.2, 0.5)] }),
      () => ({ type: 'sphere', radius: rng.range(0.2, 0.5) }),
      () => ({ type: 'capsule', halfHeight: rng.range(0.2, 0.4), radius: rng.range(0.15, 0.3) }),
      () => ({ type: 'cylinder', halfHeight: rng.range(0.2, 0.4), radius: rng.range(0.2, 0.4) }),
      () => ({ type: 'convex', points: randomConvexPoints(rng, 12, rng.range(0.3, 0.5)) }),
    ];

    const spacing = 1.1;
    const perLayer = Math.max(1, Math.floor((2 * pit) / spacing)) ** 2;
    const side = Math.sqrt(perLayer);
    for (let i = 0; i < count; i++) {
      const shape = rng.pick(shapes)();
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
      steps: 600,
      camera: { position: [pit * 1.6, height * 0.8 + pit, pit * 2.2], target: [0, height * 0.25, 0] },
    };
  },
};
