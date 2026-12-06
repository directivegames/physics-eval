export interface TimingStats {
  readonly count: number;
  readonly mean: number;
  readonly median: number;
  readonly p95: number;
  readonly p99: number;
  readonly min: number;
  readonly max: number;
  readonly total: number;
}

/** Summarise samples in milliseconds. */
export function summarize(samples: ArrayLike<number>): TimingStats {
  const sorted = Float64Array.from(samples).sort();
  const count = sorted.length;
  if (count === 0) return { count: 0, mean: 0, median: 0, p95: 0, p99: 0, min: 0, max: 0, total: 0 };
  let total = 0;
  for (const v of sorted) total += v;
  const at = (q: number): number => sorted[Math.min(count - 1, Math.floor(q * count))] as number;
  return {
    count,
    mean: total / count,
    median: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    min: sorted[0] as number,
    max: sorted[count - 1] as number,
    total,
  };
}

export function median(values: readonly number[]): number {
  return summarize(values).median;
}
