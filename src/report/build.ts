/**
 * pnpm report [--update] [--bench results/bench.json] [--determinism results/determinism-<host>.json]
 *
 * Builds docs/benchmark-and-determinism.html from docs/data/bench.json, docs/data/determinism.json
 * and the golden files. `--update` (or an explicit path) first copies the newest results into
 * docs/data, so the page can always be rebuilt from what is committed.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BenchResult } from '../bench/benchmark.ts';
import { median } from '../core/stats.ts';
import type { Capabilities } from '../core/types.ts';
import type { Comparison } from '../determinism/determinism.ts';
import { parseArgs, REPO_ROOT, type HostInfo } from '../node/spawn.ts';

interface BenchFile {
  readonly host: HostInfo;
  readonly date: string;
  readonly results: readonly BenchResult[];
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
  readonly host: HostInfo;
  readonly date: string;
  readonly checkpointEvery: number;
  readonly rows: readonly DeterminismRow[];
}

// ---------------------------------------------------------------------------------------------
// Inputs

const args = parseArgs(process.argv.slice(2));
const DATA = path.join(REPO_ROOT, 'docs', 'data');
const newest = (prefix: string): string | undefined =>
  fs
    .readdirSync(path.join(REPO_ROOT, 'results'))
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => path.join(REPO_ROOT, 'results', f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (args.has('update') || args.has('bench') || args.has('determinism')) {
  fs.mkdirSync(DATA, { recursive: true });
  const bench = args.get('bench') ?? newest('bench');
  const det = args.get('determinism') ?? newest('determinism-');
  if (!bench || !det) throw new Error('No results to copy: run pnpm bench and pnpm determinism first.');
  fs.copyFileSync(path.resolve(REPO_ROOT, bench), path.join(DATA, 'bench.json'));
  fs.copyFileSync(path.resolve(REPO_ROOT, det), path.join(DATA, 'determinism.json'));
  process.stdout.write(`Copied ${path.relative(REPO_ROOT, bench)} and ${path.relative(REPO_ROOT, det)} to docs/data\n`);
}

const bench = JSON.parse(fs.readFileSync(path.join(DATA, 'bench.json'), 'utf8')) as BenchFile;
const det = JSON.parse(fs.readFileSync(path.join(DATA, 'determinism.json'), 'utf8')) as DeterminismFile;

const FIXTURE_ORDER = ['pyramid', 'inverted-pyramid', 'pile', 'dominoes'];
const fixtures = [...new Set(bench.results.map((r) => r.fixture))].sort((a, b) => FIXTURE_ORDER.indexOf(a) - FIXTURE_ORDER.indexOf(b));
const engines = [...new Set(bench.results.map((r) => r.engine))].sort();
const result = (fx: string, e: string): BenchResult | undefined => bench.results.find((r) => r.fixture === fx && r.engine === e);
const caps = (e: string): Capabilities => {
  const r = bench.results.find((x) => x.engine === e);
  if (!r) throw new Error(`No bench result for ${e}`);
  return r.capabilities;
};
const version = (e: string): string => bench.results.find((x) => x.engine === e)?.engineVersion ?? '';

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
  havok: { name: 'Havok', language: 'C++', license: 'MIT (binary only)', source: 'closed', friction: 'settable', solver: 'none exposed' },
  jolt: { name: 'Jolt', language: 'C++', license: 'MIT', source: 'open', friction: 'fixed (geometric mean)', solver: 'velocity steps' },
  physx: { name: 'PhysX', language: 'C++', license: 'BSD-3-Clause', source: 'open', friction: 'settable', solver: 'iterations' },
  rapier: { name: 'Rapier', language: 'Rust', license: 'Apache-2.0', source: 'open', friction: 'settable', solver: 'iterations' },
};
const family = (e: string): Family => FAMILIES[e.split('/')[0] ?? ''] ?? { name: e, language: '?', license: '?', source: '?', friction: '?', solver: '?' };

const BUILD_NOTES: Record<string, string> = {
  'ammo/wasm': 'Default build',
  'box3d/wasm': 'Single-threaded build (box3d.js)',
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
  dominoes: { what: 'A line of dominoes. The first one starts leaning.', stresses: 'A long chain of contacts in order' },
};

/** One colour per engine build, light and dark. Families share a hue range. Red is kept for "slower than a frame". */
const COLORS: Record<string, [string, string]> = {
  'ammo/wasm': ['#c77700', '#f0a83a'],
  'box3d/wasm': ['#8c564b', '#d39a8a'],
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
const mt = result(biggest, 'jolt/wasm-mt');
const st = result(biggest, 'jolt/wasm');
const mtThreads = engines.includes('jolt/wasm-mt') ? caps('jolt/wasm-mt').threads : 0;

const detRows = det.rows;
const comparison = (e: string, fx: string, name: string): Comparison | undefined =>
  detRows.find((r) => r.engine === e && r.fixture === fx)?.comparisons.find((c) => c.name === name);
const detEngines = [...new Set(detRows.map((r) => r.engine))].sort();
const allMatch = (name: string): string[] =>
  detEngines.filter((e) => fixtures.every((fx) => comparison(e, fx, name)?.status === 'match'));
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
    `This page compares ${new Set(engines.map((e) => e.split('/')[0])).size} physics engines that run in the browser and in Node as WebAssembly: ${list(
      [...new Set(engines.map((e) => family(e).name))],
    )}. ${engines.length} builds in all.`,
    'Every engine runs the same four test scenes through one shared interface, so the numbers measure the engine and not the glue code.',
    `Speed: on the biggest scene (${bigBodies} bodies) ${code(fastestBig.e)} is the fastest at ${ms(fastestBig.m)} ms per step, and ${code(slowestBig.e)} the slowest at ${ms(
      slowestBig.m,
    )} ms, ${(slowestBig.m / fastestBig.m).toFixed(1)} times slower.`,
  ];
  if (mt && st) {
    items.push(
      `Threads help: Jolt with ${mtThreads} threads steps the biggest scene in ${ms(stepStats(mt).median)} ms, against ${ms(stepStats(st).median)} ms on one thread.`,
    );
  }
  items.push(
    repeatable.length === detEngines.length
      ? 'Repeatability: every engine gives exactly the same result when the same scene is run again, in the same process or in a new one.'
      : `Repeatability: ${repeatable.length} of ${detEngines.length} engines give exactly the same result when a scene is run again.`,
    orderDiverged.length === detEngines.length
      ? `Every engine gives a different result when the same bodies are added in a different order${
          orderMatched.length ? `, on at least one scene (only ${list(orderMatched.map(([e, fx]) => `${code(e)} on ${fx}`))} kept the same result)` : ''
        }. Every peer of a networked game must add bodies in the same order.`
      : `${orderDiverged.length} of ${detEngines.length} engines give a different result when the same bodies are added in a different order.`,
    crossChecked
      ? `The golden check compared results with another machine (${list([...goldenHosts].map(esc))}).`
      : 'Whether results match across different machines is not known yet: the reference results were recorded on one machine only.',
  );
  return `<ul class="context">\n${items.map((i) => `    <li>${i}</li>`).join('\n')}\n  </ul>`;
}

