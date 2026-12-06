/**
 * Hash the exact bit patterns of float state. Two runs are bit-exact deterministic only when the
 * hashes match; `maxPositionError` measures how far they drifted when they do not.
 */

/** 53-bit hash (cyrb53 variant) over the 32-bit words of `data`, returned as 14 hex digits. */
export function hashFloats(data: Float32Array, seed = 0): string {
  const words = new Uint32Array(data.buffer, data.byteOffset, data.length);
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as number;
    h1 = Math.imul(h1 ^ w, 2654435761);
    h2 = Math.imul(h2 ^ w, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return value.toString(16).padStart(14, '0');
}

/** Largest distance between matching body positions in two transform buffers. */
export function maxPositionError(a: Float32Array, b: Float32Array, stride: number): number {
  let max = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i + 2 < n; i += stride) {
    const dx = (a[i] as number) - (b[i] as number);
    const dy = (a[i + 1] as number) - (b[i + 1] as number);
    const dz = (a[i + 2] as number) - (b[i + 2] as number);
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > max || Number.isNaN(d)) max = Number.isNaN(d) ? Infinity : d;
  }
  return max;
}
