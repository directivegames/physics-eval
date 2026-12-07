/**
 * pnpm report [--update] [--merge] [--bench results/bench.json] [--determinism results/determinism-<host>.json]
 *
 * Builds docs/benchmark-and-determinism.html from docs/data/machines/<machine>/{bench,determinism}.json
 * and the golden files. Each machine that ran the benchmark has its own folder; the page pairs them.
 * `--update` (or an explicit path) first copies the newest results into the folder of the machine
 * that wrote them, so the page can always be rebuilt from what is committed. With `--merge` it keeps
 * the machine's other results and replaces only the engine and scene pairs of the new run.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BenchResult } from '../bench/benchmark.ts';
import { median } from '../core/stats.ts';
import type { Capabilities } from '../core/types.ts';
import type { Comparison } from '../determinism/determinism.ts';
import { machineId, parseArgs, REPO_ROOT, type HostInfo, type RunFailure } from '../node/spawn.ts';

interface BenchFile {
  readonly machine?: string;
  readonly host: HostInfo;
  readonly date: string;
  readonly results: readonly BenchResult[];
  /** Pairs whose process failed, such as an engine that ran out of memory. */
  readonly failures?: readonly RunFailure[];
}
interface DeterminismRow {
  readonly engine: string;
  readonly engineVersion: string;
  readonly crossPlatformDeterministic: boolean;
  readonly fixture: string;
  readonly params: { readonly count: number; readonly seed: number };
  readonly steps: number;
  readonly comparisons: readonly Comparison[];
}
interface DeterminismFile {
  readonly machine?: string;
  readonly host: HostInfo;
  readonly date: string;
  readonly checkpointEvery: number;
  readonly rows: readonly DeterminismRow[];
  readonly failures?: readonly RunFailure[];
}
interface Machine {
  readonly id: string;
  /** A, B, C: the order of the folders, with the machine that recorded the golden files first. */
  readonly key: string;
  readonly bench: BenchFile;
  readonly det: DeterminismFile;
}

// ---------------------------------------------------------------------------------------------
// Inputs

