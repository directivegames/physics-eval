import type { HavokModule } from './havok.ts';

const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && !!process.versions?.node;

/**
 * Load Havok from @babylonjs/havok. The ES build is compiled for the web only and fetches its
 * .wasm by URL; in Node hand it the bytes instead, in the browser the URL Vite serves.
 */
export async function loadHavok(): Promise<HavokModule> {
  const { default: HavokPhysics } = await import('@babylonjs/havok');
  const init = HavokPhysics as unknown as (module: { wasmBinary?: Uint8Array; locateFile?: () => string }) => Promise<HavokModule>;
  if (!isNode) {
    const { default: wasmUrl } = await import('@babylonjs/havok/lib/esm/HavokPhysics.wasm?url');
    return init({ locateFile: () => wasmUrl });
  }
  const fs = await import('node:fs');
  const wasmBinary = fs.readFileSync(new URL('HavokPhysics.wasm', import.meta.resolve('@babylonjs/havok')));
  return init({ wasmBinary });
}

declare const __HAVOK_VERSION__: string | undefined;

/**
 * The package does not export its package.json. Vite injects the version for the browser
 * (vite.config.ts); Node reads the file next to the resolved entry.
 */
export async function havokVersion(): Promise<string> {
  if (typeof __HAVOK_VERSION__ === 'string') return __HAVOK_VERSION__;
  const fs = await import('node:fs');
  const json = fs.readFileSync(new URL('../../package.json', import.meta.resolve('@babylonjs/havok')), 'utf8');
  return (JSON.parse(json) as { version: string }).version;
}