function buildsTable(): string {
  const rows = engines
    .map(
      (e) =>
        `<tr><td>${engineTag(e)}</td><td>${esc(family(e).name)}</td><td>${esc(version(e))}</td><td style="text-align:left">${esc(
          BUILD_NOTES[e] ?? '',
        )}</td><td class="num">${caps(e).threads}</td></tr>`,
    )
    .join('\n        ');
  return `<div class="scroll">
    <table class="matrix">
      <thead><tr><th>Key</th><th>Engine</th><th>Version</th><th style="text-align:left">What is different</th><th class="num">Threads</th></tr></thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  </div>`;
}

function featureTable(): string {
  const loadMedian = (e: string): number => median(fixtures.map((fx) => result(fx, e)?.loadMs ?? NaN).filter((v) => !Number.isNaN(v)));
  const rows = engines
    .map((e) => {
      const c = caps(e);
      const f = family(e);
      return `<tr><td>${engineTag(e)}</td><td>${f.language}</td><td>${esc(f.license)}</td><td>${f.source === 'open' ? dot('on') : dot('off', 'closed source')}</td><td class="num">${c.threads}</td><td>${yesNo(
        c.ccd,
      )}</td><td>${yesNo(c.kinematic)}</td><td>${yesNo(c.snapshot)}</td><td>${yesNo(c.crossPlatformDeterministic)}</td><td>${esc(f.friction)}</td><td>${esc(
        f.solver,
      )}</td><td class="num">${ms(loadMedian(e))}</td></tr>`;
    })
    .join('\n        ');
  return `<div class="scroll">
    <table class="matrix">
      <thead><tr><th>Engine</th><th>Written in</th><th>License</th><th>Open source</th><th class="num">Threads</th><th>CCD switch</th><th>Kinematic bodies</th><th>Save and restore</th><th>Promises same result on every machine</th><th>Friction mixing</th><th>Solver setting</th><th class="num">Load ms</th></tr></thead>
      <tbody>
        ${rows}
      </tbody>
      <tfoot><tr><td colspan="12">${dot('on')} yes · ${dot('off')} no, or not exposed to JavaScript. Every build supports all six shapes the tests use: box, sphere, capsule, cylinder, convex hull and triangle mesh. "Load ms" is the median time to load and start the engine in a new process.</td></tr></tfoot>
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
      <tfoot><tr><td colspan="5">Body counts include the ground (and the pit walls for <code>pile</code>). Default sizes, seed 1.</td></tr></tfoot>
    </table>
  </div>`;
}