const args = parseArgs(process.argv.slice(2));
const MACHINES_DIR = path.join(REPO_ROOT, 'docs', 'data', 'machines');
const GOLDEN_DIR = path.join(REPO_ROOT, 'results', 'golden');
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const newest = (prefix: string): string | undefined =>
  fs
    .readdirSync(path.join(REPO_ROOT, 'results'))
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => path.join(REPO_ROOT, 'results', f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (args.has('update') || args.has('bench') || args.has('determinism')) {
  const benchFile = args.get('bench') ?? newest('bench');
  const detFile = args.get('determinism') ?? newest('determinism-');
  if (!benchFile || !detFile) throw new Error('No results to copy: run pnpm bench and pnpm determinism first.');
  const b = readJson<BenchFile>(path.resolve(REPO_ROOT, benchFile));
  const d = readJson<DeterminismFile>(path.resolve(REPO_ROOT, detFile));
  const id = b.machine ?? machineId(b.host);
  const detId = d.machine ?? machineId(d.host);
  if (id !== detId) throw new Error(`${benchFile} is from ${id} but ${detFile} is from ${detId}. Pass --bench and --determinism from one machine.`);
  const dir = path.join(MACHINES_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  // --merge keeps the machine's other results and replaces only the engine and scene pairs this run has.
  const merge = args.has('merge') && fs.existsSync(path.join(dir, 'bench.json')) && fs.existsSync(path.join(dir, 'determinism.json'));
  const key = (x: { engine: string; fixture: string }): string => `${x.engine} ${x.fixture}`;
  // A pair in the new run (a result or a failure) replaces the old result and failure of that pair.
  const mergeFile = <T extends { engine: string; fixture: string }>(
    old: { list: readonly T[]; failures?: readonly RunFailure[] },
    add: { list: readonly T[]; failures?: readonly RunFailure[] },
  ): { list: T[]; failures: RunFailure[] } => {
    const fresh = new Set([...add.list, ...(add.failures ?? [])].map(key));
    const keep = <U extends { engine: string; fixture: string }>(xs: readonly U[]): U[] => xs.filter((x) => !fresh.has(key(x)));
    return { list: [...keep(old.list), ...add.list], failures: [...keep(old.failures ?? []), ...(add.failures ?? [])] };
  };
  const oldB = merge ? readJson<BenchFile>(path.join(dir, 'bench.json')) : undefined;
  const oldD = merge ? readJson<DeterminismFile>(path.join(dir, 'determinism.json')) : undefined;
  const mb = oldB && mergeFile({ list: oldB.results, failures: oldB.failures }, { list: b.results, failures: b.failures });
  const md = oldD && mergeFile({ list: oldD.rows, failures: oldD.failures }, { list: d.rows, failures: d.failures });
  const bOut: BenchFile = mb ? { ...b, results: mb.list, failures: mb.failures } : b;
  const dOut: DeterminismFile = md ? { ...d, rows: md.list, failures: md.failures } : d;
  fs.writeFileSync(path.join(dir, 'bench.json'), JSON.stringify({ ...bOut, machine: id }, null, 2));
  fs.writeFileSync(path.join(dir, 'determinism.json'), JSON.stringify({ ...dOut, machine: id }, null, 2));
  process.stdout.write(`${merge ? 'Merged' : 'Copied'} ${path.relative(REPO_ROOT, benchFile)} and ${path.relative(REPO_ROOT, detFile)} ${merge ? 'into' : 'to'} docs/data/machines/${id}
`);
}

/** The CPU and OS that recorded most golden files; that machine is A. */
function goldenHost(): string | undefined {
  if (!fs.existsSync(GOLDEN_DIR)) return undefined;
  const counts = new Map<string, number>();
  for (const dir of fs.readdirSync(GOLDEN_DIR)) {
    for (const file of fs.readdirSync(path.join(GOLDEN_DIR, dir))) {
      const id = machineId(readJson<{ host: HostInfo }>(path.join(GOLDEN_DIR, dir, file)).host);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const machines: readonly Machine[] = (() => {
  const ids = fs.existsSync(MACHINES_DIR)
    ? fs.readdirSync(MACHINES_DIR).filter((d) => fs.existsSync(path.join(MACHINES_DIR, d, 'bench.json')) && fs.existsSync(path.join(MACHINES_DIR, d, 'determinism.json')))
    : [];
  if (ids.length === 0) throw new Error('No results in docs/data/machines: run pnpm bench, pnpm determinism and pnpm report --update.');
  const first = goldenHost();
  ids.sort((a, b) => Number(b === first) - Number(a === first) || a.localeCompare(b));
  return ids.map((id, i) => ({
    id,
    key: String.fromCharCode(65 + i),
    bench: readJson<BenchFile>(path.join(MACHINES_DIR, id, 'bench.json')),
    det: readJson<DeterminismFile>(path.join(MACHINES_DIR, id, 'determinism.json')),
  }));
})();
/** Machine A: the text, the determinism checks and the feature rows describe this one. */
const primary = machines[0]!;
const others = machines.slice(1);
const multi = machines.length > 1;
const bench = primary.bench;
const det = primary.det;

const FIXTURE_ORDER = ['pyramid', 'inverted-pyramid', 'pile', 'convex-pile', 'pile-10k', 'dominoes'];
const allResults = machines.flatMap((m) => m.bench.results);
/** Machines with load times from before 2026-12-07, measured under the tsx loader (no `loader` field). */
const tsxLoadMachines = machines.filter((m) => m.bench.results.some((r) => r.loader !== 'node'));

/** A sentence that marks load times measured under tsx, or nothing. */
function tsxLoadNote(): string {
  if (tsxLoadMachines.length === 0) return '';
  const where = multi ? ` on machine${tsxLoadMachines.length > 1 ? 's' : ''} ${list(tsxLoadMachines.map((m) => m.key))}` : '';
  return ` Some load times${where} are too high: they were measured under the tsx loader, which rewrote each engine's JavaScript as it loaded. Jolt was slowed most, because its file is 3 MB and the threaded build loads it again in each of its 16 worker threads. Running the benchmark again on ${tsxLoadMachines.length > 1 ? 'those machines' : 'that machine'} fixes this.`;
}
const fixtures = [...new Set(allResults.map((r) => r.fixture))].sort((a, b) => FIXTURE_ORDER.indexOf(a) - FIXTURE_ORDER.indexOf(b));
const engines = [...new Set(allResults.map((r) => r.engine))].sort();
/** Any result, also one that stopped as too slow (it has a load time but no step times). */
const anyResult = (fx: string, e: string, m: Machine = primary): BenchResult | undefined =>
  m.bench.results.find((r) => r.fixture === fx && r.engine === e);
/** A finished result, with step times. */
const result = (fx: string, e: string, m: Machine = primary): BenchResult | undefined => {
  const r = anyResult(fx, e, m);
  return r && !r.tooSlow && r.runs.length > 0 ? r : undefined;
};
/** Why machine `m` has no result for a pair whose process failed, such as running out of memory. */
const failure = (fx: string, e: string, m: Machine = primary): RunFailure | undefined =>
  m.bench.failures?.find((f) => f.fixture === fx && f.engine === e);
const slowNote = (r: BenchResult): string =>
  r.tooSlow ? `too slow: stopped at step ${r.tooSlow.step} of ${r.steps} after ${r.tooSlow.budgetSeconds} s, ${ms(r.tooSlow.msPerStep)} ms per step` : '';
const caps = (e: string): Capabilities => {
  const r = allResults.find((x) => x.engine === e);
  if (!r) throw new Error(`No bench result for ${e}`);
  return r.capabilities;
};
const version = (e: string): string => allResults.find((x) => x.engine === e)?.engineVersion ?? '';

/** Median over runs of one number per run. */
const med = (r: BenchResult, pick: (run: BenchResult['runs'][number]) => number): number => median(r.runs.map(pick));
const stepStats = (r: BenchResult): { median: number; p95: number; p99: number; max: number } => ({
  median: med(r, (x) => x.step.median),
  p95: med(r, (x) => x.step.p95),
  p99: med(r, (x) => x.step.p99),
  max: med(r, (x) => x.step.max),
});

const FRAME = 1000 / 60;
const biggest = fixtures.reduce((a, b) => ((result(b, engines[0]!)?.bodies ?? 0) > (result(a, engines[0]!)?.bodies ?? 0) ? b : a));
const runs = bench.results[0]?.runs.length ?? 0;
const warmup = bench.results[0]?.warmup ?? 0;

// ---------------------------------------------------------------------------------------------
// Static facts per engine family, for the feature table.

interface Family {
  readonly name: string;
  readonly language: string;
  readonly license: string;
  readonly source: string;
  readonly friction: string;
  readonly solver: string;
}
const FAMILIES: Record<string, Family> = {
  ammo: { name: 'Ammo (Bullet 2)', language: 'C++', license: 'zlib', source: 'open', friction: 'multiply only', solver: 'iterations' },
  box3d: { name: 'Box3D', language: 'C', license: 'MIT', source: 'open', friction: 'fixed (geometric mean)', solver: 'substeps' },
  cannon: { name: 'cannon-es', language: 'JavaScript', license: 'MIT', source: 'open', friction: 'settable per material pair', solver: 'iterations' },
  crashcat: { name: 'crashcat', language: 'TypeScript', license: 'MIT', source: 'open', friction: 'settable', solver: 'velocity steps' },
  havok: { name: 'Havok', language: 'C++', license: 'MIT (binary only)', source: 'closed', friction: 'settable', solver: 'none exposed' },
  jolt: { name: 'Jolt', language: 'C++', license: 'MIT', source: 'open', friction: 'fixed (geometric mean)', solver: 'velocity steps' },
  physx: { name: 'PhysX', language: 'C++', license: 'BSD-3-Clause', source: 'open', friction: 'settable', solver: 'iterations' },
  rapier: { name: 'Rapier', language: 'Rust', license: 'Apache-2.0', source: 'open', friction: 'settable', solver: 'iterations' },
};
const family = (e: string): Family => FAMILIES[e.split('/')[0] ?? ''] ?? { name: e, language: '?', license: '?', source: '?', friction: '?', solver: '?' };

const BUILD_NOTES: Record<string, string> = {
  'ammo/wasm': 'Default build',
  'box3d/wasm': 'Single-threaded build (box3d.js)',
  'box3d/wasm-mt': 'Multithreaded build (WASM threads)',
  'cannon/js': 'Plain JavaScript, no WebAssembly',
  'crashcat/js': 'Plain TypeScript modelled on Jolt, no WebAssembly',
  'havok/wasm': 'The build Babylon.js ships',
  'jolt/wasm': 'Single-threaded build',
  'jolt/wasm-mt': 'Multithreaded build (WASM threads)',
  'physx/pgs': 'PGS solver (older, simpler)',
  'physx/tgs': 'TGS solver (newer, steadier stacks)',
  'physx/tgs-det': 'TGS with the "enhanced determinism" flag',
  'rapier/compat': 'Default build',
  'rapier/deterministic': 'Promises the same result on every machine',
  'rapier/simd': "Uses the CPU's vector instructions (SIMD)",
};

const SCENES: Record<string, { what: string; stresses: string }> = {
  pyramid: { what: 'A pyramid of boxes stands still. At step 360 a heavy ball is added and hits it.', stresses: 'Stable stacks, fast objects, a body added during the run' },
  'inverted-pyramid': { what: 'The same pyramid upside down. It falls over.', stresses: 'Many contacts changing at once' },
  pile: { what: 'Boxes, balls, capsules, cylinders and rock shapes drop into a walled pit.', stresses: 'Many bodies, every shape type' },
  'convex-pile': { what: 'The same pit, filled with rock shapes only (convex hulls of 24 to 40 corners).', stresses: 'Convex against convex contacts, the costliest common pair' },
  'pile-10k': { what: 'The mixed pile with 10,000 bodies in a bigger pit. 300 steps, as the bodies settle as fast.', stresses: 'Scaling: broad phase, memory and threads' },
  dominoes: { what: 'A line of dominoes. The first one starts leaning.', stresses: 'A long chain of contacts in order' },
};

/** One colour per engine build, light and dark. Families share a hue range. Red is kept for "slower than a frame". */
const COLORS: Record<string, [string, string]> = {
  'ammo/wasm': ['#c77700', '#f0a83a'],
  'box3d/wasm': ['#8c564b', '#d39a8a'],
  'box3d/wasm-mt': ['#b0795f', '#efc3b0'],
  'cannon/js': ['#8a7a00', '#d8c440'],
  'crashcat/js': ['#4d5d6c', '#a3b6c9'],
  'havok/wasm': ['#c2187f', '#ff7fc8'],
  'jolt/wasm': ['#7a3fc7', '#b88cff'],
  'jolt/wasm-mt': ['#a77bd9', '#dcc4ff'],
  'physx/pgs': ['#1f8a4c', '#4cc483'],
  'physx/tgs': ['#6f9e1f', '#a6d96a'],
  'physx/tgs-det': ['#0f7f86', '#4fc9cf'],
  'rapier/compat': ['#2f6fdb', '#6f9dff'],
  'rapier/deterministic': ['#1d3f8f', '#a9bfff'],
  'rapier/simd': ['#0a95b8', '#5fd0ee'],
};
const FALLBACK = [['#555555', '#bbbbbb']] as const;
const color = (e: string, i: number): [string, string] => COLORS[e] ?? [...(FALLBACK[i % FALLBACK.length] ?? ['#555', '#bbb'])];
const ec = (e: string): string => `ec${engines.indexOf(e) + 1}`;

// ---------------------------------------------------------------------------------------------
// Helpers

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const code = (s: string): string => `<code>${esc(s)}</code>`;
const fixed = (v: number, d = 2): string => v.toFixed(d);
const ms = (v: number): string => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
const dot = (kind: 'on' | 'off' | 'bad' | 'part', title?: string): string =>
  `<span class="dot ${kind}"${title ? ` title="${esc(title)}"` : ''}></span>`;
const yesNo = (v: boolean): string => dot(v ? 'on' : 'off');
const list = (items: readonly string[]): string =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
const engineTag = (e: string): string => `<code class="eng ${ec(e)}">${esc(e)}</code>`;
const niceMax = (v: number): number => {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v) ?? 10 * p);
};

// ---------------------------------------------------------------------------------------------
// Computed findings

const big = engines
  .map((e) => ({ e, s: result(biggest, e) }))
  .filter((x): x is { e: string; s: BenchResult } => !!x.s)
  .map(({ e, s }) => ({ e, m: stepStats(s).median }))
  .sort((a, b) => a.m - b.m);
const fastestBig = big[0]!;
const slowestBig = big[big.length - 1]!;
const bigBodies = result(biggest, engines[0]!)?.bodies ?? 0;
/** Single-threaded and multithreaded builds of one engine. */
const THREADED: readonly (readonly [string, string])[] = [
  ['box3d/wasm', 'box3d/wasm-mt'],
  ['jolt/wasm', 'jolt/wasm-mt'],
];

const detRows = det.rows;
const comparison = (e: string, fx: string, name: string): Comparison | undefined =>
  detRows.find((r) => r.engine === e && r.fixture === fx)?.comparisons.find((c) => c.name === name);
const detEngines = [...new Set(detRows.map((r) => r.engine))].sort();
/** Engines that matched on every scene this check compared (a scene can be skipped, for example as too slow). */
const allMatch = (name: string): string[] =>
  detEngines.filter((e) => {
    const cs = fixtures.map((fx) => comparison(e, fx, name)).filter((c) => c && c.status !== 'skipped');
    return cs.length > 0 && cs.every((c) => c!.status === 'match');
  });
const repeatable = detEngines.filter((e) => allMatch('same-process').includes(e) && allMatch('fresh-process').includes(e));
const orderDiverged = detEngines.filter((e) => fixtures.some((fx) => comparison(e, fx, 'insertion-order')?.status === 'diverged'));
const orderMatched = detEngines.flatMap((e) => fixtures.filter((fx) => comparison(e, fx, 'insertion-order')?.status === 'match').map((fx) => [e, fx] as const));

/** Engines whose golden traces are identical on every fixture they share. */
function twins(): string[][] {
  const root = path.join(REPO_ROOT, 'results', 'golden');
  if (!fs.existsSync(root)) return [];
  const traces = new Map<string, Map<string, string>>();
  for (const dir of fs.readdirSync(root)) {
    const e = engines.find((x) => x.replace('/', '-') === dir);
    if (!e) continue;
    const byFixture = new Map<string, string>();
    for (const file of fs.readdirSync(path.join(root, dir))) {
      const g = JSON.parse(fs.readFileSync(path.join(root, dir, file), 'utf8')) as { fixture: string; trace: unknown };
      byFixture.set(g.fixture, JSON.stringify(g.trace));
    }
    traces.set(e, byFixture);
  }
  const pairs: string[][] = [];
  const keys = [...traces.keys()].sort();
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = traces.get(keys[i]!)!;
      const b = traces.get(keys[j]!)!;
      const shared = [...a.keys()].filter((fx) => b.has(fx));
      if (shared.length > 0 && shared.every((fx) => a.get(fx) === b.get(fx))) pairs.push([keys[i]!, keys[j]!]);
    }
  }
  return pairs;
}
const twinPairs = twins();
const goldenHosts = new Set(
  detRows.flatMap((r) => r.comparisons.filter((c) => c.name === 'golden' && c.note?.startsWith('vs ')).map((c) => c.note!.slice(3).split(',')[0]!)),
);
const thisHost = `${det.host.platform}/${det.host.arch}`;
const crossChecked = [...goldenHosts].some((h) => h !== thisHost);

// ---------------------------------------------------------------------------------------------
// Sections

const hostLine = `${esc(bench.host.cpu)} (${bench.host.cores} threads), ${bench.host.platform}/${bench.host.arch}, ${esc(bench.host.runtime)}`;
const benchDate = bench.date.slice(0, 10);

function contextList(): string {
  const items = [
    `This page compares ${new Set(engines.map((e) => e.split('/')[0])).size} physics engines that run in the browser and in Node, as WebAssembly or as plain JavaScript: ${list(
      [...new Set(engines.map((e) => family(e).name))],
    )}. ${engines.length} builds in all.`,
    `Every engine runs the same ${fixtures.length} test scenes through one shared interface, so the numbers measure the engine and not the glue code.`,
    `Speed${multi ? ` on machine ${primary.key}` : ''}: on the biggest scene (${bigBodies} bodies) ${code(fastestBig.e)} is the fastest at ${ms(fastestBig.m)} ms per step, and ${code(slowestBig.e)} the slowest at ${ms(
      slowestBig.m,
    )} ms, ${(slowestBig.m / fastestBig.m).toFixed(1)} times slower.${(() => {
      const missing = engines.filter((e) => !result(biggest, e) && (anyResult(biggest, e)?.tooSlow || failure(biggest, e)));
      return missing.length ? ` ${list(missing.map(code))} could not finish it.` : '';
    })()}`,
  ];
  {
    const fams = FAMILY_KEYS.filter((f) => engines.some((e) => e.startsWith(`${f}/`)));
    const full = fams
      .map((f) => ({ f, n: FEATURE_ROWS.filter((r) => featureCell(r, f)[0] === 'on').length }))
      .sort((x, y) => y.n - x.n || x.f.localeCompare(y.f));
    items.push(
      `Features: the Genesys engine uses ${FEATURE_ROWS.length} physics features today. How many each web build fully offers: ${list(
        full.map(({ f, n }) => `${esc(FAMILIES[f]!.name)} ${n}`),
      )}.`,
    );
  }
  {
    const pairs = THREADED.map(([one, many]) => ({ one: result(biggest, one), many: result(biggest, many), threads: engines.includes(many) ? caps(many).threads : 0 }))
      .filter((p) => p.one && p.many)
      .map((p) => `${family(p.one!.engine).name} with ${p.threads} threads steps it in ${ms(stepStats(p.many!).median)} ms, against ${ms(stepStats(p.one!).median)} ms on one thread`);
    if (pairs.length) items.push(`Threads help on the biggest scene: ${pairs.join('; ')}.`);
  }
  items.push(
    repeatable.length === detEngines.length
      ? 'Repeatability: every engine gives exactly the same result when the same scene is run again, in the same process or in a new one.'
      : `Repeatability: ${repeatable.length} of ${detEngines.length} engines give exactly the same result when a scene is run again. Not ${list(
          detEngines
            .filter((e) => !repeatable.includes(e))
            .map((e) => `${code(e)} on ${list(fixtures.filter((fx) => ['same-process', 'fresh-process'].some((n) => comparison(e, fx, n)?.status === 'diverged')).map(code))}`),
        )}.`,
    orderDiverged.length === detEngines.length
      ? `Every engine gives a different result when the same bodies are added in a different order${
          orderMatched.length ? `, on at least one scene (only ${list(orderMatched.map(([e, fx]) => `${code(e)} on ${fx}`))} kept the same result)` : ''
        }. Every peer of a networked game must add bodies in the same order.`
      : `${orderDiverged.length} of ${detEngines.length} engines give a different result when the same bodies are added in a different order.`,
    multi
      ? crossBullet()
      : crossChecked
        ? `The golden check compared results with another machine (${list([...goldenHosts].map(esc))}).`
        : 'Whether results match across different machines is not known yet: the reference results were recorded on one machine only.',
  );
  if (multi) {
    items.splice(
      3,
      0,
      `Machines: the benchmark ran on ${machines.length} machines, ${list(machines.map((m) => `${m.key} (${esc(m.bench.host.cpu)}, ${m.bench.host.platform})`))}. Each chart shows them side by side.`,
    );
  }
  return `<ul class="context">\n${items.map((i) => `    <li>${i}</li>`).join('\n')}\n  </ul>`;
}

/** One cross-machine cell: machine `m`'s golden check, which compares with the files machine A wrote. */
type Cross = { readonly kind: 'same' | 'differs' | 'varies' | 'none'; readonly title: string };
function cross(m: Machine, e: string, fx: string): Cross {
  const row = m.det.rows.find((r) => r.engine === e && r.fixture === fx);
  if (!row) return { kind: 'none', title: 'not run' };
  const c = (name: string): Comparison | undefined => row.comparisons.find((x) => x.name === name);
  if (c('same-process')?.status === 'diverged' || c('fresh-process')?.status === 'diverged') {
    return { kind: 'varies', title: 'changes between runs on one machine, so it cannot be compared' };
  }
  const g = c('golden');
  if (!g || g.status === 'skipped') return { kind: 'none', title: g?.note ?? 'no golden check' };
  if (g.status === 'match') return { kind: 'same', title: 'bit-identical' };
  const error = g.finalPositionError === undefined ? '' : `, ${g.finalPositionError.toExponential(1)} m apart at the end`;
  return { kind: 'differs', title: `first differs at step ${g.firstDivergentStep ?? '?'}${error}` };
}
const crossSame = (m: Machine): string[] =>
  engines.filter((e) => fixtures.every((fx) => cross(m, e, fx).kind === 'same'));

function crossBullet(): string {
  return others
    .map((m) => {
      const same = crossSame(m);
      const tested = engines.filter((e) => fixtures.some((fx) => cross(m, e, fx).kind !== 'none'));
      const where = (e: string, kind: Cross['kind']): string[] => fixtures.filter((fx) => cross(m, e, fx).kind === kind);
      const exceptions = tested
        .filter((e) => !same.includes(e))
        .map((e) => {
          const differs = where(e, 'differs');
          const varies = where(e, 'varies');
          return `${code(e)} (${[
            differs.length ? `differs on ${list(differs)}` : '',
            varies.length ? `changes between runs on ${list(varies)}` : '',
          ]
            .filter(Boolean)
            .join('; ') || 'not compared on every scene'})`;
        });
      return `Same result on machine ${m.key} as on ${primary.key}: ${
        exceptions.length === 0 ? 'every build, on every scene' : `${same.length} of ${tested.length} builds on every scene. The others: ${list(exceptions)}`
      }.`;
    })
    .join(' ');
}

function machinesTable(): string {
  const rows = machines
    .map(
      (m) =>
        `<tr><td>${m.key}</td><td style="text-align:left">${esc(m.bench.host.cpu)}</td><td class="num">${m.bench.host.cores}</td><td>${esc(
          `${m.bench.host.platform}/${m.bench.host.arch}`,
        )}</td><td>${esc(m.bench.host.runtime)}</td><td>${m.bench.date.slice(0, 10)}</td><td><a href="data/machines/${m.id}/bench.json">bench</a> · <a href="data/machines/${
          m.id
        }/determinism.json">determinism</a></td></tr>`,
    )
    .join('\n        ');
  const mismatched = engines.filter((e) => new Set(machines.flatMap((m) => m.bench.results.filter((r) => r.engine === e).map((r) => r.engineVersion))).size > 1);
  return `<div class="scroll">
    <table class="matrix">
      <thead><tr><th>Key</th><th style="text-align:left">CPU</th><th class="num">Threads</th><th>OS</th><th>Runtime</th><th>Run on</th><th>Data</th></tr></thead>
      <tbody>
        ${rows}
      </tbody>
      <tfoot><tr><td colspan="7">${
        mismatched.length
          ? `<span class="worst">Different engine versions between machines: ${list(mismatched.map(esc))}. Compare those rows with care.</span>`
          : 'Every machine ran the same engine versions.'
      } ${primary.key} recorded the golden files that the other machines compare with.</td></tr></tfoot>
    </table>
  </div>`;
}

function crossTable(m: Machine): string {
  const mark = (x: Cross): string =>
    x.kind === 'same' ? dot('on', x.title) : x.kind === 'differs' ? dot('bad', x.title) : x.kind === 'varies' ? dot('part', x.title) : dot('off', x.title);
  const rows = engines
    .map((e) => `<tr><td>${engineTag(e)}${caps(e).crossPlatformDeterministic ? ' <span class="s">promised</span>' : ''}</td>${fixtures.map((fx) => `<td>${mark(cross(m, e, fx))}</td>`).join('')}</tr>`)
    .join('\n          ');
  return `<figure>
    <div class="scroll">
      <table class="matrix">
        <thead><tr><th>Engine</th>${fixtures.map((fx) => `<th>${fx}</th>`).join('')}</tr></thead>
        <tbody>
          ${rows}
        </tbody>
        <tfoot><tr><td colspan="${fixtures.length + 1}">${dot('on')} bit-identical on both machines · ${dot('bad')} each machine repeats its own result, but they differ (hover for the step) · ${dot(
          'part',
        )} changes between runs on one machine, so no comparison · ${dot('off')} not compared</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Fingerprints from machine ${m.key} (${esc(m.bench.host.cpu)}, ${esc(m.det.host.platform)}) against the golden files from machine ${primary.key}. "promised": the build says it gives the same result on every machine.</figcaption>
  </figure>`;
}

function buildsTable(): string {
  const loadMedian = (e: string): number => median(fixtures.map((fx) => anyResult(fx, e)?.loadMs ?? NaN).filter((v) => !Number.isNaN(v)));
  const rows = engines
    .map((e) => {
      const f = family(e);
      return `<tr><td>${engineTag(e)}</td><td>${esc(f.name)}</td><td>${esc(version(e))}</td><td style="text-align:left">${esc(
        BUILD_NOTES[e] ?? '',
      )}</td><td>${f.language}</td><td>${esc(f.license)}</td><td class="num">${caps(e).threads}</td><td class="num">${ms(loadMedian(e))}</td></tr>`;
    })
    .join('\n        ');
  return `<div class="scroll">
    <table class="matrix">
      <thead><tr><th>Key</th><th>Engine</th><th>Version</th><th style="text-align:left">What is different</th><th>Written in</th><th>License</th><th class="num">Threads</th><th class="num">Load ms</th></tr></thead>
      <tbody>
        ${rows}
      </tbody>
      <tfoot><tr><td colspan="8">"Load ms" is the median time to load and start the engine in a new process.${tsxLoadNote()} Havok is free to use but ships as a binary only.</td></tr></tfoot>
    </table>
  </div>`;
}

// Feature map: the physics features the Genesys engine uses today (packages/engine, Rapier 0.18.2
// SIMD, physics/implementations/RapierPhysics.ts), checked against each engine's JavaScript API
// (its .d.ts files in node_modules). Rows with `fromCaps` are read from this repo's adapters.

type Mark = 'on' | 'part' | 'off';
type FamilyKey = 'ammo' | 'box3d' | 'cannon' | 'crashcat' | 'havok' | 'jolt' | 'physx' | 'rapier';
interface FeatureRow {
  readonly name: string;
  readonly genesys: string;
  readonly cells?: Record<FamilyKey, readonly [Mark, string]>;
  /** Read from the adapters' capabilities: every build of the engine has it, some do, or none. */
  readonly fromCaps?: (c: Capabilities) => boolean;
  /** A note for a family with no build that has it. Marks that family as partly. */
  readonly capsNote?: Partial<Record<FamilyKey, string>>;
}

const FEATURE_MAP: readonly { readonly group: string; readonly rows: readonly FeatureRow[] }[] = [
  {
    group: 'Shapes',
    rows: [
      {
        name: 'Box, sphere, capsule, cylinder, convex hull, triangle mesh',
        genesys: 'Primitives; convex hulls are the default mesh collider; triangle meshes for static meshes',
        cells: {
          ammo: ['on', 'tested here'],
          box3d: ['on', 'tested here'],
          cannon: ['part', 'no capsule: a cylinder and two spheres here; triangle meshes collide with spheres and planes only, so not tested'],
          crashcat: ['on', 'tested here'],
          havok: ['on', 'tested here'],
          jolt: ['on', 'tested here'],
          physx: ['on', 'tested here'],
          rapier: ['on', 'tested here'],
        },
      },
      {
        name: 'Cone',
        genesys: 'Cone primitive and query shape',
        cells: {
          ammo: ['on', 'btConeShape'],
          box3d: ['part', 'b3CreateCone builds a convex hull'],
          cannon: ['part', 'Cylinder with a zero top radius builds a convex hull'],
          crashcat: ['off', 'none: use a convex hull'],
          havok: ['off', 'none: use a convex hull'],
          jolt: ['on', 'TaperedCylinderShape with a zero top radius'],
          physx: ['on', 'PxConvexCoreCone'],
          rapier: ['on', 'ColliderDesc.cone'],
        },
      },
      {
        name: 'Heightfield',
        genesys: 'Terrain',
        cells: {
          ammo: ['on', 'btHeightfieldTerrainShape'],
          box3d: ['on', 'b3CreateHeightFieldShape'],
          cannon: ['on', 'Heightfield'],
          crashcat: ['off', 'none: use a triangle mesh'],
          havok: ['on', 'HP_Shape_CreateHeightField'],
          jolt: ['on', 'HeightFieldShapeSettings'],
          physx: ['on', 'PxHeightField'],
          rapier: ['on', 'ColliderDesc.heightfield'],
        },
      },
      {
        name: 'Voxels',
        genesys: 'Voxel worlds',
        cells: {
          ammo: ['off', 'none'],
          box3d: ['off', 'none'],
          cannon: ['off', 'none'],
          crashcat: ['off', 'none'],
          havok: ['off', 'none'],
          jolt: ['off', 'none: a compound of boxes is the nearest'],
          physx: ['off', 'none'],
          rapier: ['on', 'ColliderDesc.voxels'],
        },
      },
      {
        name: 'Several colliders on one body',
        genesys: 'Meshes with several parts, each with its own pose',
        cells: {
          ammo: ['on', 'btCompoundShape'],
          box3d: ['on', 'several shapes per body'],
          cannon: ['on', 'addShape with an offset'],
          crashcat: ['on', 'compound and static compound shapes'],
          havok: ['on', 'HP_Shape_CreateContainer'],
          jolt: ['on', 'StaticCompoundShapeSettings'],
          physx: ['on', 'attachShape'],
          rapier: ['on', 'several colliders per body'],
        },
      },
    ],
  },
  {
    group: 'Bodies',
    rows: [
      { name: 'Kinematic bodies', genesys: 'Moving platforms; shared props in multiplayer', fromCaps: (c) => c.kinematic },
      { name: 'CCD switch per body', genesys: 'Fast bodies', fromCaps: (c) => c.ccd },
      {
        name: 'Gravity scale per body',
        genesys: 'Per-body gravity',
        cells: {
          ammo: ['on', 'setGravity on each body'],
          box3d: ['on', 'gravityScale'],
          cannon: ['off', 'none: apply a force each step'],
          crashcat: ['on', 'gravityFactor'],
          havok: ['on', 'HP_Body_SetGravityFactor'],
          jolt: ['on', 'mGravityFactor'],
          physx: ['part', 'eDISABLE_GRAVITY: on or off only'],
          rapier: ['on', 'setGravityScale'],
        },
      },
      {
        name: 'Friction rules: average, min, multiply, max',
        genesys: 'Each physics material picks a rule',
        cells: {
          ammo: ['part', 'multiply only'],
          box3d: ['off', 'fixed geometric mean'],
          cannon: ['part', 'a ContactMaterial for every pair of materials; multiply by default'],
          crashcat: ['on', 'MaterialCombineMode'],
          havok: ['on', 'MaterialCombine'],
          jolt: ['off', 'fixed geometric mean; changing it needs C++'],
          physx: ['on', 'PxCombineMode'],
          rapier: ['on', 'CoefficientCombineRule'],
        },
      },
    ],
  },
  {
    group: 'Contacts and triggers',
    rows: [
      {
        name: 'Sensors (triggers)',
        genesys: 'Query-only collision profiles',
        cells: {
          ammo: ['part', 'btGhostObject; overlaps are polled'],
          box3d: ['on', 'isSensor, sensor events'],
          cannon: ['on', 'isTrigger'],
          crashcat: ['on', 'sensor'],
          havok: ['on', 'trigger shapes, HP_World_GetTriggerEvents'],
          jolt: ['on', 'mIsSensor'],
          physx: ['on', 'eTRIGGER_SHAPE'],
          rapier: ['on', 'setSensor'],
        },
      },
      {
        name: 'Contact begin and end events',
        genesys: 'Collision events with contact point and normal',
        cells: {
          ammo: ['part', 'no events: scan the contact manifolds each step'],
          box3d: ['on', 'getEvents: contact begin and end'],
          cannon: ['on', 'beginContact, endContact events'],
          crashcat: ['on', 'onContactAdded, onContactRemoved'],
          havok: ['on', 'HP_World_GetCollisionEvents'],
          jolt: ['on', 'ContactListenerJS'],
          physx: ['on', 'PxSimulationEventCallbackImpl'],
          rapier: ['on', 'EventQueue'],
        },
      },
      {
        name: 'Collision groups (bit masks)',
        genesys: '16 collision channels',
        cells: {
          ammo: ['on', 'addRigidBody(body, group, mask)'],
          box3d: ['on', 'categoryBits, maskBits'],
          cannon: ['on', 'collisionFilterGroup, collisionFilterMask'],
          crashcat: ['on', 'collisionGroups, collisionMask'],
          havok: ['on', 'HP_Shape_SetFilterInfo'],
          jolt: ['on', 'object layers, GroupFilterTable'],
          physx: ['on', 'PxFilterData'],
          rapier: ['on', 'collisionGroups'],
        },
      },
      {
        name: 'Ignore a pair in a callback',
        genesys: 'Per-pair ignore lists',
        cells: {
          ammo: ['off', 'none in the JavaScript API'],
          box3d: ['on', 'b3World_SetCustomFilterCallback'],
          cannon: ['off', 'none'],
          crashcat: ['on', 'onBodyPairValidate, onContactValidate'],
          havok: ['off', 'none'],
          jolt: ['on', 'ObjectLayerPairFilterJS, OnContactValidate'],
          physx: ['on', 'PassThroughFilterShaderImpl'],
          rapier: ['on', 'PhysicsHooks.filterContactPair'],
        },
      },
    ],
  },
  {
    group: 'Queries',
    rows: [
      {
        name: 'Raycast: closest and all hits',
        genesys: 'Hit tests and line traces',
        cells: {
          ammo: ['on', 'ClosestRayResultCallback, AllHitsRayResultCallback'],
          box3d: ['on', 'b3World_CastRayClosest, b3World_CastRay'],
          cannon: ['on', 'raycastClosest, raycastAll'],
          crashcat: ['on', 'castRay with a collector'],
          havok: ['on', 'HP_World_CastRayWithCollector'],
          jolt: ['on', 'CastRay with a collector'],
          physx: ['on', 'raycast, PxRaycastBuffer'],
          rapier: ['on', 'castRay, intersectionsWithRay'],
        },
      },
      {
        name: 'Shape cast (sweep)',
        genesys: 'Sweeps and character movement',
        cells: {
          ammo: ['on', 'convexSweepTest'],
          box3d: ['on', 'b3World_CastShape'],
          cannon: ['off', 'none'],
          crashcat: ['on', 'castShape'],
          havok: ['on', 'HP_World_ShapeCastWithCollector'],
          jolt: ['on', 'CastShape'],
          physx: ['on', 'sweep'],
          rapier: ['on', 'castShape'],
        },
      },
      {
        name: 'Shape overlap',
        genesys: 'Overlap tests',
        cells: {
          ammo: ['on', 'contactTest'],
          box3d: ['on', 'b3World_OverlapShape'],
          cannon: ['part', 'aabbQuery: bounding boxes only'],
          crashcat: ['on', 'collideShape'],
          havok: ['on', 'HP_World_ShapeProximityWithCollector'],
          jolt: ['on', 'CollideShape'],
          physx: ['on', 'overlap'],
          rapier: ['on', 'intersectionsWithShape'],
        },
      },
      {
        name: 'Closest point in the world',
        genesys: 'Point projection and point overlap',
        cells: {
          ammo: ['off', 'none'],
          box3d: ['part', 'b3Shape_GetClosestPoint, one shape at a time'],
          cannon: ['off', 'none'],
          crashcat: ['part', 'collidePoint: overlap only'],
          havok: ['on', 'HP_World_PointProximityWithCollector'],
          jolt: ['part', 'CollidePoint: overlap only'],
          physx: ['part', 'PxGeometryQuery.pointDistance, one shape at a time'],
          rapier: ['on', 'projectPoint, intersectionsWithPoint'],
        },
      },
    ],
  },
  {
    group: 'Gameplay',
    rows: [
      {
        name: 'Character controller',
        genesys: 'Walking: slopes, steps, ground snap, pushing bodies; replayed for multiplayer prediction',
        cells: {
          ammo: ['part', 'btKinematicCharacterController, basic'],
          box3d: ['part', 'parts only: b3World_CastMover, b3SolvePlanes'],
          cannon: ['off', 'none'],
          crashcat: ['on', 'kcc: slopes, steps, pushing bodies'],
          havok: ['off', 'none: Babylon.js builds one in JavaScript on shape casts'],
          jolt: ['on', 'CharacterVirtual'],
          physx: ['on', 'PxCapsuleController'],
          rapier: ['on', 'KinematicCharacterController'],
        },
      },
      {
        name: 'Joints: ball, fixed, hinge, slider',
        genesys: 'In the API; no engine code uses them yet',
        cells: {
          ammo: ['on', 'btPoint2Point, btFixed, btHinge, btSliderConstraint'],
          box3d: ['on', 'spherical, weld, revolute, prismatic joints'],
          cannon: ['part', 'PointToPoint, Lock, Hinge; no slider'],
          crashcat: ['on', 'point, fixed, hinge, slider constraints'],
          havok: ['on', 'one 6-axis HP_Constraint, set up for each kind'],
          jolt: ['on', 'Point, Fixed, Hinge, SliderConstraint'],
          physx: ['on', 'PxSpherical, Fixed, Revolute, PrismaticJoint'],
          rapier: ['on', 'impulse joints'],
        },
      },
      {
        name: 'Vehicle',
        genesys: 'Raycast vehicle: suspension, engine force, brakes, steering',
        cells: {
          ammo: ['on', 'btRaycastVehicle'],
          box3d: ['off', 'none'],
          cannon: ['on', 'RaycastVehicle'],
          crashcat: ['off', 'none'],
          havok: ['off', 'none'],
          jolt: ['on', 'VehicleConstraint: wheeled, tracked, motorcycle'],
          physx: ['on', 'Vehicle2: EngineDriveVehicle'],
          rapier: ['on', 'DynamicRayCastVehicleController'],
        },
      },
      {
        name: 'Debug drawing',
        genesys: 'Collider wireframes in the editor',
        cells: {
          ammo: ['on', 'btIDebugDraw'],
          box3d: ['on', 'b3World_Draw'],
          cannon: ['part', 'separate cannon-es-debugger package'],
          crashcat: ['on', 'debug: line segments for every body'],
          havok: ['part', 'shape meshes only: HP_Shape_CreateDebugDisplayGeometry'],
          jolt: ['off', 'not in this build'],
          physx: ['on', 'getRenderBuffer'],
          rapier: ['on', 'debugRender'],
        },
      },
    ],
  },
  {
    group: 'Networking and scale',
    rows: [
      {
        name: 'Save and restore the world',
        genesys: 'Not used today: dynamic bodies are never replayed, so shared props must be kinematic',
        fromCaps: (c) => c.snapshot,
      },
      {
        name: 'Same result on every machine promised',
        genesys: 'Prediction replays character sweeps on client and server; netlab saw 2 of 2,445 differ',
        fromCaps: (c) => c.crossPlatformDeterministic,
      },
      {
        name: 'Several threads',
        genesys: 'Not used: one thread',
        fromCaps: (c) => c.threads > 1,
      },
    ],
  },
];

const FAMILY_KEYS: readonly FamilyKey[] = ['ammo', 'box3d', 'cannon', 'crashcat', 'havok', 'jolt', 'physx', 'rapier'];
const FEATURE_ROWS = FEATURE_MAP.flatMap((g) => g.rows);

function featureCell(row: FeatureRow, f: FamilyKey): readonly [Mark, string] {
  if (row.cells) return row.cells[f];
  const builds = engines.filter((e) => e.startsWith(`${f}/`));
  const have = builds.filter((e) => row.fromCaps!(caps(e)));
  if (builds.length > 0 && have.length === builds.length) return ['on', 'every build tested here'];
  if (have.length > 0) return ['part', `only ${have.join(', ')}`];
  const note = row.capsNote?.[f];
  return note ? ['part', note] : ['off', 'no build tested here'];
}

function featureMap(): string {
  const fams = FAMILY_KEYS.filter((f) => engines.some((e) => e.startsWith(`${f}/`)));
  const span = fams.length + 2;
  const word = { on: 'yes', part: 'partly', off: 'no' } as const;
  const body = FEATURE_MAP.map(({ group, rows }) => {
    const lines = rows.map((row) => {
      const cells = fams
        .map((f) => {
          const [mark, api] = featureCell(row, f);
          return `<td>${dot(mark, `${word[mark]}: ${api}`)}</td>`;
        })
        .join('');
      return `<tr><td>${esc(row.name)}</td><td class="use">${esc(row.genesys)}</td>${cells}</tr>`;
    });
    return [`<tr class="grp"><td colspan="${span}">${esc(group)}</td></tr>`, ...lines].join('\n        ');
  }).join('\n        ');
  const totals = fams.map((f) => `<td class="num">${FEATURE_ROWS.filter((r) => featureCell(r, f)[0] === 'on').length}</td>`).join('');
  return `<div class="scroll">
    <table class="matrix fmap">
      <thead><tr><th>Feature</th><th class="use">Genesys uses it for</th>${fams.map((f) => `<th>${esc(FAMILIES[f]!.name)}</th>`).join('')}</tr></thead>
      <tbody>
        ${body}
        <tr class="total"><td>Full support</td><td class="use">out of ${FEATURE_ROWS.length} features</td>${totals}</tr>
      </tbody>
      <tfoot><tr><td colspan="${span}">${dot('on')} yes · ${dot('part')} partly, or only with a workaround · ${dot('off')} no, or not in the JavaScript API. Hover a mark for the API behind it.</td></tr></tfoot>
    </table>
  </div>`;
}

function scenesTable(): string {
  const rows = fixtures
    .map((fx) => {
      const r = result(fx, engines[0]!)!;
      const s = SCENES[fx] ?? { what: '', stresses: '' };
      return `<tr><td>${code(fx)}</td><td class="num">${r.bodies}</td><td class="num">${r.steps}</td><td style="text-align:left">${esc(s.what)}</td><td style="text-align:left">${esc(s.stresses)}</td></tr>`;
    })
    .join('\n        ');
  return `<div class="scroll">
    <table class="matrix">
      <thead><tr><th>Scene</th><th class="num">Bodies</th><th class="num">Steps</th><th style="text-align:left">What happens</th><th style="text-align:left">What it stresses</th></tr></thead>
      <tbody>
        ${rows}
      </tbody>
      <tfoot><tr><td colspan="5">Body counts include the ground (and the pit walls for the piles). Default sizes, seed 1.</td></tr></tfoot>
    </table>
  </div>`;
}

/** Machine letter shown next to a paired row, or nothing when there is one machine. */
const mtag = (m: Machine): string => (multi ? m.key : '');
/** Paired rows: machine A is drawn solid, every other machine dashed (`alt`). */
const altClass = (m: Machine): string => (m === primary ? '' : ' alt');

function stepChart(): string {
  const X0 = multi ? 200 : 185;
  // The axis runs from 0.1 ms to the power of ten above the slowest step, at least 100 ms.
  const slowest = Math.max(...allResults.filter((r) => !r.tooSlow && r.runs.length > 0).map((r) => stepStats(r).max));
  const top = 10 ** Math.max(2, Math.ceil(Math.log10(slowest)));
  const DEC = (815 - X0) / (Math.log10(top) + 1);
  const x = (v: number): number => X0 + DEC * (Math.log10(Math.min(Math.max(v, 0.1), top)) + 1);
  const ticks = [0.1];
  for (let d = 0.1; d < top; d *= 10) ticks.push(2 * d, 5 * d, 10 * d);
  // One sub-row per machine inside each engine's row.
  const SUB = multi ? 16 : 22;
  const ROW = multi ? SUB * machines.length + 8 : 22;
  const HEAD = 30;
  const GAP = 18;
  const TOP = 14;
  const panelH = HEAD + ROW * engines.length;
  const bottom = TOP + fixtures.length * (panelH + GAP) - GAP;
  const H = bottom + 34;
  const g: string[] = [];
  for (const raw of ticks) {
    const t = Number(raw.toPrecision(1));
    const major = Math.abs(Math.log10(t) - Math.round(Math.log10(t))) < 1e-9;
    g.push(`<line class="${major ? 'grid' : 'grid-minor'}" x1="${x(t).toFixed(1)}" y1="${TOP}" x2="${x(t).toFixed(1)}" y2="${bottom}"/>`);
    g.push(`<text class="s" x="${x(t).toFixed(1)}" y="${bottom + 18}" text-anchor="middle">${t}${t === top ? ' ms' : ''}</text>`);
  }
  g.push(`<line class="budget" x1="${x(FRAME).toFixed(1)}" y1="${TOP}" x2="${x(FRAME).toFixed(1)}" y2="${bottom}"/>`);
  g.push(`<text class="al al-bad" x="${x(FRAME).toFixed(1)}" y="${bottom + 30}" text-anchor="middle">16.7 ms = one frame at 60 fps</text>`);
  let y = TOP;
  for (const fx of fixtures) {
    const fastest = new Map(
      machines.map((m) => {
        const present = engines.filter((e) => result(fx, e, m));
        return [m, present.length ? present.reduce((a, b) => (stepStats(result(fx, b, m)!).median < stepStats(result(fx, a, m)!).median ? b : a)) : ''];
      }),
    );
    const bodies = machines.map((m) => engines.map((e) => result(fx, e, m)?.bodies).find((v) => v !== undefined)).find((v) => v !== undefined);
    g.push(`<text class="t" x="10" y="${y + 18}">${fx}</text>`);
    g.push(`<text class="s" x="${(10 + 9.4 * fx.length + 12).toFixed(0)}" y="${y + 18}">${bodies ?? ''} bodies</text>`);
    g.push(`<text class="s" x="950" y="${y + 18}" text-anchor="end">median · slowest</text>`);
    engines.forEach((e, i) => {
      const c = ec(e);
      const rowTop = y + HEAD + ROW * i;
      const first = rowTop + SUB / 2 - 4;
      g.push(`<text class="s m lbl ${c}" x="${X0 - (multi ? 26 : 12)}" y="${(first + 4).toFixed(0)}" text-anchor="end">${e}</text>`);
      machines.forEach((m, k) => {
        const cy = first + SUB * k;
        if (multi) g.push(`<text class="s" x="${X0 - 10}" y="${(cy + 4).toFixed(0)}" text-anchor="end">${mtag(m)}</text>`);
        const r = result(fx, e, m);
        if (!r) {
          const slow = anyResult(fx, e, m)?.tooSlow;
          const fail = failure(fx, e, m);
          if (slow) {
            g.push(`<text class="s num-bad" x="${X0 + 6}" y="${(cy + 4).toFixed(0)}">too slow: stopped after ${slow.budgetSeconds} s, about ${ms(slow.msPerStep)} ms per step</text>`);
          } else if (fail) {
            g.push(`<text class="s num-bad" x="${X0 + 6}" y="${(cy + 4).toFixed(0)}">failed: ${esc(fail.reason)}</text>`);
          } else if (multi) g.push(`<text class="s" x="${X0 + 6}" y="${(cy + 4).toFixed(0)}">not run</text>`);
          return;
        }
        const s = stepStats(r);
        const bad = s.max > FRAME;
        const h = multi ? 8 : 10;
        g.push(`<g class="mrow${altClass(m)}">`);
        g.push(`<line class="whisk ${c}" x1="${x(s.p95).toFixed(1)}" y1="${cy}" x2="${x(s.max).toFixed(1)}" y2="${cy}"/>`);
        g.push(`<rect class="iqr ${c}" x="${x(s.median).toFixed(1)}" y="${cy - h / 2}" width="${Math.max(x(s.p95) - x(s.median), 1).toFixed(1)}" height="${h}" rx="2"/>`);
        g.push(`<line class="p99 ${c}" x1="${x(s.p99).toFixed(1)}" y1="${cy - h / 2 - 2}" x2="${x(s.p99).toFixed(1)}" y2="${cy + h / 2 + 2}"/>`);
        g.push(`<circle class="${bad ? 'mx-bad' : `mx ${c}`}" cx="${x(s.max).toFixed(1)}" cy="${cy}" r="3.5"/>`);
        g.push(`<circle class="med ${c}" cx="${x(s.median).toFixed(1)}" cy="${cy}" r="${multi ? 4 : 4.5}"/>`);
        g.push('</g>');
        g.push(`<text class="s${e === fastest.get(m) ? ' num-best' : ''}" x="890" y="${(cy + 4).toFixed(0)}" text-anchor="end">${fixed(s.median)}</text>`);
        g.push(`<text class="s" x="898" y="${(cy + 4).toFixed(0)}" text-anchor="middle">·</text>`);
        g.push(`<text class="s${bad ? ' num-bad' : ''}" x="950" y="${(cy + 4).toFixed(0)}" text-anchor="end">${fixed(s.max, 1)}</text>`);
      });
    });
    y += panelH + GAP;
  }
  const over = machines.flatMap((m) =>
    fixtures
      .map((fx) => ({ fx, es: engines.filter((e) => result(fx, e, m) && stepStats(result(fx, e, m)!).max > FRAME) }))
      .filter((o) => o.es.length > 0)
      .map((o) => `${list(o.es)} on ${o.fx}${multi ? ` (machine ${m.key})` : ''}`),
  );
  const aria = `Step time of ${engines.length} engine builds on ${fixtures.length} scenes${
    multi ? `, one row per machine (${machines.map((m) => m.key).join(', ')})` : ''
  }, log scale from 0.1 to ${top} ms: median, 95th and 99th percentile, and slowest step.${over.length ? ` Slowest step over one frame: ${over.join('; ')}.` : ''}${
    tooSlowRuns().length ? ` Too slow to finish: ${tooSlowRuns().join('; ')}.` : ''
  }${failedRuns().length ? ` Could not run: ${failedRuns().join('; ')}.` : ''}`;
  const icon = (w: number, body: string): string => `<svg width="${w}" height="14" style="display:inline;margin-right:5px;vertical-align:-2px;width:${w}px">${body}</svg>`;
  const machineKeys = multi
    ? `
      ${machines
        .map(
          (m) =>
            `<span>${icon(24, `<g class="${altClass(m).trim()}"><rect class="iqr key" x="1" y="3" width="22" height="8" rx="2"/></g>`)}${m.key}: ${esc(m.bench.host.cpu)}, ${esc(
              m.bench.host.platform,
            )}</span>`,
        )
        .join('\n      ')}`
    : '';
  return `<figure>
    <div class="wide"><svg viewBox="0 0 960 ${H}" role="img" aria-label="${esc(aria)}">
      ${g.join('\n      ')}
    </svg></div>
    <div class="legend">${machineKeys}
      <span>${icon(14, '<circle class="med key" cx="7" cy="7" r="4.5"/>')}median step</span>
      <span>${icon(24, '<rect class="iqr key" x="1" y="2" width="22" height="10" rx="2"/>')}median to p95 (95% of steps are faster than its right end)</span>
      <span>${icon(10, '<line class="p99 key" x1="5" y1="0" x2="5" y2="14"/>')}p99</span>
      <span>${icon(24, '<line class="whisk key" x1="0" y1="7" x2="18" y2="7"/><circle class="mx key" cx="18" cy="7" r="3.5"/>')}slowest step</span>
      <span>${icon(12, '<circle class="mx-bad" cx="6" cy="7" r="3.5"/>')}slowest step longer than one frame</span>
      <span><b>bold</b> median: fastest on the scene${multi ? ' on that machine' : ''}</span>
    </div>
    <figcaption>Step time of every engine on every scene, one colour per engine, rows sorted by name${
      multi ? `, one line per machine: ${machines[0]!.key} solid, ${others.map((m) => m.key).join(', ')} dashed` : ''
    }. Medians over ${runs} runs, after ${warmup} warm-up steps; the full numbers are at the end of the page.</figcaption>
  </figure>`;
}

/** Runs that stopped at the time budget, as "engine on scene" phrases grouped by engine. */
function tooSlowRuns(): string[] {
  return machines.flatMap((m) =>
    engines
      .map((e) => ({ e, fxs: fixtures.filter((fx) => anyResult(fx, e, m)?.tooSlow) }))
      .filter((x) => x.fxs.length > 0)
      .map((x) => `${code(x.e)} on ${list(x.fxs.map(code))}${multi ? ` (machine ${m.key})` : ''}`),
  );
}
/** Pairs whose process failed, as "engine on scene: reason" phrases. */
function failedRuns(): string[] {
  return machines.flatMap((m) =>
    (m.bench.failures ?? []).map((f) => `${code(f.engine)} on ${code(f.fixture)} ${esc(f.reason)}${multi ? ` (machine ${m.key})` : ''}`),
  );
}
const budgetSeconds = (): number => allResults.find((r) => r.tooSlow)?.tooSlow?.budgetSeconds ?? 0;

function stepText(): string {
  const perScene = fixtures.map((fx) => {
    const present = engines.filter((e) => result(fx, e));
    const best = present.reduce((a, b) => (stepStats(result(fx, b)!).median < stepStats(result(fx, a)!).median ? b : a));
    return { fx, best };
  });
  const winners = new Map<string, string[]>();
  for (const { fx, best } of perScene) winners.set(best, [...(winners.get(best) ?? []), fx]);
  const wins = [...winners.entries()].map(([e, fxs]) => `${code(e)} on ${list(fxs.map(code))}`);
  // Grouped by scene, so a scene where every build goes over one frame reads as one phrase.
  const spikes = fixtures
    .map((fx) => {
      const present = engines.filter((e) => result(fx, e));
      const over = present.filter((e) => stepStats(result(fx, e)!).max > FRAME);
      return { fx, over, all: over.length === present.length };
    })
    .filter((s) => s.over.length > 0);
  const slow = tooSlowRuns();
  const p = [
    `<p>Fastest median: ${list(wins)}. On ${code(biggest)}, the biggest scene, the spread is ${(slowestBig.m / fastestBig.m).toFixed(1)} times, from ${ms(fastestBig.m)} ms to ${ms(slowestBig.m)} ms.</p>`,
  ];
  if (multi) p[0] = p[0]!.replace('<p>Fastest median', `<p>On machine ${primary.key}, fastest median`);
  for (const m of others) p.push(machineCompare(m));
  p.push(
    spikes.length
      ? `<p>Single slow steps show as a stutter in a game. Steps longer than one frame${multi ? ` on machine ${primary.key}` : ''}: ${list(
          spikes.map((s) => (s.all ? `every build on ${code(s.fx)}` : `${list(s.over.map(code))} on ${code(s.fx)}`)),
        )}. A lone slow step can also be a pause of Node's garbage collector, so a high p99 matters more than one slowest step.</p>`
      : '<p>No engine had a step longer than one frame on any scene.</p>',
  );
  if (failedRuns().length) p.push(`<p>Could not run: ${list(failedRuns())}.</p>`);
  if (slow.length) {
    p.push(
      `<p>A run stops when it takes longer than ${budgetSeconds()} s. Too slow to finish, so not timed: ${list(slow)}.</p>`,
    );
  }
  return p.join('\n  ');
}

/** How machine `m` compares with machine A: the ratio of median step times over every shared pair. */
function machineCompare(m: Machine): string {
  const ratios = fixtures.flatMap((fx) =>
    engines.flatMap((e) => {
      const a = result(fx, e);
      const b = result(fx, e, m);
      return a && b ? [{ e, fx, r: stepStats(b).median / stepStats(a).median }] : [];
    }),
  );
  if (ratios.length === 0) return `<p>Machine ${m.key} ran no scene that machine ${primary.key} ran.</p>`;
  const sorted = [...ratios].sort((x, y) => x.r - y.r);
  const mid = median(ratios.map((x) => x.r));
  const lo = sorted[0]!;
  const hi = sorted[sorted.length - 1]!;
  const order = (mm: Machine): string[] =>
    engines.filter((e) => result(biggest, e, mm)).sort((a, b) => stepStats(result(biggest, a, mm)!).median - stepStats(result(biggest, b, mm)!).median);
  const same = order(m).join() === order(primary).filter((e) => result(biggest, e, m)).join();
  const how = (r: number): string => (r < 1 ? `${(1 / r).toFixed(2)} times as fast` : `${r.toFixed(2)} times as slow`);
  return `<p>Machine ${m.key} (${esc(m.bench.host.cpu)}) against ${primary.key}: a typical step is ${how(mid)}, from ${how(lo.r)} (${code(lo.e)} on ${code(
    lo.fx,
  )}) to ${how(hi.r)} (${code(hi.e)} on ${code(hi.fx)}). ${
    same ? `The builds rank in the same order on ${code(biggest)}.` : `The order of the builds on ${code(biggest)} changes: ${list(order(m).map(code))}.`
  }</p>`;
}

function loadChart(): string {
  const range = (e: string, m: Machine): { lo: number; hi: number } | undefined => {
    const v = fixtures.map((fx) => anyResult(fx, e, m)?.loadMs).filter((x): x is number => x !== undefined);
    return v.length ? { lo: Math.min(...v), hi: Math.max(...v) } : undefined;
  };
  const order = [...engines].sort((a, b) => (range(b, primary)?.hi ?? 0) - (range(a, primary)?.hi ?? 0));
  const max = niceMax(Math.max(...order.flatMap((e) => machines.map((m) => range(e, m)?.hi ?? 0)), 1));
  const X0 = 200;
  const X1 = 860;
  const x = (v: number): number => X0 + ((X1 - X0) * v) / max;
  const SUB = multi ? 16 : 32;
  const ROW = multi ? SUB * machines.length + 10 : 32;
  const TOP = 24;
  const bottom = TOP + ROW * order.length;
  const g: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    g.push(`<line class="grid" x1="${x(v).toFixed(1)}" y1="${TOP - 10}" x2="${x(v).toFixed(1)}" y2="${bottom}"/>`);
    g.push(`<text class="s" x="${x(v).toFixed(1)}" y="${bottom + 20}" text-anchor="middle">${v}${i === 0 ? ' ms' : ''}</text>`);
  }
  const aria: string[] = [];
  order.forEach((e, i) => {
    const c = ec(e);
    const first = TOP + ROW * i + 8;
    g.push(`<text class="s m lbl ${c}" x="${X0 - (multi ? 26 : 10)}" y="${first + 4}" text-anchor="end">${e}</text>`);
    machines.forEach((m, k) => {
      const cy = first + SUB * k;
      if (multi) g.push(`<text class="s" x="${X0 - 10}" y="${cy + 4}" text-anchor="end">${m.key}</text>`);
      const r = range(e, m);
      if (!r) return;
      aria.push(`${e}${multi ? ` on ${m.key}` : ''} ${r.lo.toFixed(0)} to ${r.hi.toFixed(0)} ms`);
      g.push(`<g class="mrow${altClass(m)}">`);
      g.push(`<line class="rng ${c}" x1="${x(r.lo).toFixed(1)}" y1="${cy}" x2="${x(r.hi).toFixed(1)}" y2="${cy}"/>`);
      g.push(`<circle class="rng-end ${c}" cx="${x(r.lo).toFixed(1)}" cy="${cy}" r="4"/><circle class="rng-end ${c}" cx="${x(r.hi).toFixed(1)}" cy="${cy}" r="4"/>`);
      g.push('</g>');
      g.push(`<text class="s" x="${(x(r.hi) + 10).toFixed(1)}" y="${cy + 4}">${r.lo.toFixed(0)}–${r.hi.toFixed(0)}</text>`);
    });
  });
  return `<figure>
    <div class="wide"><svg viewBox="0 0 960 ${bottom + 32}" role="img" aria-label="Range of load times per engine over ${fixtures.length} processes: ${esc(aria.join(', '))}">
      ${g.join('\n      ')}
    </svg></div>
    <figcaption>Time to load and start each engine in a new Node process, shortest to longest over ${fixtures.length} processes (one per scene), longest first${
      multi ? `, one line per machine (${primary.key} solid)` : ''
    }. Load time changes a lot between processes, so it is shown as a range.${tsxLoadNote()}</figcaption>
  </figure>`;
}

