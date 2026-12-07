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
  {
    key: 'jolt/wasm',
    label: 'Jolt',
    load: async () => {
      const [{ default: initJolt }, { createJoltEngine }, pkg] = await Promise.all([
        import('jolt-physics/wasm-compat'),
        import('./jolt/jolt.ts'),
        packageVersion(import('jolt-physics/package.json', { with: { type: 'json' } })),
      ]);
      return createJoltEngine(await initJolt(), pkg);
    },
  },
  {
    key: 'jolt/wasm-mt',
    label: 'Jolt (multithreaded)',
    load: async () => {
      const [{ default: initJolt }, { createJoltEngine }, pkg] = await Promise.all([
        import('jolt-physics/wasm-compat-multithread'),
        import('./jolt/jolt.ts'),
        packageVersion(import('jolt-physics/package.json', { with: { type: 'json' } })),
      ]);
      return createJoltEngine(await initJolt(), pkg, 'wasm-mt');
    },
  },
  ...(['pgs', 'tgs', 'tgs-det'] as const).map(
    (variant): EngineEntry => ({
      key: `physx/${variant}`,
      label: { pgs: 'PhysX (PGS)', tgs: 'PhysX (TGS)', 'tgs-det': 'PhysX (TGS, enhanced determinism)' }[variant],
      load: async () => {
        const [{ loadPhysX }, { createPhysXEngine }, pkg] = await Promise.all([
          import('./physx/load.ts'),
          import('./physx/physx.ts'),
          packageVersion(import('physx-js-webidl/package.json', { with: { type: 'json' } })),
        ]);
        return createPhysXEngine(await physx(loadPhysX), variant, pkg);
      },
    }),
  ),
  {
    key: 'ammo/wasm',
    label: 'Ammo (Bullet)',
    load: async () => {
      const [{ loadAmmo }, { createAmmoEngine }, pkg] = await Promise.all([
        import('./ammo/load.ts'),
        import('./ammo/ammo.ts'),
        packageVersion(import('ammojs-typed/package.json', { with: { type: 'json' } })),
      ]);
      return createAmmoEngine(await loadAmmo(), pkg);
    },
  },
  {
    key: 'havok/wasm',
    label: 'Havok',
    load: async () => {
      const [{ loadHavok, havokVersion }, { createHavokEngine }] = await Promise.all([
        import('./havok/load.ts'),
        import('./havok/havok.ts'),
      ]);
      return createHavokEngine(await loadHavok(), await havokVersion());
    },
  },
  {
    key: 'box3d/wasm',
    label: 'Box3D',
    load: async () => {
      const [{ loadBox3D }, { createBox3DEngine }] = await Promise.all([import('./box3d/load.ts'), import('./box3d/box3d.ts')]);
      return createBox3DEngine(await loadBox3D());
    },
  },
  {
    key: 'box3d/wasm-mt',
    label: 'Box3D (multithreaded)',
    load: async () => {
      const [{ loadBox3D }, { createBox3DEngine }] = await Promise.all([import('./box3d/load.ts'), import('./box3d/box3d.ts')]);
      return createBox3DEngine(await loadBox3D(true), 'wasm-mt');
    },
  },
  {
    key: 'crashcat/js',
    label: 'crashcat',
    load: async () => {
      const [{ createCrashcatEngine }, pkg] = await Promise.all([import('./crashcat/crashcat.ts'), packageVersion(import('../../node_modules/crashcat/package.json', { with: { type: 'json' } }))]);
      return createCrashcatEngine(pkg);
    },
  },
  {
    key: 'cannon/js',
    label: 'cannon-es',
    load: async () => {
      const [{ createCannonEngine }, pkg] = await Promise.all([import('./cannon/cannon.ts'), packageVersion(import('../../node_modules/cannon-es/package.json', { with: { type: 'json' } }))]);
      return createCannonEngine(pkg);
    },
  },
];

async function packageVersion(json: Promise<{ default: { version: string } }>): Promise<string> {
  return (await json).default.version;
}

/** One PhysX module per process: the variants share it (and its foundation). */
let physxModule: ReturnType<typeof import('./physx/load.ts')['loadPhysX']> | undefined;
function physx(load: typeof import('./physx/load.ts')['loadPhysX']): ReturnType<typeof load> {
  physxModule ??= load();
  return physxModule;
}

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
