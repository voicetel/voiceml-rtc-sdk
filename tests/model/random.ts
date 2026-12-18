// A tiny seeded PRNG so the model runs are deterministic: one seed generates
// the same sequences on every machine and every CI run, and a failure names
// the seed and step that produced it.

/** A deterministic PRNG: returns floats in [0, 1). */
export type Rng = () => number;

/** mulberry32: small, fast, and good enough to shuffle an action space. */
export function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A whole number in [min, max], each as likely. */
export function int(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

/** One entry of the array, each as likely. */
export function pick<T>(rng: Rng, entries: readonly T[]): T {
  return entries[int(rng, 0, entries.length - 1)];
}

/** True with the given probability. */
export function chance(rng: Rng, probability: number): boolean {
  return rng() < probability;
}