function buildTable(): string {
  const build = (e: string, m: Machine): number | undefined => {
    const r = result(biggest, e, m);
    return r ? med(r, (x) => x.buildMs) : undefined;
  };
  const read = (e: string, m: Machine): number | undefined => {
    const r = result(biggest, e, m);
    return r ? med(r, (x) => x.readback.median) : undefined;
  };
  const rows = engines.filter((e) => build(e, primary) !== undefined).sort((a, b) => build(b, primary)! - build(a, primary)!);
  const max = build(rows[0] ?? '', primary) ?? 1;
  const cells = (pick: (e: string, m: Machine) => number | undefined, e: string, d: number): string =>
    machines
      .map((m) => {
        const v = pick(e, m);
        return `<td class="num">${v === undefined ? '–' : fixed(v, d)}</td>`;
      })
      .join('');
  const heads = (name: string): string => machines.map((m) => `<th class="num">${name}${multi ? ` ${m.key}` : ''}</th>`).join('');
  return `<figure>
    <div class="scroll">
      <table class="matrix">
        <thead><tr><th>Engine</th>${heads('build ms')}<th class="barcell"></th>${heads('read back ms')}</tr></thead>
        <tbody>
          ${rows
            .map(
              (e) =>
                `<tr><td>${engineTag(e)}</td>${cells(build, e, 1)}<td class="barcell"><span class="bar ${ec(e)}" style="--v:${((100 * build(e, primary)!) / max).toFixed(
                  1,
                )}%"></span></td>${cells(read, e, 2)}</tr>`,
            )
            .join('\n          ')}
        </tbody>
        <tfoot><tr><td colspan="${2 * machines.length + 2}">"Build": create the world and add ${bigBodies} bodies (includes making the rock shapes). "Read back": copy every position and rotation out of the engine after a step (median).${
          multi ? ` The bar shows machine ${primary.key}.` : ''
        }</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Build and read-back time on ${code(biggest)}, slowest build first.</figcaption>
  </figure>`;
}

const CHECKS = ['same-process', 'fresh-process', 'snapshot-restore', 'insertion-order', 'golden'] as const;

function detMatrix(): string {
  const cell = (e: string, name: string): string => {
    const all = fixtures.flatMap((fx) => {
      const c = comparison(e, fx, name);
      return c ? [{ fx, c }] : [];
    });
    if (all.length === 0) return dot('off');
    if (all.every(({ c }) => c.status === 'skipped')) return dot('off', all[0]?.c.note ?? 'skipped');
    // A scene with nothing to compare (no save and restore, or golden files written by this run) does not count.
    const cs = all.filter(({ c }) => c.status !== 'skipped');
    const skipped = all.filter(({ c }) => c.status === 'skipped').map(({ fx }) => fx);
    const note = skipped.length ? `; not compared on ${skipped.join(', ')}` : '';
    if (cs.every(({ c }) => c.status === 'match')) return dot('on', `same on every compared scene${note}`);
    if (cs.every(({ c }) => c.status === 'diverged')) return dot('bad', `differs on every compared scene${note}`);
    return dot('part', `${cs.map(({ fx, c }) => `${fx}: ${c.status === 'match' ? 'same' : `differs from step ${c.firstDivergentStep}`}`).join(', ')}${note}`);
  };
  const rows = detEngines
    .map((e) => `<tr><td>${engineTag(e)}</td>${CHECKS.map((n) => `<td>${cell(e, n)}</td>`).join('')}</tr>`)
    .join('\n          ');
  return `<figure>
    <div class="scroll">
      <table class="matrix">
        <thead><tr><th>Engine</th>${CHECKS.map((n) => `<th>${n}</th>`).join('')}</tr></thead>
        <tbody>
          ${rows}
        </tbody>
        <tfoot><tr><td colspan="6">${dot('on')} bit-identical on every compared scene · ${dot('bad')} differs on every compared scene · ${dot(
          'part',
        )} same on some scenes, not on others (hover for detail) · ${dot('off')} not tested: no save and restore. A scene is not compared when it has nothing to compare with, such as golden files written by this run.</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Result of each check over all ${fixtures.length} scenes. "golden" compares with the reference files in <code>results/golden</code>, recorded on ${list(
      [...new Set([...goldenHosts, thisHost])].map(esc),
    )}.</figcaption>
  </figure>`;
}

/** The checks that must match (repeat runs, save and restore) and where they did not. */
function mustMatchText(): string {
  const what: Record<string, string> = {
    'same-process': 'a second run in the same process',
    'fresh-process': 'a run in a new process',
    'snapshot-restore': 'saving and restoring halfway',
  };
  const misses = detEngines.flatMap((e) =>
    fixtures.flatMap((fx) => {
      const names = Object.keys(what).filter((n) => comparison(e, fx, n)?.status === 'diverged');
      if (names.length === 0) return [];
      const step = Math.min(...names.map((n) => comparison(e, fx, n)!.firstDivergentStep ?? Infinity));
      return [`${code(e)} on ${code(fx)}: ${list(names.map((n) => what[n]!))} gave a different result, from step ${step}`];
    }),
  );
  const slow = detEngines
    .map((e) => ({ e, fxs: fixtures.filter((fx) => comparison(e, fx, 'same-process')?.note?.startsWith('too slow')) }))
    .filter((x) => x.fxs.length > 0)
    .map((x) => `${code(x.e)} on ${list(x.fxs.map(code))}`);
  return [
    misses.length ? `<p>Checks that should always match but did not: ${misses.join('; ')}.</p>` : '',
    slow.length ? `<p>Not checked, because one run took longer than the time limit: ${list(slow)}.</p>` : '',
    det.failures?.length ? `<p>Could not run: ${list(det.failures.map((f) => `${code(f.engine)} on ${code(f.fixture)} (${esc(f.reason)})`))}.</p>` : '',
  ].join('');
}

function twinsText(): string {
  const parts: string[] = [];
  if (twinPairs.length) {
    parts.push(
      `${twinPairs.length === 1 ? 'Two builds give' : 'These pairs of builds give'} bit-identical fingerprints on every scene on this machine: ${twinPairs
        .map(([a, b]) => `${code(a!)} with ${code(b!)}`)
        .join('; ')}.`,
    );
  }
  const det = engines.filter((e) => caps(e).crossPlatformDeterministic);
  if (det.length) parts.push(`Only ${list(det.map(code))} ${det.length === 1 ? 'promises' : 'promise'} the same result on every machine, which only a run on another machine can test.`);
  return parts.length ? `<p>${parts.join(' ')}</p>` : '';
}

function orderTable(): string {
  const err = (e: string, fx: string): Comparison | undefined => comparison(e, fx, 'insertion-order');
  const sortFx = fixtures.includes('inverted-pyramid') ? 'inverted-pyramid' : fixtures[0]!;
  const rows = [...detEngines].sort((a, b) => (err(b, sortFx)?.finalPositionError ?? 0) - (err(a, sortFx)?.finalPositionError ?? 0));
  const extremes = new Map(
    fixtures.map((fx) => {
      const v = rows.map((e) => err(e, fx)?.finalPositionError).filter((x): x is number => x !== undefined);
      return [fx, { lo: Math.min(...v), hi: Math.max(...v) }];
    }),
  );
  const fmt = (v: number): string => (v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v.toFixed(3));
  // Builds whose first difference came after the first fingerprint, one phrase per scene.
  const late = fixtures
    .map((fx) => {
      const diverged = rows.filter((e) => err(e, fx)?.status === 'diverged');
      const after = diverged.filter((e) => (err(e, fx)!.firstDivergentStep ?? 0) > det.checkpointEvery);
      const steps = [...new Set(after.map((e) => err(e, fx)!.firstDivergentStep!))].sort((a, b) => a - b);
      const when = steps.length === 1 ? `step ${steps[0]}` : `steps ${steps[0]} to ${steps[steps.length - 1]}`;
      return { fx, after, all: after.length === diverged.length, when };
    })
    .filter((x) => x.after.length > 0);
  const body = rows
    .map(
      (e) =>
        `<tr><td>${engineTag(e)}</td>${fixtures
          .map((fx) => {
            const c = err(e, fx);
            if (!c || c.status !== 'diverged' || c.finalPositionError === undefined) return `<td class="num">${c?.status === 'match' ? 'same' : '–'}</td>`;
            const x = extremes.get(fx)!;
            const cls = c.finalPositionError === x.hi ? ' worst' : c.finalPositionError === x.lo ? ' best' : '';
            return `<td class="num${cls}">${fmt(c.finalPositionError)}</td>`;
          })
          .join('')}</tr>`,
    )
    .join('\n          ');
  return `<p>Adding the same bodies in a different order changes the order in which the solver handles contacts, so the results drift apart. ${
    late.length
      ? `Most engines differed at the first fingerprint, step ${det.checkpointEvery}; later: ${list(late.map((l) => `${l.all ? 'every engine' : list(l.after.map(code))} on ${code(l.fx)} (${l.when})`))}.`
      : `Every engine that drifted differed at the first fingerprint, step ${det.checkpointEvery}.`
  }</p>
  <figure>
    <div class="scroll">
      <table class="matrix">
        <thead><tr><th>Engine</th>${fixtures.map((fx) => `<th class="num">${fx} m</th>`).join('')}</tr></thead>
        <tbody>
          ${body}
        </tbody>
        <tfoot><tr><td colspan="${fixtures.length + 1}">Largest distance between the same body in the two runs, at the last step, in metres. <span class="best">Green</span>: smallest in the scene. <span class="worst">Red</span>: largest.</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Position drift after a shuffled insertion order, sorted by ${code(sortFx)}. In the falling scenes a tiny difference grows until boxes land metres apart.</figcaption>
  </figure>
  <p>The size of the drift says more about the scene than the engine: scenes that collapse turn any small difference into a big one. For a networked game the rule is simple: every peer must create bodies in the same order, whichever engine it uses.</p>`;
}

function notesDetails(): string {
  return engines
    .map(
      (e) => `<details><summary>${esc(e)}: how the shared settings map</summary><ul>${caps(e)
        .settingsNotes.map((n) => `<li>${esc(n)}</li>`)
        .join('')}</ul></details>`,
    )
    .join('\n  ');
}

function fullTable(): string {
  const head = `${multi ? 'M  ' : ''}Fixture          Engine                 Load ms  Build ms  Median    p95     p99     max   Readback`;
  const lines = machines.flatMap((m) =>
    fixtures.flatMap((fx) =>
      engines
        .map((e) => anyResult(fx, e, m))
        .filter((r): r is BenchResult => !!r)
        .map((r) => {
          if (r.tooSlow || r.runs.length === 0) {
            return `${multi ? m.key.padEnd(3) : ''}${fx.padEnd(17)}${r.engine.padEnd(21)}${r.loadMs.toFixed(1).padStart(8)}  ${slowNote(r)}`;
          }
          const s = stepStats(r);
          return `${multi ? m.key.padEnd(3) : ''}${fx.padEnd(17)}${r.engine.padEnd(21)}${r.loadMs.toFixed(1).padStart(8)}${med(r, (x) => x.buildMs).toFixed(2).padStart(10)}${s.median
          .toFixed(3)
          .padStart(8)}${s.p95.toFixed(3).padStart(8)}${s.p99.toFixed(3).padStart(8)}${s.max.toFixed(3).padStart(8)}${med(r, (x) => x.readback.median)
          .toFixed(3)
          .padStart(9)}${r.runsAgree ? '' : '  runs disagree'}`;
        }),
    ),
  );
  return `<details>
    <summary>Full benchmark table</summary>
    <pre>${esc([head, ...lines, '', `All times in ms. Medians over ${runs} runs; step times after ${warmup} warm-up steps.${
      multi ? ` M: machine (${machines.map((m) => `${m.key} = ${m.bench.host.cpu}`).join(', ')}).` : ''
    }`].join('\n'))}</pre>
  </details>`;
}

function engineCss(): string {
  const light = engines.map((e, i) => `--e${i + 1}:${color(e, i)[0]};`).join(' ');
  const dark = engines.map((e, i) => `--e${i + 1}:${color(e, i)[1]};`).join(' ');
  const per = engines
    .map(
      (_, i) =>
        `  .lbl.ec${i + 1}, code.eng.ec${i + 1} { color: var(--e${i + 1}); fill: var(--e${i + 1}); } .med.ec${i + 1}, .rng-end.ec${i + 1} { fill: var(--e${i + 1}); } ` +
        `.p99.ec${i + 1}, .whisk.ec${i + 1}, .mx.ec${i + 1}, .rng.ec${i + 1} { stroke: var(--e${i + 1}); } ` +
        `.iqr.ec${i + 1} { stroke: var(--e${i + 1}); fill: color-mix(in srgb, var(--e${i + 1}) 20%, var(--card)); } .bar.ec${i + 1} { background: var(--e${i + 1}); }`,
    )
    .join('\n');
  const alt = engines.map((_, i) => `.alt .med.ec${i + 1}, .alt .rng-end.ec${i + 1} { stroke: var(--e${i + 1}); }`).join(' ');
  return `  :root { ${light} }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${dark} } }
  :root[data-theme="dark"] { ${dark} }
  .lbl, code.eng { font-weight: 600; }
  .num-best { fill: var(--fg); font-weight: 800; }
  .key.med { fill: var(--muted); } .key.iqr { fill: var(--card); stroke: var(--muted); } .key.mx { stroke: var(--muted); } .key.whisk { stroke: var(--muted); } .key.p99 { stroke: var(--fg); }