function stepChart(): string {
  const X0 = 185;
  const DEC = 210;
  const x = (v: number): number => X0 + DEC * (Math.log10(Math.min(Math.max(v, 0.1), 100)) + 1);
  const ROW = 22;
  const HEAD = 30;
  const GAP = 18;
  const TOP = 14;
  const panelH = HEAD + ROW * engines.length;
  const bottom = TOP + fixtures.length * (panelH + GAP) - GAP;
  const H = bottom + 34;
  const g: string[] = [];
  for (const t of [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100]) {
    g.push(`<line class="${[0.1, 1, 10, 100].includes(t) ? 'grid' : 'grid-minor'}" x1="${x(t).toFixed(1)}" y1="${TOP}" x2="${x(t).toFixed(1)}" y2="${bottom}"/>`);
    g.push(`<text class="s" x="${x(t).toFixed(1)}" y="${bottom + 18}" text-anchor="middle">${t}${t === 100 ? ' ms' : ''}</text>`);
  }
  g.push(`<line class="budget" x1="${x(FRAME).toFixed(1)}" y1="${TOP}" x2="${x(FRAME).toFixed(1)}" y2="${bottom}"/>`);
  g.push(`<text class="al al-bad" x="${x(FRAME).toFixed(1)}" y="${bottom + 30}" text-anchor="middle">16.7 ms = one frame at 60 fps</text>`);
  let y = TOP;
  for (const fx of fixtures) {
    const present = engines.filter((e) => result(fx, e));
    const fastest = present.reduce((a, b) => (stepStats(result(fx, b)!).median < stepStats(result(fx, a)!).median ? b : a));
    g.push(`<text class="t" x="10" y="${y + 18}">${fx}</text>`);
    g.push(`<text class="s" x="${(10 + 9.4 * fx.length + 12).toFixed(0)}" y="${y + 18}">${result(fx, present[0]!)!.bodies} bodies</text>`);
    g.push(`<text class="s" x="950" y="${y + 18}" text-anchor="end">median · slowest</text>`);
    engines.forEach((e, i) => {
      const r = result(fx, e);
      const cy = y + HEAD + ROW * i + ROW / 2 - 4;
      const c = ec(e);
      g.push(`<text class="s m lbl ${c}" x="${X0 - 12}" y="${(cy + 4).toFixed(0)}" text-anchor="end">${e}</text>`);
      if (!r) return;
      const s = stepStats(r);
      const bad = s.max > FRAME;
      g.push(`<line class="whisk ${c}" x1="${x(s.p95).toFixed(1)}" y1="${cy}" x2="${x(s.max).toFixed(1)}" y2="${cy}"/>`);
      g.push(`<rect class="iqr ${c}" x="${x(s.median).toFixed(1)}" y="${cy - 5}" width="${Math.max(x(s.p95) - x(s.median), 1).toFixed(1)}" height="10" rx="2"/>`);
      g.push(`<line class="p99 ${c}" x1="${x(s.p99).toFixed(1)}" y1="${cy - 7}" x2="${x(s.p99).toFixed(1)}" y2="${cy + 7}"/>`);
      g.push(`<circle class="${bad ? 'mx-bad' : `mx ${c}`}" cx="${x(s.max).toFixed(1)}" cy="${cy}" r="3.5"/>`);
      g.push(`<circle class="med ${c}" cx="${x(s.median).toFixed(1)}" cy="${cy}" r="4.5"/>`);
      g.push(`<text class="s${e === fastest ? ' num-best' : ''}" x="890" y="${(cy + 4).toFixed(0)}" text-anchor="end">${fixed(s.median)}</text>`);
      g.push(`<text class="s" x="898" y="${(cy + 4).toFixed(0)}" text-anchor="middle">·</text>`);
      g.push(`<text class="s${bad ? ' num-bad' : ''}" x="950" y="${(cy + 4).toFixed(0)}" text-anchor="end">${fixed(s.max, 1)}</text>`);
    });
    y += panelH + GAP;
  }
  const over = fixtures
    .map((fx) => ({ fx, es: engines.filter((e) => result(fx, e) && stepStats(result(fx, e)!).max > FRAME) }))
    .filter((o) => o.es.length > 0)
    .map((o) => `${list(o.es)} on ${o.fx}`);
  const aria = `Step time of ${engines.length} engine builds on ${fixtures.length} scenes, log scale from 0.1 to 100 ms: median, 95th and 99th percentile, and slowest step.${
    over.length ? ` Slowest step over one frame: ${over.join('; ')}.` : ''
  }`;
  const icon = (w: number, body: string): string => `<svg width="${w}" height="14" style="display:inline;margin-right:5px;vertical-align:-2px;width:${w}px">${body}</svg>`;
  return `<figure>
    <div class="wide"><svg viewBox="0 0 960 ${H}" role="img" aria-label="${esc(aria)}">
      ${g.join('\n      ')}
    </svg></div>
    <div class="legend">
      <span>${icon(14, '<circle class="med key" cx="7" cy="7" r="4.5"/>')}median step</span>
      <span>${icon(24, '<rect class="iqr key" x="1" y="2" width="22" height="10" rx="2"/>')}median to p95 (95% of steps are faster than its right end)</span>
      <span>${icon(10, '<line class="p99 key" x1="5" y1="0" x2="5" y2="14"/>')}p99</span>
      <span>${icon(24, '<line class="whisk key" x1="0" y1="7" x2="18" y2="7"/><circle class="mx key" cx="18" cy="7" r="3.5"/>')}slowest step</span>
      <span>${icon(12, '<circle class="mx-bad" cx="6" cy="7" r="3.5"/>')}slowest step longer than one frame</span>
      <span><b>bold</b> median: fastest on the scene</span>
    </div>
    <figcaption>Step time of every engine on every scene, one colour per engine, rows sorted by name. Medians over ${runs} runs, after ${warmup} warm-up steps; the full numbers are at the end of the page.</figcaption>
  </figure>`;
}

