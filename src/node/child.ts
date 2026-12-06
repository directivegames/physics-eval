/**
 * Child-process entry. Each engine runs in its own process so heaps, JIT state and GC pressure from
 * one engine never touch another, and so load times are cold. Reads a task from argv, prints the
 * result as one `@@RESULT <json>` line.
 */
import { runBenchmark, type BenchOptions } from '../bench/benchmark.ts';
import { runDeterminism, type DeterminismOptions } from '../determinism/determinism.ts';
import { RESULT_PREFIX, type Task } from './spawn.ts';

async function main(): Promise<void> {
  const task = JSON.parse(process.argv[2] ?? '{}') as Task;
  let result: unknown;
  if (task.kind === 'bench') result = await runBenchmark(task.options as BenchOptions);
  else if (task.kind === 'determinism') result = await runDeterminism(task.options as DeterminismOptions);
  else throw new Error(`Unknown task ${JSON.stringify(task)}`);
  // Exit once the line is flushed: thread pools (Jolt and Box3D multithreaded builds) keep the
  // process alive otherwise.
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(result)}\n`, () => process.exit(0));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
