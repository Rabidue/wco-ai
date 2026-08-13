/**
 * Integration tests for the cache veto inside the real router.
 *
 * These do not test the cache helpers in isolation — `cache.test.ts` does that.
 * These drive `optimize()` and assert that a decision which would have
 * transformed the payload is overridden when transforming would forfeit a
 * provider cache discount.
 */
import { describe, expect, it } from "vitest";
import { optimize } from "../router.js";

/** A wide, uniform table: the shape Auto normally transforms happily. */
function uniformRows(count: number, tag: string) {
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    sku: `SKU-${tag}-${i}`,
    name: `Item number ${i} with a reasonably long descriptive name`,
    category: "hardware",
    price: 100 + i,
    inStock: i % 2 === 0,
  }));
}

describe("router cache integration", () => {
  it("attaches no cache verdict when no prior requests are supplied", async () => {
    const result = await optimize(uniformRows(40, "a"), {
      model: "openai/gpt-4o",
    });
    expect(result.cache).toBeUndefined();
  });

  it("reports insufficient evidence rather than guessing from one prior", async () => {
    const payload = uniformRows(40, "a");
    // A single prior that is identical to the current request still yields a
    // 2-sample comparison, which is the minimum. Use a prior that shares nothing
    // to prove the verdict is computed, not assumed.
    const result = await optimize(payload, {
      model: "openai/gpt-4o",
      priorRequests: ["completely unrelated request body"],
    });
    expect(result.cache).toBeDefined();
    expect(result.cache?.verdict).toBe("no-stable-prefix");
    expect(result.cache?.preserveCache).toBe(false);
  });

  /**
   * A large cacheable prefix is NOT by itself a reason to refuse to optimize.
   *
   * An earlier version of this test asserted that it was, and it passed only
   * because of two arithmetic errors: the optimized size was reconstructed as
   * `oldPrefix + variable` (adding back a prefix that no longer exists in the
   * output), and every post-transform call was assumed to pay a full cache write
   * forever. A deterministic transform of a stable payload produces a stable
   * output, which re-caches at its new smaller size. Verified directly: the CSV
   * encodings of two consecutive requests here share a 35,738-character prefix
   * and re-qualify as cacheable.
   *
   * So the correct behaviour is to recognise the prefix, note it, and still take
   * the saving.
   */
  it("optimizes despite a large cacheable prefix when the optimized form re-caches", async () => {
    const stableHead = uniformRows(400, "stable");
    const current = [
      ...stableHead,
      {
        id: 9001,
        sku: "SKU-TAIL-1",
        name: "tail",
        category: "x",
        price: 1,
        inStock: true,
      },
    ];
    const prior = [
      ...stableHead,
      {
        id: 9002,
        sku: "SKU-TAIL-2",
        name: "tail",
        category: "x",
        price: 2,
        inStock: false,
      },
    ];

    const priorSerialized = JSON.stringify(prior);

    const result = await optimize(current, {
      model: "anthropic/claude-sonnet-4",
      priorRequests: [priorSerialized],
      cacheHitRate: 0.9,
    });

    expect(result.cache).toBeDefined();
    expect(result.cache?.verdict).toBe("cacheable");
    expect(result.cache?.stablePrefixTokens).toBeGreaterThanOrEqual(1024);

    // The saving is real, so it must be taken rather than refused.
    expect(result.cache?.cacheWouldBeDestroyed).toBe(false);
    expect(result.cache?.preserveCache).toBe(false);
    expect(result.bypassed).toBe(false);
    expect(result.cache?.netEffectiveTokensSaved ?? 0).toBeGreaterThan(0);
    // And the advice must still tell the user the prefix is worth protecting.
    expect(result.cache?.recommendation).toBe(
      "preserve-prefix-and-optimize-suffix",
    );
  });

  /**
   * The genuine preserve-cache case: the cache arithmetic must veto a winner when
   * gross tokens fall but effective tokens rise. This is asserted at the
   * arithmetic layer because it depends on the write premium and hit rate rather
   * than on any particular adapter's behaviour.
   */
  it("flags the case where gross tokens fall but the bill rises", async () => {
    const { computeCacheAwareSavings } = await import("./net-savings.js");
    const { findCacheRule } = await import("./provider-cache-rules.js");
    const rule = findCacheRule("anthropic/claude-sonnet-4");

    // A churning payload: the optimized form does NOT re-cache, so every call
    // pays Anthropic's 1.25x write premium on the full payload.
    const savings = computeCacheAwareSavings({
      baselineTotalTokens: 15232,
      stablePrefixTokens: 15205,
      optimizedVariableTokens: 0,
      optimizedTotalTokens: 15205,
      breaksPrefix: true,
      optimizedPrefixAlsoStable: false,
      rule,
      cacheHitRate: 0.9,
    });

    expect(savings.grossTokensSaved).toBeGreaterThan(0);
    expect(savings.netEffectiveTokensSaved).toBeLessThan(0);
    expect(savings.cacheWouldBeDestroyed).toBe(true);
    expect(savings.explanation).toMatch(/bill gets worse/i);
  });

  it("does not charge a permanent write premium when the optimized form re-caches", async () => {
    const { computeCacheAwareSavings } = await import("./net-savings.js");
    const { findCacheRule } = await import("./provider-cache-rules.js");
    const rule = findCacheRule("openai/gpt-4o");

    const churning = computeCacheAwareSavings({
      baselineTotalTokens: 15232,
      stablePrefixTokens: 15205,
      optimizedVariableTokens: 0,
      optimizedTotalTokens: 15205,
      breaksPrefix: true,
      optimizedPrefixAlsoStable: false,
      rule,
    });
    const recaching = computeCacheAwareSavings({
      baselineTotalTokens: 15232,
      stablePrefixTokens: 15205,
      optimizedVariableTokens: 0,
      optimizedTotalTokens: 15205,
      breaksPrefix: true,
      optimizedPrefixAlsoStable: true,
      rule,
    });

    // Same gross figure, materially different honest answer.
    expect(churning.grossTokensSaved).toBe(recaching.grossTokensSaved);
    expect(churning.cacheWouldBeDestroyed).toBe(true);
    expect(recaching.cacheWouldBeDestroyed).toBe(false);
    expect(recaching.netEffectiveTokensSaved).toBeGreaterThan(
      churning.netEffectiveTokensSaved,
    );
  });
  it("carries the cache rules version so a verdict can be audited later", async () => {
    const result = await optimize(uniformRows(40, "a"), {
      model: "openai/gpt-4o",
      priorRequests: ["unrelated"],
    });
    expect(result.cache?.rulesVersion).toMatch(/^\d{4}\.\d{2}\.\d+$/);
  });

  it("still transforms freely when the shared prefix is too small to be billed", async () => {
    const current = uniformRows(60, "a");
    const prior = uniformRows(60, "b");
    const result = await optimize(current, {
      model: "openai/gpt-4o",
      priorRequests: [JSON.stringify(prior)],
    });
    expect(result.cache?.preserveCache).toBe(false);
    // The payload is a clean uniform table, so something should still win.
    expect(
      result.cache?.verdict === "prefix-too-small" ||
        result.cache?.verdict === "no-stable-prefix",
    ).toBe(true);
  });

  /**
   * The cache gate runs only after a winning candidate exists.
   *
   * This is deliberate rather than an oversight. The verdict describes what a
   * transformation *would* cost a cacheable prefix, so when nothing beat the
   * baseline there is no transformation to warn about and the payload is already
   * being returned unchanged. Asserted here so the absence is a documented
   * contract instead of a surprise for anyone reading `result.cache`.
   */
  it("omits the cache verdict when no candidate beat the baseline", async () => {
    const tiny = [{ id: 1, name: "a" }];
    const head = "You are a careful assistant. ".repeat(200);
    const priorOne = JSON.stringify({
      system: head,
      messages: [{ role: "user", content: "first" }],
    });
    const priorTwo = JSON.stringify({
      system: head,
      messages: [{ role: "user", content: "second" }],
    });
    const result = await optimize(tiny, {
      model: "openai/gpt-4o",
      priorRequests: [priorOne, priorTwo],
    });
    expect(result.bypassed).toBe(true);
    expect(result.cache).toBeUndefined();
  });
});
