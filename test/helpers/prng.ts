// A seeded pseudo-random generator (mulberry32) for property tests. The same seed always gives the same sequence,
// so a failing run can be replayed from the seed it prints.
export type Rand = {
  next: () => number
  int: (n: number) => number
  pick: <T>(xs: readonly T[]) => T
}

export function prng(seed: number): Rand {
  let a = seed >>> 0
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (xs) => xs[Math.floor(next() * xs.length)] as (typeof xs)[number],
  }
}
