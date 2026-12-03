import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createRng, deriveSeed, mulberry32 } from "../../src/generator/rng.ts";

describe("mulberry32", () => {
  it("gives the same sequence for the same seed and a different one for another seed", () => {
    const take = (seed: number) => Array.from({ length: 5 }, mulberry32(seed));
    expect(take(42)).toEqual(take(42));
    expect(take(42)).not.toEqual(take(43));
  });

  it("stays in [0, 1)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffffffff }), (seed) => {
        const next = mulberry32(seed);
        for (let k = 0; k < 50; k++) {
          const x = next();
          if (x < 0 || x >= 1) return false;
        }
        return true;
      }),
    );
  });
});

describe("deriveSeed", () => {
  it("is deterministic and separates nearby inputs", () => {
    expect(deriveSeed(42, 10, 1)).toBe(deriveSeed(42, 10, 1));
    const seeds = new Set(Array.from({ length: 1000 }, (_, i) => deriveSeed(42, 10, i)));
    expect(seeds.size).toBe(1000);
  });
});

describe("createRng", () => {
  it("int() stays within its inclusive bounds", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffffffff }), fc.integer({ min: -50, max: 50 }), fc.integer({ min: 0, max: 100 }), (seed, min, span) => {
        const rng = createRng(seed);
        for (let k = 0; k < 20; k++) {
          const x = rng.int(min, min + span);
          if (!Number.isInteger(x) || x < min || x > min + span) return false;
        }
        return true;
      }),
    );
  });

  it("shuffle() returns a permutation and leaves the input alone", () => {
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const out = createRng(7).shuffle(input);
    expect(input).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...out].sort((a, b) => a - b)).toEqual(input);
  });

  it("weighted() follows its weights", () => {
    const rng = createRng(1);
    let heads = 0;
    for (let k = 0; k < 10_000; k++) if (rng.weighted([["h", 3], ["t", 1]] as const) === "h") heads++;
    expect(heads / 10_000).toBeGreaterThan(0.72);
    expect(heads / 10_000).toBeLessThan(0.78);
  });

  it("rejects impossible picks", () => {
    expect(() => createRng(1).pick([])).toThrow();
    expect(() => createRng(1).weighted([["x", 0]])).toThrow();
  });
});