${per}
  /* Machines after A: dashed boxes and lines, hollow dots. After the engine rules, so these win. */
  .alt .iqr, .alt .iqr.key { fill: none; stroke-dasharray: 3 2; } .alt .whisk, .alt .rng { stroke-dasharray: 3 2; }
  .alt .med, .alt .rng-end { fill: var(--card); stroke-width: 1.5px; }
  ${alt}
`;
}

// ---------------------------------------------------------------------------------------------
// Page

const css = fs.readFileSync(path.join(REPO_ROOT, 'src', 'report', 'style.css'), 'utf8');
const markers = fs.readFileSync(path.join(REPO_ROOT, 'src', 'report', 'markers.html'), 'utf8');
const detMethod = fs.readFileSync(path.join(REPO_ROOT, 'src', 'report', 'det-method.html'), 'utf8');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Physics engine report</title>
<style>
${css}${engineCss()}</style>
</head>
<body>
<button class="theme" type="button" id="theme" aria-label="Switch colour theme">auto</button>

${markers}
<main>
  <h1>Physics engine report</h1>
  ${contextList()}
  <p class="scope">${
    multi
      ? `Measured on ${machines.length} machines (see <a href="#machines">Machines</a>). Text without a machine name describes machine ${primary.key}: ${hostLine}, ${benchDate}.`
      : `${hostLine}, measured ${benchDate}.`
  } Generated by <code>pnpm report</code> from <code>docs/data/machines/</code>.</p>

  <nav>
    <a href="#engines">Engine builds</a>
    <a href="#features">Feature map</a>
    <a href="#scenes">Test scenes</a>
    ${multi ? '<a href="#machines">Machines</a>' : ''}
    <a href="#bench-method">How the benchmark runs</a>
    <a href="#step-time">Step time by scene</a>
    <a href="#startup">Load and build time</a>
    <a href="#det-method">How the determinism checks work</a>
    <a href="#det-results">Determinism results</a>
    ${multi ? '<a href="#cross">Same result on other machines</a>' : ''}
    <a href="#order">Drift after a change of insertion order</a>
    <a href="#notes">Engine settings</a>
    <a href="#unknown">Not measured yet</a>
    <a href="#rerun">Running it again</a>
    <a href="#sources">Sources</a>
  </nav>

  <h2 id="engines">Engine builds</h2>
  <p>Some engines ship more than one build. Each build is tested as its own engine.</p>
  ${buildsTable()}

  <h2 id="features">Feature map</h2>
  <p>The rows are the physics features the Genesys engine uses today, through its Rapier 0.18.2 wrapper (<code>packages/engine/src/physics/implementations/RapierPhysics.ts</code>). Each mark says whether another engine's web build offers the same feature to JavaScript, from its type definitions. A missing feature may still exist in the engine's C or C++ code.</p>
  ${featureMap()}

  <h2 id="scenes">Test scenes</h2>
  <p>Each scene stresses something different. All scenes use 60 steps per second, 4 solver iterations, and no sleeping bodies, so idle bodies cost the same in every engine.</p>
  ${scenesTable()}
${
  multi
    ? `
  <h2 id="machines">Machines</h2>
  <p>Every machine runs the same scenes with the same settings. Its results sit in its own folder, <code>docs/data/machines/&lt;machine&gt;/</code>.</p>
  ${machinesTable()}