function stepText(): string {
  const perScene = fixtures.map((fx) => {
    const present = engines.filter((e) => result(fx, e));
    const best = present.reduce((a, b) => (stepStats(result(fx, b)!).median < stepStats(result(fx, a)!).median ? b : a));
    return { fx, best };
  });
  const winners = new Map<string, string[]>();
  for (const { fx, best } of perScene) winners.set(best, [...(winners.get(best) ?? []), fx]);
  const wins = [...winners.entries()].map(([e, fxs]) => `${code(e)} on ${list(fxs.map(code))}`);
  const spikes = engines
    .map((e) => ({ e, fxs: fixtures.filter((fx) => result(fx, e) && stepStats(result(fx, e)!).max > FRAME) }))
    .filter((s) => s.fxs.length > 0);
  const p = [
    `<p>Fastest median: ${list(wins)}. On ${code(biggest)}, the biggest scene, the spread is ${(slowestBig.m / fastestBig.m).toFixed(1)} times, from ${ms(fastestBig.m)} ms to ${ms(slowestBig.m)} ms.</p>`,
  ];
  p.push(
    spikes.length
      ? `<p>Single slow steps show as a stutter in a game. Steps longer than one frame: ${list(spikes.map((s) => `${code(s.e)} on ${list(s.fxs.map(code))}`))}. A lone slow step can also be a pause of Node's garbage collector, so a high p99 matters more than one slowest step.</p>`
      : '<p>No engine had a step longer than one frame on any scene.</p>',
  );
  return p.join('\n  ');
}

