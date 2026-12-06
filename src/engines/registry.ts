import type { PhysicsEngine } from '../core/types.ts';
import type { RapierModule } from './rapier/rapier.ts';

/**
 * Every engine build the suite can run. Loaders use dynamic imports, so a run only downloads and
 * compiles the WASM of the engines it asks for. Add an engine by adding entries here.
 */
export interface EngineEntry {
  readonly key: string;
  readonly label: string;
  load(): Promise<PhysicsEngine>;
}

async function rapier(load: () => Promise<unknown>, variant: 'compat' | 'simd' | 'deterministic'): Promise<PhysicsEngine> {
  const [mod, { createRapierEngine }] = await Promise.all([load(), import('./rapier/rapier.ts')]);
  const R = ((mod as { default?: RapierModule }).default ?? mod) as RapierModule;
  await R.init();
  return createRapierEngine(R, variant);
}

export const ENGINES: readonly EngineEntry[] = [
  {
    key: 'rapier/compat',
    label: 'Rapier (default)',
    load: () => rapier(() => import('@dimforge/rapier3d-compat'), 'compat'),
  },
  {
    key: 'rapier/simd',
    label: 'Rapier (SIMD)',
    load: () => rapier(() => import('@dimforge/rapier3d-simd-compat'), 'simd'),
  },
  {
    key: 'rapier/deterministic',
    label: 'Rapier (deterministic)',
    load: () => rapier(() => import('@dimforge/rapier3d-deterministic-compat'), 'deterministic'),
  },
];

const loaded = new Map<string, Promise<PhysicsEngine>>();

export function engineEntry(key: string): EngineEntry {
  const entry = ENGINES.find((e) => e.key === key);
  if (!entry) throw new Error(`Unknown engine "${key}". Known: ${ENGINES.map((e) => e.key).join(', ')}`);
  return entry;
}

/** Load an engine once per process; later calls share the instance. */
export function loadEngine(key: string): Promise<PhysicsEngine> {
  let engine = loaded.get(key);
  if (!engine) {
    engine = engineEntry(key).load();
    loaded.set(key, engine);
  }
  return engine;
}

/** Expand a comma list where `rapier` means every `rapier/*` build and `all` means every engine. */
export function resolveEngineKeys(spec: string): string[] {
  const keys = new Set<string>();
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part === 'all') ENGINES.forEach((e) => keys.add(e.key));
    else if (part.includes('/')) keys.add(engineEntry(part).key);
    else {
      const matches = ENGINES.filter((e) => e.key.startsWith(`${part}/`));
      if (matches.length === 0) engineEntry(part);
      matches.forEach((e) => keys.add(e.key));
    }
  }
  return [...keys];
}
