import type { Box3DModule } from './box3d.ts';

const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && !!process.versions?.node;

/**
 * Load box3d.js. In Node the default build reads the .wasm next to itself. The package does not
 * export its .wasm path for bundlers, so the browser uses the build with the WASM inlined.
 * `threaded` loads the pthreads build, which needs SharedArrayBuffer (cross-origin isolation in a browser).
 */
export async function loadBox3D(threaded = false): Promise<Box3DModule> {
  const { default: Box3D } = threaded
    ? isNode
      ? await import('box3d.js/mt')
      : await import('box3d.js/mt-inline')
    : isNode
      ? await import('box3d.js')
      : await import('box3d.js/inline');
  return (await Box3D()) as Box3DModule;
}
