import type { Fixture } from '../core/fixture.ts';
import type { BodyDesc } from '../core/types.ts';
import { ground } from './helpers.ts';

/** Step at which the ball is launched: the pyramid has had 6 s to settle. */
export const PYRAMID_BALL_STEP = 360;

/**
 * A 2D pyramid of boxes, `count` boxes wide at the base, in two phases:
 * 1. Steps 0-359, stability: a good solver holds the stack still; a weak one lets it creep,
 *    jitter or collapse.
 * 2. From step 360, impact: a heavy ball (CCD on) smashes through the middle rows and the
 *    pyramid collapses. Hundreds of contacts breaking and re-forming at once, so it stresses the solver
 *    and shows determinism problems quickly.
 */
export const pyramid: Fixture = {
  id: 'pyramid',
  description: 'Box pyramid that settles, then a ball knocks it down; count = boxes in the base row',
  focus: 'stability',
  defaults: { count: 20, seed: 1 },
  build({ count }) {
    const half = 0.5;
    const gap = 0.01;
    // Wide enough that the ball and flying boxes come to rest on it.
    const bodies: BodyDesc[] = [ground(Math.max(150, count * 8))];
    for (let row = 0; row < count; row++) {
      const inRow = count - row;
      const startX = -((inRow - 1) * (2 * half + gap)) / 2;
      for (let i = 0; i < inRow; i++) {
        bodies.push({
          type: 'dynamic',
          shape: { type: 'box', halfExtents: [half, half, half] },
          position: [startX + i * (2 * half + gap), half + row * 2 * half, 0],
        });
      }
    }

    // Fly at the pyramid's face (-Z) at 40% of its height, 40% of its base wide. Damage at the base
    // alone is not enough: the offset rows bridge a gap like a corbel arch. Cutting through the
    // middle rows drops the whole top half. Over the 15 m flight (1 s) gravity
    // drops the ball about 4.9 m, so it starts that much higher. Damping makes it stop afterwards.
    const radius = Math.max(0.75, count * 0.2);
    const speed = 15;
    const distance = 15;
    const aimY = Math.max(radius, count * 0.4);
    const flight = distance / speed;
    const startY = aimY + 0.5 * 9.81 * flight * flight;
    const ball: BodyDesc = {
      type: 'dynamic',
      shape: { type: 'sphere', radius },
      position: [0, startY, distance],
      linearVelocity: [0, 0, -speed],
      linearDamping: 0.2,
      angularDamping: 1,
      material: { density: 5000, friction: 0.5, restitution: 0.1 },
      ccd: true,
    };

    return {
      world: { solverIterations: 8 },
      bodies,
      events: [{ step: PYRAMID_BALL_STEP, kind: 'add', desc: ball }],
      steps: PYRAMID_BALL_STEP + 540,
      camera: { position: [count * 1.2 + 8, count * 0.6 + 2, count * 1.2 + 10], target: [0, count * 0.3, 0] },
    };
  },
};