function loadChart(): string {
  const ranges = engines
    .map((e) => {
      const v = fixtures.map((fx) => result(fx, e)?.loadMs).filter((x): x is number => x !== undefined);
      return { e, lo: Math.min(...v), hi: Math.max(...v) };
    })
    .sort((a, b) => b.hi - a.hi);
  const max = niceMax(ranges[0]?.hi ?? 1);
  const X0 = 200;
  const X1 = 860;
  const x = (v: number): number => X0 + ((X1 - X0) * v) / max;
  const ROW = 32;
  const TOP = 24;
  const bottom = TOP + ROW * ranges.length;
  const g: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    g.push(`<line class="grid" x1="${x(v).toFixed(1)}" y1="${TOP - 10}" x2="${x(v).toFixed(1)}" y2="${bottom}"/>`);
    g.push(`<text class="s" x="${x(v).toFixed(1)}" y="${bottom + 20}" text-anchor="middle">${v}${i === 0 ? ' ms' : ''}</text>`);
  }
  ranges.forEach(({ e, lo, hi }, i) => {
    const cy = TOP + ROW * i + 8;
    const c = ec(e);
    g.push(`<text class="s m lbl ${c}" x="${X0 - 10}" y="${cy + 4}" text-anchor="end">${e}</text>`);
    g.push(`<line class="rng ${c}" x1="${x(lo).toFixed(1)}" y1="${cy}" x2="${x(hi).toFixed(1)}" y2="${cy}"/>`);
    g.push(`<circle class="rng-end ${c}" cx="${x(lo).toFixed(1)}" cy="${cy}" r="4"/><circle class="rng-end ${c}" cx="${x(hi).toFixed(1)}" cy="${cy}" r="4"/>`);
    g.push(`<text class="s" x="${(x(hi) + 10).toFixed(1)}" y="${cy + 4}">${lo.toFixed(0)}–${hi.toFixed(0)}</text>`);
  });
  return `<figure>
    <div class="wide"><svg viewBox="0 0 960 ${bottom + 32}" role="img" aria-label="Range of load times per engine over ${fixtures.length} processes: ${esc(
      ranges.map((r) => `${r.e} ${r.lo.toFixed(0)} to ${r.hi.toFixed(0)} ms`).join(', '),
    )}">
      ${g.join('\n      ')}
    </svg></div>
    <figcaption>Time to load and start each engine in a new Node process, shortest to longest over ${fixtures.length} processes (one per scene), longest first. Load time changes a lot between processes, so it is shown as a range.</figcaption>
  </figure>`;
}

function buildTable(): string {
  const rows = engines
    .map((e) => ({ e, r: result(biggest, e) }))
    .filter((x): x is { e: string; r: BenchResult } => !!x.r)
    .map(({ e, r }) => ({ e, build: med(r, (x) => x.buildMs), read: med(r, (x) => x.readback.median) }))
    .sort((a, b) => b.build - a.build);
  const max = rows[0]?.build ?? 1;
  return `<figure>
    <div class="scroll">
      <table class="matrix">
        <thead><tr><th>Engine</th><th class="num">build ms</th><th class="barcell"></th><th class="num">read back ms</th></tr></thead>
        <tbody>
          ${rows
            .map(
              (r) =>
                `<tr><td>${engineTag(r.e)}</td><td class="num">${fixed(r.build, 1)}</td><td class="barcell"><span class="bar ${ec(r.e)}" style="--v:${((100 * r.build) / max).toFixed(1)}%"></span></td><td class="num">${fixed(r.read)}</td></tr>`,
            )
            .join('\n          ')}
        </tbody>
        <tfoot><tr><td colspan="4">"Build": create the world and add ${bigBodies} bodies (includes making the rock shapes). "Read back": copy every position and rotation out of the engine after a step (median).</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Build and read-back time on ${code(biggest)}, slowest build first.</figcaption>
  </figure>`;
}

