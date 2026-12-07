/**
 * pnpm bench [--engine rapier,jolt|all] [--fixture pile,pyramid|all] [--count N] [--seed N]
 *            [--runs 3] [--warmup 60] [--steps N] [--budget 180] [--machine name] [--out results/bench.json]
 *
 * Runs every engine x fixture pair in its own Node process and writes JSON and Markdown reports.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FixtureParams } from '../core/fixture.ts';
import { median } from '../core/stats.ts';
import { resolveEngineKeys } from '../engines/registry.ts';
import { resolveFixtureIds } from '../fixtures/index.ts';
import { ChildFailure, hostInfo, machineId, parseArgs, REPO_ROOT, runInChildWithRetry, type RunFailure } from '../node/spawn.ts';
import type { BenchOptions, BenchResult } from './benchmark.ts';

const args = parseArgs(process.argv.slice(2));
const engines = resolveEngineKeys(args.get('engine') ?? 'all');
const fixtures = resolveFixtureIds(args.get('fixture') ?? 'all');
const params: Partial<FixtureParams> = {
  ...(args.has('count') ? { count: Number(args.get('count')) } : {}),
  ...(args.has('seed') ? { seed: Number(args.get('seed')) } : {}),
};
const runs = Number(args.get('runs') ?? 3);
const warmup = Number(args.get('warmup') ?? 60);
const steps = args.has('steps') ? Number(args.get('steps')) : undefined;
/** Seconds one run may take before the engine counts as too slow for the scene. */
const budgetSeconds = Number(args.get('budget') ?? 180);

const results: BenchResult[] = [];
/** Pairs whose child failed twice, such as an engine that runs out of memory on a big scene. */
const failures: RunFailure[] = [];
for (const fixture of fixtures) {
  for (const engine of engines) {
    process.stderr.write(`bench ${engine} on ${fixture} ... `);
    const options: BenchOptions = { engine, fixture, params, runs, warmup, budgetSeconds, ...(steps ? { steps } : {}) };
    try {
      const result = await runInChildWithRetry<BenchResult>({ kind: 'bench', options });
      results.push(result);
      process.stderr.write(
        result.tooSlow
          ? `too slow: step ${result.tooSlow.step} after ${result.tooSlow.budgetSeconds} s (${result.tooSlow.msPerStep.toFixed(0)} ms/step)\n`
          : `${median(result.runs.map((r) => r.step.median)).toFixed(3)} ms/step\n`,
      );
    } catch (err) {
      const reason = err instanceof ChildFailure ? err.reason : String(err);
      failures.push({ engine, fixture, reason });
      process.stderr.write(`FAILED: ${reason}\n`);
    }
  }
}

const host = hostInfo();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = path.resolve(REPO_ROOT, args.get('out') ?? `results/bench-${host.platform}-${host.arch}-${stamp}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
const machine = machineId(host, args.get('machine'));
fs.writeFileSync(out, JSON.stringify({ machine, host, date: new Date().toISOString(), results, failures }, null, 2));
const markdown = toMarkdown(results, host);
fs.writeFileSync(out.replace(/\.json$/, '.md'), markdown);
process.stdout.write(`\n${markdown}\nWrote ${path.relative(REPO_ROOT, out)} and .md\n`);

function toMarkdown(rows: readonly BenchResult[], h: ReturnType<typeof hostInfo>): string {
  const ms = (v: number): string => v.toFixed(3);
  const lines = [
    `Host: ${h.cpu} (${h.cores} threads), ${h.platform}/${h.arch}, ${h.runtime}. Medians over ${runs} runs; step times after ${warmup} warm-up steps.`,
    '',
    '| Fixture | Engine | Version | Bodies | Load ms | Build ms | Step median | p95 | p99 | max | Readback | Runs agree |',
    '|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|:-:|',
  ];
  for (const r of rows) {
    if (r.tooSlow) {
      lines.push(`| ${r.fixture} | ${r.engine} | ${r.engineVersion} | ${r.bodies} | ${ms(r.loadMs)} | too slow: step ${r.tooSlow.step} after ${r.tooSlow.budgetSeconds} s | | | | | | |`);
      continue;
    }
    const m = (pick: (run: BenchResult['runs'][number]) => number): string => ms(median(r.runs.map(pick)));
    lines.push(
      `| ${r.fixture} | ${r.engine} | ${r.engineVersion} | ${r.bodies} | ${ms(r.loadMs)} | ${m((x) => x.buildMs)} | ` +
        `${m((x) => x.step.median)} | ${m((x) => x.step.p95)} | ${m((x) => x.step.p99)} | ${m((x) => x.step.max)} | ` +
        `${m((x) => x.readback.median)} | ${r.runsAgree ? 'yes' : '**no**'} |`,
    );
  }
  for (const f of failures) lines.push(`| ${f.fixture} | ${f.engine} | | | | failed: ${f.reason} | | | | | | |`);
  return `${lines.join('\n')}\n`;
}
