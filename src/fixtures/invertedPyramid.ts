import type { Fixture } from '../core/fixture.ts';
import type { BodyDesc } from '../core/types.ts';
import { ground } from './helpers.ts';

/**
 * The pyramid upside down: one box at the bottom, `count` boxes in the top row. Each box sits
 * half on the box below, with its centre just past that box's edge, so the stack tips over on its
 * own and collapses. The start is mirror-symmetric about x = 0, so any asymmetry in the result
 * comes from the solver: a sharp determinism and solver-order test with no scripted input.
 */
export const invertedPyramid: Fixture = {
  id: 'inverted-pyramid',
  description: 'Box pyramid upside down, balanced on one box; it collapses on its own; count = boxes in the top row',
  focus: 'stability',
  defaults: { count: 20, seed: 1 },
  build({ count }) {
    const half = 0.5;
    const gap = 0.01;
    const bodies: BodyDesc[] = [ground(Math.max(60, count * 4))];
    for (let row = 0; row < count; row++) {
      const inRow = row + 1;
      const startX = -((inRow - 1) * (2 * half + gap)) / 2;
      for (let i = 0; i < inRow; i++) {
        bodies.push({
          type: 'dynamic',
          shape: { type: 'box', halfExtents: [half, half, half] },
          position: [startX + i * (2 * half + gap), half + row * 2 * half, 0],
        });
      }
    }
    return {
      world: { solverIterations: 8 },
      bodies,
      events: [],
      steps: 600,
      camera: { position: [0, count * 0.6, count * 2.2 + 8], target: [0, count * 0.4, 0] },
    };
  },
};
