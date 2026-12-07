/**
 * pnpm determinism [--engine all] [--fixture all] [--count N] [--steps N] [--every 30] [--budget 180] [--machine name] [--update-golden]
 *
 * For each engine x fixture pair:
 * - in a child process: reference run + same-process, snapshot-restore and insertion-order checks;
 * - in a second child process: the reference run again, compared as `fresh-process`;
 * - against `results/golden/<engine>/<fixture>.json`: `golden`, which is the cross-platform check
 *   when the golden file was recorded on another OS, CPU or JS runtime.
 * `--update-golden` rewrites the golden files from this host instead of comparing.
 * Exits 1 when an engine that claims cross-platform determinism diverges anywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FixtureParams } from '../core/fixture.ts';
import { maxPositionError } from '../core/hash.ts';
import { TRANSFORM_STRIDE } from '../core/types.ts';
import { resolveEngineKeys } from '../engines/registry.ts';
import { resolveFixtureIds } from '../fixtures/index.ts';
import { ChildFailure, hostInfo, machineId, parseArgs, REPO_ROOT, runInChildWithRetry, type HostInfo, type RunFailure } from '../node/spawn.ts';
import { compareTraces, type Comparison, type DeterminismOptions, type DeterminismResult } from './determinism.ts';

interface Golden {
  readonly engine: string;
  readonly engineVersion: string;
  readonly fixture: string;
  readonly params: FixtureParams;
  readonly steps: number;
  readonly host: HostInfo;
  readonly trace: DeterminismResult['trace'];
  readonly finalTransforms: number[];
}

const args = parseArgs(process.argv.slice(2));
const engines = resolveEngineKeys(args.get('engine') ?? 'all');
const fixtures = resolveFixtureIds(args.get('fixture') ?? 'all');
const params: Partial<FixtureParams> = {
  ...(args.has('count') ? { count: Number(args.get('count')) } : {}),
  ...(args.has('seed') ? { seed: Number(args.get('seed')) } : {}),
};
const steps = args.has('steps') ? Number(args.get('steps')) : undefined;
const checkpointEvery = Number(args.get('every') ?? 30);
const updateGolden = args.has('update-golden');
/** Seconds one run may take; slower engine and scene pairs are reported as too slow, not compared. */
const budgetSeconds = Number(args.get('budget') ?? 180);
const host = hostInfo();

const rows: { result: DeterminismResult; comparisons: Comparison[] }[] = [];
let failed = false;
/** Pairs whose child failed twice, such as an engine that runs out of memory on a big scene. */
const failures: RunFailure[] = [];
const reasonOf = (err: unknown): string => (err instanceof ChildFailure ? err.reason : String(err));

for (const fixture of fixtures) {
  for (const engine of engines) {
    process.stderr.write(`determinism ${engine} on ${fixture} ...\n`);
    const options: DeterminismOptions = { engine, fixture, params, checkpointEvery, budgetSeconds, ...(steps ? { steps } : {}) };
    let result: DeterminismResult;
    try {
      result = await runInChildWithRetry<DeterminismResult>({ kind: 'determinism', options });
    } catch (err) {
      failures.push({ engine, fixture, reason: reasonOf(err) });
      process.stderr.write(`  FAILED: ${reasonOf(err)}\n`);
      continue;
    }
    if (result.tooSlow) {
      process.stderr.write(`  ${result.tooSlow}\n`);
      const skipped = (name: string): Comparison => ({ name, status: 'skipped', note: result.tooSlow });
      rows.push({ result, comparisons: [...result.comparisons, skipped('fresh-process'), skipped('golden')] });
      continue;
    }
    const fresh = await runInChildWithRetry<DeterminismResult>({ kind: 'determinism', options: { ...options, traceOnly: true } }).catch(
      (err: unknown) => reasonOf(err),
    );
    const comparisons = [
      ...result.comparisons,
      typeof fresh === 'string'
        ? { name: 'fresh-process', status: 'skipped' as const, note: `failed: ${fresh}` }
        : fresh.tooSlow
          ? { name: 'fresh-process', status: 'skipped' as const, note: fresh.tooSlow }
          : withError(compareTraces('fresh-process', result.trace, fresh.trace), result, fresh.finalTransforms),
      golden(result),
    ];
    rows.push({ result, comparisons });
    const mustMatch = new Set(['same-process', 'fresh-process', 'snapshot-restore', ...(result.crossPlatformDeterministic ? ['golden'] : [])]);
    if (comparisons.some((c) => mustMatch.has(c.name) && c.status === 'diverged')) failed = true;
  }
}