`
    : ''
}
  <h2 id="bench-method">How the benchmark runs</h2>
  <p>Each engine and scene pair runs in its own Node process, so one engine cannot slow down another. The scene is built and run ${runs} times, and the report shows the middle value.</p>
  <div class="flow">
    <div class="stage"><div class="when">Load</div><h3>Start the engine</h3>Load the engine; compile and start its WebAssembly module, if it has one. Once per process.</div>
    <div class="stage"><div class="when">Build</div><h3>Create the scene</h3>Make a world and add every body.</div>
    <div class="stage"><div class="when">Warm up</div><h3>${warmup} steps, not timed</h3>Lets the JavaScript compiler and the first contacts settle.</div>
    <div class="stage"><div class="when">Measure</div><h3>Time every step</h3>One step, then read back every position and rotation, timed apart.</div>
    <div class="stage"><div class="when">Check</div><h3>Hash the end state</h3>All ${runs} runs must end in the same state ("runs agree").</div>
  </div>
  <p style="margin-top:14px">"Step time" is the time of one physics step of 1/60 s. A game at 60 frames per second has 16.7 ms for everything in a frame, so physics should take only part of that. Multithreaded builds use more than one CPU core for that time. A run that takes longer than ${budgetSeconds() || 180} s stops, and its row says "too slow".</p>

  <h2 id="step-time">Step time by scene</h2>
  <p>Each row shows how long one step takes for one engine on one scene: the typical step, the slow ones, and the slowest. The scale is logarithmic, so each grid line is 10 times the one before, and the small scenes and the big one fit on one chart.</p>
  ${stepChart()}
  ${stepText()}

  <h2 id="startup">Load and build time</h2>
  <p>Load time is paid once, when the page or server starts.</p>
  ${loadChart()}
  ${buildTable()}

${detMethod}
  <h2 id="det-results">Determinism results</h2>
  <p>Fingerprints are taken every ${det.checkpointEvery} steps.</p>
  ${detMatrix()}
  ${mustMatchText()}
  ${twinsText()}
${
  multi
    ? `
  <h2 id="cross">Same result on other machines</h2>
  <p>Each other machine compares its fingerprints with the golden files that machine ${primary.key} saved. This is the test of a promise to give the same result on every machine.</p>
  ${others.map(crossTable).join('\n  ')}
