# physics-eval

Compare the performance and determinism of web physics engines (WASM and plain JavaScript) through one TypeScript interface.
The engines are Rapier, Jolt, PhysX, Ammo (Bullet), Havok, Box3D, crashcat and cannon-es.
The same data-only scenes (fixtures) run on each engine.
A three.js viewer shows them side by side, so you can see how the engines behave differently.

## Engines

| Key | Package | Engine version | Snapshot | Notes |
|---|---|---|:-:|---|
| `rapier/compat` | `@dimforge/rapier3d-compat` 0.21 | 0.21.0 | yes | Default build |
| `rapier/simd` | `@dimforge/rapier3d-simd-compat` 0.21 | 0.21.0 | yes | WASM SIMD |
| `rapier/deterministic` | `@dimforge/rapier3d-deterministic-compat` 0.21 | 0.21.0 | yes | Claims cross-platform determinism |
| `jolt/wasm` | `jolt-physics` 1.1 (`wasm-compat`) | 1.1.2 | yes | |
| `jolt/wasm-mt` | `jolt-physics` 1.1 (`wasm-compat-multithread`) | 1.1.2 | yes | 4 worker threads; needs `SharedArrayBuffer` |
| `physx/pgs` | `physx-js-webidl` 2.9 | PhysX 5.12.0 | no | PGS solver |
| `physx/tgs` | same | PhysX 5.12.0 | no | TGS solver |
| `physx/tgs-det` | same | PhysX 5.12.0 | no | TGS + `eENABLE_ENHANCED_DETERMINISM` |
| `ammo/wasm` | `ammojs-typed` 1.1 (WASM build) | 1.1.0 | no | Bullet 2.x |
| `havok/wasm` | `@babylonjs/havok` 1.3 | 1.3.14 | no | The build Babylon.js ships; closed source, MIT-licensed binary |
| `box3d/wasm` | `box3d.js` 0.1 | Box3D 0.1.0 | no | Erin Catto's Box3D, single-threaded build |
| `box3d/wasm-mt` | same (`box3d.js/mt`) | Box3D 0.1.0 | no | Multithreaded build: 5 threads, the same as `jolt/wasm-mt`; needs `SharedArrayBuffer` |
| `crashcat/js` | `crashcat` 0.0 | 0.0.5 | yes | Pure TypeScript, modelled on Jolt; snapshot by serializing the world to JSON |
| `cannon/js` | `cannon-es` 0.20 | 0.20.0 | no | Pure JavaScript; no CCD; capsules are a cylinder and two spheres; no triangle meshes |

Each engine is loaded with a dynamic import, so a run downloads and compiles only the engines it asks for.

## Quick start

Requires Node 24 (tested on 24.22) and pnpm.

The scripts run the TypeScript with Node's own type stripping, with no loader such as tsx, so engine packages load as published.
The code must therefore use only syntax that Node can strip (`erasableSyntaxOnly` in `tsconfig.json`): no constructor parameter properties, enums or namespaces.
A JSON import needs `with { type: 'json' }`.

```powershell
pnpm install
```

```powershell
pnpm dev
```

`pnpm dev` starts the viewer at http://localhost:5199.
Use the panel to change the engine, fixture, body count, seed and speed, or to pause, step once and reset.
The URL also accepts `?engine=jolt/wasm&fixture=pile&count=500&seed=1`.
The HUD shows the mean step time over the last 60 steps.

```powershell
pnpm bench --engine all --fixture pile
```

```powershell
pnpm determinism --engine rapier,physx --fixture pyramid
```

```powershell
pnpm test
```

```powershell
pnpm typecheck
```

```powershell
pnpm report --update
```

`pnpm report --update` copies the newest `results/bench*.json` and `results/determinism-*.json` to `docs/data/machines/<machine>/` and rebuilds the report page, [docs/benchmark-and-determinism.html](docs/benchmark-and-determinism.html), from every machine folder.
Without `--update` it rebuilds the page from what is already in `docs/data/machines/`.
`--bench path` and `--determinism path` copy those files instead of the newest ones.
`--merge` keeps the machine's other results and replaces only the engine and scene pairs in the new files, so a run of a few engines can be added to a full run.
To test only some engines, set `ENGINE` the same way as `--engine`: `$env:ENGINE='havok,box3d'; pnpm test`.

