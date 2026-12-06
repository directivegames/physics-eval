import type { AmmoModule } from './ammo.ts';

const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && !!process.versions?.node;

/**
 * Load the ammo.js WASM build from ammojs-typed. In Node the loader finds the .wasm next to
 * itself; in the browser it is told the URL Vite serves the file at.
 */
export async function loadAmmo(): Promise<AmmoModule> {
  const mod = await import('ammojs-typed/wasm');
  const Ammo = ((mod as { default?: unknown }).default ?? mod) as (this: unknown, module?: object) => Promise<AmmoModule>;
  // The loader ends with `this.Ammo = ...`, written for sloppy-mode scripts. Bundled as an ES
  // module (strict) `this` is undefined, so give it one.
  if (isNode) return Ammo.call(globalThis);
  const { default: wasmUrl } = await import('ammojs-typed/ammo.wasm.wasm?url');
  return Ammo.call(globalThis, { locateFile: () => wasmUrl });
}
