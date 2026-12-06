import type { Fixture } from '../core/fixture.ts';
import type { BodyDesc, Quat } from '../core/types.ts';
import { ground } from './helpers.ts';

/**
 * 15 degrees about -Z, so the top leans towards +X. A literal, not Math.sin/cos, so the scene is
 * bit-identical on every platform: sin(7.5 deg), cos(7.5 deg).
 */
const LEAN_15_DEG: Quat = [0, 0, -0.13052619222005157, 0.9914448613738104];

/**
 * A straight line of `count` dominoes. The first one starts leaning 15 degrees past its balance
 * point, so gravity tips it into the next. A long causal chain: any difference between two runs
 * grows as it travels, so it shows determinism problems quickly.
 */
export const dominoes: Fixture = {
  id: 'dominoes',
  description: 'Line of dominoes; the first starts leaning and topples the rest; count = dominoes',
  focus: 'correctness',
  defaults: { count: 200, seed: 1 },
  build({ count }) {
    const half = [0.05, 0.5, 0.25] as const;
    const spacing = 0.6;
    const length = (count - 1) * spacing;
    const bodies: BodyDesc[] = [ground(Math.max(20, length / 2 + 10), 0.6)];
    for (let i = 0; i < count; i++) {
      const leaning = i === 0;
      bodies.push({
        type: 'dynamic',
        shape: { type: 'box', halfExtents: half },
        // Leaning, the lowest corner sits 0.5 cos 15 + 0.05 sin 15 = 0.5025 below the centre.
        position: [-length / 2 + i * spacing, leaning ? 0.503 : half[1], 0],
        ...(leaning ? { rotation: LEAN_15_DEG } : {}),
        material: { friction: 0.6, density: 600 },
      });
    }
    return {
      world: { solverIterations: 6 },
      bodies,
      events: [],
      // The wave moves about one domino per 10 steps (Rapier, 200 dominoes: last falls at step ~2000).
      steps: Math.max(600, count * 10 + 300),
      camera: { position: [-length / 2 - 4, 6, 10], target: [-length / 2 + 6, 0, 0] },
    };
  },
};
