import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RESULT_PREFIX = '@@RESULT ';

export interface Task {
  readonly kind: 'bench' | 'determinism';
  readonly options: unknown;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');

/** A child process that ended without a result. `reason` is a short cause for the report. */
export class ChildFailure extends Error {
  readonly reason: string;

  constructor(
    message: string,
    reason: string,
  ) {
    super(message);
    this.reason = reason;
  }
}

/** An engine and scene pair whose child process failed, kept in the results for the report. */
export interface RunFailure {
  readonly engine: string;
  readonly fixture: string;
  readonly reason: string;
}

/** A short cause read from what a failed child wrote. */
function failureReason(code: number | null, output: string): string {
  if (/heap out of memory|invalid table size|invalid array length/i.test(output)) return 'ran out of JavaScript memory';
  if (/memory access out of bounds/i.test(output)) return 'WASM memory access out of bounds';
  const error = output.split(/\r?\n/).find((l) => /^\w*Error\b/.test(l.trim()));
  return error ? error.trim().slice(0, 160) : `exit code ${code}`;
}

/** Run a task in a fresh Node process and return its result. */
export function runInChild<T>(task: Task): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(here, 'child.ts'), JSON.stringify(task)], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk).slice(-16384);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith(RESULT_PREFIX));
      if (code !== 0 || !line) {
        reject(new ChildFailure(`Child task failed (exit ${code}): ${JSON.stringify(task)}\n${stdout}`, failureReason(code, `${stdout}\n${stderr}`)));
        return;
      }
      resolve(JSON.parse(line.slice(RESULT_PREFIX.length)) as T);
    });
  });
}

/**
 * Run a task in a child and try once more if the child fails, since a rare crash in an engine
 * (threaded WASM builds) should not cost the whole pair. Throws a `ChildFailure` if both tries fail.
 */
export async function runInChildWithRetry<T>(task: Task): Promise<T> {
  try {
    return await runInChild<T>(task);
  } catch (err) {
    process.stderr.write(`  child failed (${err instanceof ChildFailure ? err.reason : String(err)}), trying once more\n`);
    return runInChild<T>(task);
  }
}

export interface HostInfo {
  readonly platform: string;
  readonly arch: string;
  readonly cpu: string;
  readonly cores: number;
  readonly runtime: string;
}

export function hostInfo(): HostInfo {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    cpu: cpus[0]?.model.trim() ?? 'unknown',
    cores: cpus.length,
    runtime: `node ${process.version}`,
  };
}

/**
 * A short, stable name for a machine, from its CPU model and OS: `12th-gen-intel-core-i9-12900h-win32`.
 * Results are filed under it, so runs from several machines can sit side by side in the report.
 * `--machine <name>` replaces it (for example when two machines have the same CPU).
 */
export function machineId(host: HostInfo, override?: string): string {
  const slug = (s: string): string =>
    s
      .toLowerCase()
      .replace(/\((r|tm)\)/g, '')
      .replace(/@.*$/, '')
      .replace(/\b(cpu|processor)\b/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  return override ? slug(override) : `${slug(host.cpu)}-${host.platform}`;
}

/** Minimal `--name value` / `--flag` parser. */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) continue;
    const [name, inline] = arg.slice(2).split('=', 2) as [string, string | undefined];
    const next = argv[i + 1];
    if (inline !== undefined) args.set(name, inline);
    else if (next !== undefined && !next.startsWith('--')) args.set(name, next), i++;
    else args.set(name, 'true');
  }
  return args;
}
