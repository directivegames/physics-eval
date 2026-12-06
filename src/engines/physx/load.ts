import type { PhysXModule } from './physx.ts';

const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && !!process.versions?.node;

/**
 * Load physx-js-webidl. The npm build targets only web and web workers, and throws under Node.
 * In Node, make it see a web worker for the length of its init: hide `process.versions.node`,
 * define `WorkerGlobalScope`, and hand it the WASM bytes so it never fetches.
 */
export async function loadPhysX(): Promise<PhysXModule> {
  const { default: PhysX } = await import('physx-js-webidl');
  // The typings name the argument `target`, but it is the Emscripten module object.
  const init = PhysX as unknown as (module: { wasmBinary?: Uint8Array; locateFile?: () => string }) => Promise<PhysXModule>;
  if (!isNode) {
    const { default: wasmUrl } = await import('physx-js-webidl/physx-js-webidl.wasm?url');
    return init({ locateFile: () => wasmUrl });
  }

  const fs = await import('node:fs');
  const wasmUrl = new URL('physx-js-webidl.wasm', import.meta.resolve('physx-js-webidl'));
  const wasmBinary = fs.readFileSync(wasmUrl);

  const g = globalThis as { WorkerGlobalScope?: unknown };
  const versions = Object.getOwnPropertyDescriptor(process, 'versions');
  const hadWorkerScope = 'WorkerGlobalScope' in g;
  if (!versions?.configurable) throw new Error('PhysX: cannot hide process.versions to load the web build');
  Object.defineProperty(process, 'versions', { ...versions, value: { ...process.versions, node: undefined } });
  if (!hadWorkerScope) g.WorkerGlobalScope = class WorkerGlobalScope {};
  try {
    return await init({ wasmBinary });
  } finally {
    Object.defineProperty(process, 'versions', versions);
    if (!hadWorkerScope) delete g.WorkerGlobalScope;
  }
}