process.stdout.write(`\n${toMarkdown()}\n`);
const out = path.join(REPO_ROOT, 'results', `determinism-${host.platform}-${host.arch}.md`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, toMarkdown());
// The same results without traces, for the report page (pnpm report).
const summary = rows.map(({ result, comparisons }) => ({
  engine: result.engine,
  engineVersion: result.engineVersion,
  crossPlatformDeterministic: result.crossPlatformDeterministic,
  fixture: result.fixture,
  params: result.params,
  steps: result.steps,
  comparisons,
}));
fs.writeFileSync(
  out.replace(/\.md$/, '.json'),
  JSON.stringify({ machine: machineId(host, args.get('machine')), host, date: new Date().toISOString(), checkpointEvery, rows: summary, failures }, null, 2),
);
process.stdout.write(`Wrote ${path.relative(REPO_ROOT, out)} and .json\n`);
process.exit(failed ? 1 : 0);

function withError(comparison: Comparison, reference: DeterminismResult, other: readonly number[]): Comparison {
  if (comparison.status !== 'diverged') return comparison;
  return {
    ...comparison,
    finalPositionError: maxPositionError(Float32Array.from(reference.finalTransforms), Float32Array.from(other), TRANSFORM_STRIDE),
  };
}

function golden(result: DeterminismResult): Comparison {
  const file = path.join(
    REPO_ROOT,
    'results',
    'golden',
    result.engine.replace('/', '-'),
    `${result.fixture}-c${result.params.count}-s${result.params.seed}-n${result.steps}.json`,
  );
  if (updateGolden || !fs.existsSync(file)) {
    const data: Golden = {
      engine: result.engine,
      engineVersion: result.engineVersion,
      fixture: result.fixture,
      params: result.params,
      steps: result.steps,
      host,
      trace: result.trace,
      finalTransforms: result.finalTransforms,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(data)}\n`);
    return { name: 'golden', status: 'skipped', note: 'recorded on this host' };
  }
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8')) as Golden;
  const where = `${recorded.host.platform}/${recorded.host.arch}, ${recorded.host.runtime}, ${recorded.engine} ${recorded.engineVersion}`;
  const comparison = withError(compareTraces('golden', recorded.trace, result.trace), result, recorded.finalTransforms);
  return { ...comparison, note: `vs ${where}` };
}

function toMarkdown(): string {
  const names = ['same-process', 'fresh-process', 'snapshot-restore', 'insertion-order', 'golden'];
  const cell = (c: Comparison | undefined): string => {
    if (!c) return '';
    if (c.status === 'match') return 'match';
    if (c.status === 'skipped') return `skipped${c.note ? ` (${c.note})` : ''}`;
    const error = c.finalPositionError === undefined ? '' : `, ${c.finalPositionError.toExponential(2)} m`;
    return `**diverged** @${c.firstDivergentStep}${error}`;
  };
  const lines = [
    `Host: ${host.cpu}, ${host.platform}/${host.arch}, ${host.runtime}. State hashed every ${checkpointEvery} steps.`,
    '',
    `| Fixture | Engine | Claims cross-platform | ${names.join(' | ')} |`,
    `|---|---|:-:|${names.map(() => '---').join('|')}|`,
  ];
  for (const { result, comparisons } of rows) {
    const cells = names.map((n) => cell(comparisons.find((c) => c.name === n)));
    lines.push(`| ${result.fixture} | ${result.engine} | ${result.crossPlatformDeterministic ? 'yes' : 'no'} | ${cells.join(' | ')} |`);
  }
  for (const f of failures) lines.push(`| ${f.fixture} | ${f.engine} | | failed: ${f.reason} | | | | |`);
  return `${lines.join('\n')}\n`;
}