const CHECKS = ['same-process', 'fresh-process', 'snapshot-restore', 'insertion-order', 'golden'] as const;

function detMatrix(): string {
  const cell = (e: string, name: string): string => {
    const cs = fixtures.map((fx) => comparison(e, fx, name)).filter((c): c is Comparison => !!c);
    if (cs.length === 0) return dot('off');
    if (cs.every((c) => c.status === 'match')) return dot('on');
    if (cs.every((c) => c.status === 'skipped')) return dot('off', cs[0]?.note ?? 'skipped');
    if (cs.every((c) => c.status === 'diverged')) return dot('bad');
    return dot('part', cs.map((c, i) => `${fixtures[i]}: ${c.status}`).join(', '));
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
        <tfoot><tr><td colspan="6">${dot('on')} bit-identical on every scene · ${dot('bad')} diverged · ${dot('part')} differs between scenes (hover for detail) · ${dot(
          'off',
        )} not tested: no save and restore, or this run wrote the golden files</td></tr></tfoot>
      </table>
    </div>
    <figcaption>Result of each check over all ${fixtures.length} scenes. "golden" compares with the reference files in <code>results/golden</code>, recorded on ${list(
      [...new Set([...goldenHosts, thisHost])].map(esc),
    )}.</figcaption>
  </figure>`;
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
  const late = rows.flatMap((e) =>
    fixtures.map((fx) => ({ e, fx, c: err(e, fx) })).filter((x) => x.c?.status === 'diverged' && (x.c.firstDivergentStep ?? 0) > det.checkpointEvery),
  );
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
      ? `Most engines differed at the first fingerprint, step ${det.checkpointEvery}; later ones: ${list(late.map((l) => `${code(l.e)} on ${code(l.fx)} (step ${l.c!.firstDivergentStep})`))}.`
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
  const head = 'Fixture          Engine                 Load ms  Build ms  Median    p95     p99     max   Readback';
  const lines = fixtures.flatMap((fx) =>
    engines
      .map((e) => result(fx, e))
      .filter((r): r is BenchResult => !!r)
      .map((r) => {
        const s = stepStats(r);
        return `${fx.padEnd(17)}${r.engine.padEnd(21)}${r.loadMs.toFixed(1).padStart(8)}${med(r, (x) => x.buildMs).toFixed(2).padStart(10)}${s.median
          .toFixed(3)
          .padStart(8)}${s.p95.toFixed(3).padStart(8)}${s.p99.toFixed(3).padStart(8)}${s.max.toFixed(3).padStart(8)}${med(r, (x) => x.readback.median)
          .toFixed(3)
          .padStart(9)}${r.runsAgree ? '' : '  runs disagree'}`;
      }),
  );
  return `<details>
    <summary>Full benchmark table</summary>
    <pre>${esc([head, ...lines, '', `All times in ms. Medians over ${runs} runs; step times after ${warmup} warm-up steps.`].join('\n'))}</pre>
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
  return `  :root { ${light} }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${dark} } }
  :root[data-theme="dark"] { ${dark} }
  .lbl, code.eng { font-weight: 600; }
  .num-best { fill: var(--fg); font-weight: 800; }
  .key.med { fill: var(--muted); } .key.iqr { fill: var(--card); stroke: var(--muted); } .key.mx { stroke: var(--muted); } .key.whisk { stroke: var(--muted); } .key.p99 { stroke: var(--fg); }
${per}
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
  <p class="scope">${hostLine}, measured ${benchDate}. Generated by <code>pnpm report</code> from <a href="data/bench.json">data/bench.json</a> and <a href="data/determinism.json">data/determinism.json</a>.</p>

  <nav>
    <a href="#engines">Engine builds</a>
    <a href="#features">Feature comparison</a>
    <a href="#scenes">Test scenes</a>
    <a href="#bench-method">How the benchmark runs</a>
    <a href="#step-time">Step time by scene</a>
    <a href="#startup">Load and build time</a>
    <a href="#det-method">How the determinism checks work</a>
    <a href="#det-results">Determinism results</a>
    <a href="#order">Drift after a change of insertion order</a>
    <a href="#notes">Engine settings</a>
    <a href="#unknown">Not measured yet</a>
    <a href="#rerun">Running it again</a>
    <a href="#sources">Sources</a>
  </nav>

  <h2 id="engines">Engine builds</h2>
  <p>Some engines ship more than one build. Each build is tested as its own engine.</p>
  ${buildsTable()}

  <h2 id="features">Feature comparison</h2>
  <p>What each build offers through its JavaScript API, as this repo uses it. A missing feature may exist in the engine's C or C++ code but not in its web build.</p>
  ${featureTable()}

  <h2 id="scenes">Test scenes</h2>
  <p>Each scene stresses something different. All scenes use 60 steps per second, 4 solver iterations, and no sleeping bodies, so idle bodies cost the same in every engine.</p>
  ${scenesTable()}

  <h2 id="bench-method">How the benchmark runs</h2>
  <p>Each engine and scene pair runs in its own Node process, so one engine cannot slow down another. The scene is built and run ${runs} times, and the report shows the middle value.</p>
  <div class="flow">
    <div class="stage"><div class="when">Load</div><h3>Start the engine</h3>Load, compile and start the WebAssembly module. Once per process.</div>
    <div class="stage"><div class="when">Build</div><h3>Create the scene</h3>Make a world and add every body.</div>
    <div class="stage"><div class="when">Warm up</div><h3>${warmup} steps, not timed</h3>Lets the JavaScript compiler and the first contacts settle.</div>
    <div class="stage"><div class="when">Measure</div><h3>Time every step</h3>One step, then read back every position and rotation, timed apart.</div>
    <div class="stage"><div class="when">Check</div><h3>Hash the end state</h3>All ${runs} runs must end in the same state ("runs agree").</div>
  </div>
  <p style="margin-top:14px">"Step time" is the time of one physics step of 1/60 s. A game at 60 frames per second has 16.7 ms for everything in a frame, so physics should take only part of that. Multithreaded builds use more than one CPU core for that time.</p>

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
  ${twinsText()}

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
        <li>Run <code>pnpm determinism</code> on macOS, Linux, ARM or another CPU and read the <code>golden</code> column.</li>
        <li>This is the only test of a promise to give the same result on every machine.</li>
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
        <li>Multithreaded builds of Box3D and PhysX, and other thread counts for Jolt.</li>
        <li>Save and restore for PhysX, Ammo, Havok and Box3D (needed for rollback networking).</li>
        <li>Engines with sleeping bodies turned on, as most games use them.</li>
      </ul>
    </div>
  </div>

  <h2 id="rerun">Running it again</h2>
  <p>The benchmark and determinism commands write reports to <code>results/</code>. <code>pnpm report --update</code> copies the newest ones to <code>docs/data/</code> and rebuilds this page.</p>
  <figure>
<pre>pnpm bench --out results/bench.json     # every engine on every scene, ${runs} runs each
pnpm determinism                        # every check; exits with code 1 on a must-match failure
pnpm report --update                    # copy the results to docs/data and rebuild this page</pre>
    <figcaption>Options are listed in the README: <code>--engine</code>, <code>--fixture</code>, <code>--count</code>, <code>--seed</code>, <code>--steps</code>, <code>--runs</code>.</figcaption>
  </figure>

  ${fullTable()}

  <h2 id="sources">Sources</h2>
  <ul>
    <li><a href="data/bench.json">data/bench.json</a>: <code>pnpm bench</code>, ${engines.length} builds, ${fixtures.length} scenes, ${runs} runs, ${esc(bench.date)}</li>
    <li><a href="data/determinism.json">data/determinism.json</a>: <code>pnpm determinism</code>, ${esc(det.date)}</li>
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