`
    : ''
}
  <h2 id="order">Drift after a change of insertion order</h2>
  ${orderTable()}

  <h2 id="notes">Engine settings</h2>
  <p>How each adapter maps the shared settings to its engine, and what does not map. These notes come from the adapters themselves.</p>
  ${notesDetails()}

  <h2 id="unknown">Not measured yet</h2>
  <div class="cards">
    <div class="card warn">
      <h3>Other machines</h3>
      <ul>
        <li>${multi ? `Measured so far: ${list(machines.map((m) => esc(`${m.bench.host.cpu}, ${m.bench.host.platform}`)))}.` : 'Measured so far on one machine only.'}</li>
        <li>Still missing: ${list(
          ['macOS on ARM', 'Linux', 'an AMD CPU'].filter(
            (w) =>
              !machines.some((m) =>
                w === 'macOS on ARM' ? m.bench.host.platform === 'darwin' && m.bench.host.arch === 'arm64' : w === 'Linux' ? m.bench.host.platform === 'linux' : /amd/i.test(m.bench.host.cpu),
              ),
          ),
        )}. Machines that differ in these ways are the most likely to give a different result.</li>
      </ul>
    </div>
    <div class="card warn">
      <h3>Browsers</h3>
      <ul>
        <li>All numbers come from Node. Browsers use the same kind of WebAssembly engine, but timings there have not been measured.</li>
        <li>The viewer (<code>pnpm dev</code>) shows only a live step time.</li>
      </ul>
    </div>
    <div class="card warn">
      <h3>Open questions</h3>
      <ul>
        <li>A multithreaded build of PhysX: its npm package ships none, so it would need its own WebAssembly build. Other thread counts for Jolt and Box3D.</li>
        <li>Save and restore for ${list([...new Set(engines.filter((e) => !caps(e).snapshot).map((e) => family(e).name))])} (needed for rollback networking).</li>
        <li>Engines with sleeping bodies turned on, as most games use them.</li>
      </ul>
    </div>
  </div>

  <h2 id="rerun">Running it again</h2>
  <p>The benchmark and determinism commands write reports to <code>results/</code>. <code>pnpm report --update</code> copies the newest ones to <code>docs/data/machines/&lt;machine&gt;/</code> and rebuilds this page from every machine folder; with <code>--merge</code> it adds a run of a few engines to the results already there. To add a machine, run the same three commands on it and commit its folder; its determinism check compares with the golden files already in the repo.</p>
  <figure>
<pre>pnpm bench --out results/bench.json     # every engine on every scene, ${runs} runs each
pnpm determinism                        # every check; exits with code 1 on a must-match failure
pnpm report --update                    # copy the results to docs/data/machines/&lt;machine&gt; and rebuild this page</pre>
    <figcaption>Options are listed in the README: <code>--engine</code>, <code>--fixture</code>, <code>--count</code>, <code>--seed</code>, <code>--steps</code>, <code>--runs</code>, <code>--machine</code> (a name for the machine folder).</figcaption>
  </figure>

  ${fullTable()}

  <h2 id="sources">Sources</h2>
  <ul>
    ${machines
      .map(
        (m) =>
          `<li>${multi ? `Machine ${m.key}: ` : ''}<a href="data/machines/${m.id}/bench.json">data/machines/${m.id}/bench.json</a> (<code>pnpm bench</code>, ${esc(
            m.bench.date,
          )}) and <a href="data/machines/${m.id}/determinism.json">determinism.json</a> (<code>pnpm determinism</code>, ${esc(m.det.date)})</li>`,
      )
      .join('\n    ')}
    <li><code>results/golden/**</code>: reference fingerprints; compared between builds for the identical-build finding</li>
    <li><code>src/bench/benchmark.ts</code>, <code>src/determinism/determinism.ts</code>: what is timed and compared</li>
    <li><code>src/engines/*/</code>: one adapter per engine; <code>src/fixtures/*.ts</code>: the test scenes</li>
  </ul>
  <footer>Generated ${new Date().toISOString().slice(0, 10)} by <code>src/report/build.ts</code>. Source and README: <a href="https://github.com/directivegames/physics-eval">github.com/directivegames/physics-eval</a>.</footer>
</main>

<script>
  (function () {
    var order = ['auto', 'light', 'dark'];
    var button = document.getElementById('theme');
    function apply(mode) {
      if (mode === 'auto') { document.documentElement.removeAttribute('data-theme'); }
      else { document.documentElement.setAttribute('data-theme', mode); }
      button.textContent = mode;
    }
    var saved = 'auto';
    try { saved = localStorage.getItem('theme') || 'auto'; } catch (e) {}
    apply(saved);
    button.addEventListener('click', function () {
      var next = order[(order.indexOf(button.textContent) + 1) % order.length];
      apply(next);
      try { localStorage.setItem('theme', next); } catch (e) {}
    });
  })();
</script>
</body>
</html>
`;

const out = path.join(REPO_ROOT, 'docs', 'benchmark-and-determinism.html');
fs.writeFileSync(out, html);
process.stdout.write(`Wrote ${path.relative(REPO_ROOT, out)}\n`);