`--engine` takes a comma list of full keys (`physx/tgs`), family names (`rapier` means every `rapier/*` build) or `all`.
`--fixture` takes a comma list of fixture ids or `all`.

### `pnpm bench`

| Option | Default | Meaning |
|---|---|---|
| `--engine` | `all` | Engines to run |
| `--fixture` | `all` | Fixtures to run |
| `--count N` | per fixture | Scene size (see [Fixtures](#fixtures)) |
| `--seed N` | 1 | Seed for the fixture's PRNG |
| `--runs N` | 3 | Runs per engine and fixture; the report shows medians |
| `--warmup N` | 60 | Steps before timing starts |
| `--steps N` | per fixture | Steps per run |
| `--machine name` | CPU and OS, such as `12th-gen-intel-core-i9-12900h-win32` | Name of the machine's folder in `docs/data/machines/` |
| `--budget S` | 180 | Seconds one run may take; a run that takes longer stops and is marked too slow |
| `--out path` | `results/bench-<platform>-<arch>-<time>.json` | Report path; a `.md` file is written next to it |

Each engine and fixture pair runs in its own Node process.
If the process fails, it is run once more; if it fails again, the pair is recorded under `failures` with a short cause (such as running out of memory), and the report shows it as failed.
The report gives the load time (WASM compile and init), the build time, step-time median, p95, p99 and max, the readback time, and whether all runs ended on the same state hash.

### `pnpm determinism`

| Option | Default | Meaning |
|---|---|---|
| `--engine` | `all` | Engines to check |
| `--fixture` | `all` | Fixtures to check |
| `--count N` | per fixture | Scene size |
| `--seed N` | 1 | Seed |
| `--steps N` | per fixture | Steps per run |
| `--every N` | 30 | Hash the state every N steps |
| `--machine name` | CPU and OS | Name of the machine's folder in `docs/data/machines/` |
| `--budget S` | 180 | Seconds one run may take; a run that takes longer stops, its checks are skipped and no golden file is written |
| `--update-golden` | off | Write the golden files from this host instead of comparing with them |

The report is written to `results/determinism-<platform>-<arch>.md`.
The command exits with code 1 when a check that must match diverges (see below).

## Determinism checks

The state is the position, rotation and velocity of every body.
A hash of its raw float bits is taken every `--every` steps.
When two hashes differ, the report gives the first step that differs and the largest position difference at the last step.

| Check | What it compares | Must match? |
|---|---|---|
| `same-process` | Two runs in one process | yes |
| `fresh-process` | A run in a new Node process against the first run | yes |
| `snapshot-restore` | A run restored from a snapshot taken halfway, against the reference | yes, when the engine supports snapshots |
| `insertion-order` | The same bodies added in a shuffled order | no (informational) |
| `golden` | Hashes stored in `results/golden/` | yes, only for engines that claim cross-platform determinism |

The golden files are the cross-platform check.
They are committed, and the current ones were recorded on Windows x64 with Node 24.
To compare another platform, run `pnpm determinism` on it and read the `golden` column.
After a fixture or engine change, run `pnpm determinism --update-golden` and commit the new files.
Golden files are keyed by fixture, count, seed and step count: `results/golden/<engine>/<fixture>-c<count>-s<seed>-n<steps>.json`.

## Fixtures

All fixtures are data only.
They are built from a seeded PRNG (mulberry32), and use only + − × ÷ and `sqrt`, so a scene is bit-identical on every platform.

| Id | Default count | Steps | What it tests |
|---|--:|--:|---|
| `pyramid` | 20 (rows) | 900 | A box pyramid stays stable, then a heavy ball hits it at step 360 (CCD, stacking, a body added mid-run) |
| `inverted-pyramid` | 20 (rows) | 600 | An upside-down pyramid that must collapse (contact-rich, chaotic) |
| `pile` | 1000 (bodies) | 600 | Boxes, spheres, capsules, cylinders and convex hulls dropped into a walled pit (broadphase, mixed shapes) |
| `convex-pile` | 1000 (bodies) | 600 | The same pit with convex hulls only, 24 to 40 corners each (Box3D takes at most about 44) (convex-convex contacts) |
| `pile-10k` | 10000 (bodies) | 300 | The mixed pile at 10,000 bodies in a bigger pit (scaling, threads) |
| `dominoes` | 200 | 2300 | A line of dominoes; the first one starts leaning (long chain of contacts) |

A fixture can also script events at a given step: impulse, set velocity, kinematic target, add a body and remove a body.

## Results

The report is published at https://directivegames.github.io/physics-eval/ (GitHub Pages, from `docs/`).
It is generated by `pnpm report` from `docs/data/machines/<machine>/bench.json`, `determinism.json` and the golden files, and covers:
step time by scene, load and build time, a feature comparison, the determinism checks, and insertion-order drift.

### Adding another machine

Every machine has its own folder in `docs/data/machines/`, and the report shows the machines side by side: one row per machine in each chart, machine A solid and the others dashed.
Machine A is the one that recorded the golden files.

1. On the other machine, pull this repo and run `pnpm install`.
2. Run `pnpm bench --out results/bench.json`, then `pnpm determinism`.
   The determinism check compares with the golden files already in the repo, so its `golden` column says whether this machine gives the same result as machine A.
3. Run `pnpm report --update`, then commit `docs/data/machines/<machine>/` and the page.

Do not commit new golden files from the second machine: they would replace machine A's reference.
Give two machines with the same CPU and OS different names with `--machine`.

## Layout

```text
src/
  core/          Interface (types.ts), PRNG, hashing, stats, fixture types, Simulation runner, shape volumes
  engines/       One adapter per engine, and registry.ts (keys, labels, loaders)
  fixtures/      The scenes, and index.ts (the fixture list)
  bench/         Benchmark runner and CLI
  determinism/   Determinism checks and CLI
  node/          Child-process runner (one engine per process)
  report/        Builds the report page from docs/data/machines
  viz/           three.js viewer
tests/           QUnit conformance tests, run against every engine
results/         Reports (git-ignored) and golden hashes (committed)
docs/            The report page (GitHub Pages) and its data
```

## The interface

`src/core/types.ts` defines `PhysicsEngine` (creates worlds and reports its capabilities) and `PhysicsWorld`.
These rules keep the comparison fair:

- **Flat arrays across the WASM boundary.**
  `readTransforms` writes 7 floats per body (position, quaternion xyzw).
  `readVelocities` writes 6 floats per body (linear, angular).
  `raycastBatch` takes 6 floats per ray and writes 2 per hit (body id, distance).
  Each engine pays the same crossing cost.
- **Dense body ids.** Ids are assigned in insertion order and never reused. A removed body's slot stays empty.
- **Shapes.** Box, sphere, capsule, cylinder, convex hull and triangle mesh. Capsules and cylinders run along Y.
- **World settings.** Gravity, `dt`, solver iterations, substeps, sleep, and the friction and restitution combine rules.
  Defaults: `dt` 1/60, 4 iterations, 1 substep, sleep off, friction `average`, restitution `max`.
  Sleep is off by default so that idle bodies do not make an engine look faster.
- **Optional `snapshot` and `restore`.** Engines without them report it in their capabilities, and the snapshot check is skipped.

`Simulation` (`src/core/simulation.ts`) builds a fixture on a world, plays its scripted events, maps ids when the insertion order is shuffled, and takes snapshots.

## Engine notes

- **Rapier.** Substeps are run as several steps of `dt / substeps`. Combine rules are set per collider.
- **Jolt.**
  Friction always combines as the geometric mean; the combine setting is ignored.
  The temp allocator is a fixed 10 MB, so the contact constraint limit is 10240. A larger value runs out of memory.
  The WASM is embedded in a 3 MB JavaScript file. `jolt/wasm-mt` always starts a pool of 16 worker threads when it loads, and each one loads that file again.
  Results from before 2026-12-07 ran under tsx, which rewrote that file in every thread, so their load times are several times too high.
  `jolt/wasm-mt` uses 4 worker threads (`JoltSettings.mMaxWorkerThreads`, see `JOLT_MT_WORKERS`).
  It needs `SharedArrayBuffer`: always there in Node, and in a browser only on a cross-origin isolated page, so the Vite server sends the COOP and COEP headers.
- **PhysX.**
  The npm build targets only the web and web workers.
  In Node, `src/engines/physx/load.ts` makes it look like a web worker during init, and passes the WASM bytes directly.
  Each shape needs simulation filter data, or bodies fall through the ground.
  Cylinders are cooked as 24-sided convex meshes.
  Raycasts take the nearest of the touch hits.
  All three variants share one PhysX module per process.
- **Ammo.**
  Mass is computed as density × shape volume.
  Bullet multiplies friction and restitution, so for any rule but `multiply` the adapter sets √value per body, and a pair combines as the geometric mean. That equals `average` and `max` only when both values are equal; restitution `max` against a 0-restitution body gives 0.
  Convex hulls keep Bullet's collision margin.
- **Havok.**
  The ES build is compiled for the web only; in Node `src/engines/havok/load.ts` passes the WASM bytes directly.
  The package does not export its `package.json`, so the version is read from disk in Node and injected by Vite in the browser.
  The JS API has no solver iteration setting, no CCD switch and no snapshot.
  Combine rules map 1:1.
- **Box3D.**
  `solverIterations` maps to the `subStepCount` of `b3World_Step`: Box3D solves with substeps, not iterations.
  Friction always combines as the geometric mean and restitution as the max.
  Cylinders are 24-sided hulls from `b3CreateCylinder(height, radius, yOffset, sides)`; the shape spans `yOffset` to `yOffset + height`.
  `ccd` maps to `isBullet`. Box3D can record and replay a world but not save and restore it.
  The browser uses the `box3d.js/inline` build, because the package does not export its `.wasm` path.
  `box3d/wasm-mt` loads `box3d.js/mt` (`mt-inline` in the browser) and sets `workerCount` to 5 (`BOX3D_MT_WORKERS`).
  Box3D counts the calling thread in `workerCount`, so that is the same 5 threads as `jolt/wasm-mt` (4 workers and the caller).
  The threaded build sometimes stops with "memory access out of bounds" while adding bodies (seen once in about ten runs of `pile`); the retry of a failed process covers it.
- **crashcat.**
  Pure TypeScript, so there is no module to load or compile.
  `solverIterations` maps to the velocity iterations; position iterations keep their default.
  Combine rules are set per body (`MaterialCombineMode`). `ccd` sets the motion quality to `LINEAR_CAST`.
  Snapshot and restore serialize the whole world to JSON and read it back.
  On `pyramid`, a second world in the same process differs from the first after the ball is added (step 420), and so does a restored world; a new process matches. The adapter keeps no state between worlds, so the state that carries over is inside crashcat 0.0.5.
- **cannon-es.**
  Pure JavaScript, with the sweep-and-prune broad phase (`SAPBroadphase`) and `GSSolver` iterations.
  cannon-es multiplies friction and restitution, so the adapter makes one material per friction and restitution pair and a `ContactMaterial` for every pair of materials, with the combined values.
  Mass is computed as density × shape volume.
  There is no capsule shape: a capsule is a cylinder and two spheres on one body. Cylinders have 24 sides; convex hulls are built with three's `ConvexHull`.
  Triangle meshes collide only with spheres and planes, so the adapter does not offer them. There is no CCD and no snapshot.
  Kinematic targets are reached by setting the velocity for one step.
  It is slow on large scenes, so its biggest runs stop at the time budget (`--budget`).

Differences in behaviour show in the viewer.
Example: in `inverted-pyramid`, Rapier leaves 68–95 of 210 boxes fallen, while the other engines leave about 208.

## Adding an engine

1. Write `src/engines/<name>/<name>.ts`, a `createXEngine(module, ...)` that returns a `PhysicsEngine`.
   Put the loader in `load.ts` if the module needs special loading in Node or the browser.
2. Add one entry per build to `ENGINES` in `src/engines/registry.ts`.
3. Run `pnpm test`. The conformance tests run against every registered engine.
4. Run `pnpm determinism --engine <name> --update-golden` and commit the golden files.

If the engine needs a `.wasm` URL in the browser, import it with Vite's `?url` suffix, as the PhysX, Ammo and Havok loaders do.
Add its colour and its row of static facts (language, license, friction mixing, solver setting) to `src/report/build.ts`.

## Adding a fixture

1. Write `src/fixtures/<name>.ts`, exporting a `Fixture` (`id`, `description`, `focus`, `defaults`, `build`).
   `build` returns the world settings, bodies, scripted events, step count and camera.
   Use the `Rng` passed in for anything random, and no trigonometry, so the scene stays bit-identical across platforms.
2. Add it to `FIXTURES` in `src/fixtures/index.ts`.
3. Run `pnpm determinism --fixture <name> --update-golden` and commit the golden files.
