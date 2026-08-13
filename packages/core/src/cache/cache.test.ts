import { describe, expect, it } from "vitest";
import {
  CACHE_RULES_DATE,
  CACHE_RULES_VERSION,
  PROVIDER_CACHE_RULES,
  findCacheRule,
} from "./provider-cache-rules.js";
import { analyzePrefix, longestCommonPrefix } from "./prefix-analysis.js";
import {
  computeCacheAwareSavings,
  effectiveInputTokens,
} from "./net-savings.js";

/** Cheap deterministic stand-in: 4 characters per token, the usual rough ratio. */
const countTokens = (text: string) => Math.ceil(text.length / 4);

describe("provider cache rules", () => {
  it("is dated and versioned", () => {
    expect(CACHE_RULES_VERSION).toMatch(/^\d{4}\.\d{2}\.\d+$/);
    expect(CACHE_RULES_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("never carries a rule without a citation and a check date", () => {
    for (const rule of PROVIDER_CACHE_RULES) {
      expect(rule.sourceUrl).toMatch(/^https:\/\//);
      expect(rule.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(rule.minimumCacheableTokens).toBeGreaterThan(0);
      expect(rule.cacheReadMultiplier).toBeGreaterThan(0);
      expect(rule.cacheReadMultiplier).toBeLessThanOrEqual(1);
      expect(rule.cacheWriteMultiplier).toBeGreaterThanOrEqual(1);
    }
  });

  it("resolves by model prefix and returns null for unknown providers", () => {
    expect(findCacheRule("openai/gpt-4o")?.provider).toBe("OpenAI");
    expect(findCacheRule("anthropic/claude-sonnet-4")?.provider).toBe(
      "Anthropic",
    );
    expect(findCacheRule("someone-else/model-x")).toBeNull();
    expect(findCacheRule(undefined)).toBeNull();
  });
});

describe("longestCommonPrefix", () => {
  it("returns the shared head and empty when nothing is shared", () => {
    expect(longestCommonPrefix(["abcdef", "abcxyz"])).toBe("abc");
    expect(longestCommonPrefix(["abc", "xyz"])).toBe("");
    expect(longestCommonPrefix([])).toBe("");
    expect(longestCommonPrefix(["only"])).toBe("only");
  });
});

describe("analyzePrefix", () => {
  it("refuses to guess from a single sample", () => {
    const result = analyzePrefix({
      samples: ["one request"],
      model: "openai/gpt-4o",
      countTokens,
    });
    expect(result.verdict).toBe("insufficient-samples");
    expect(result.recommendation).toBe("insufficient-evidence");
  });

  it("detects a cacheable prefix above the provider minimum", () => {
    // 1024 tokens at 4 chars/token needs > 4096 identical characters.
    const stable = "S".repeat(6000);
    const result = analyzePrefix({
      samples: [`${stable}variable-a`, `${stable}variable-b`],
      model: "openai/gpt-4o",
      countTokens,
    });
    expect(result.verdict).toBe("cacheable");
    expect(result.stablePrefixTokens).toBeGreaterThanOrEqual(1024);
    expect(result.transformWouldBreakPrefix).toBe(true);
    expect(result.recommendation).toBe("preserve-prefix-and-optimize-suffix");
  });

  it("reports a prefix that is real but too small to be billed as a hit", () => {
    const result = analyzePrefix({
      samples: ["shared-head-A", "shared-head-B"],
      model: "openai/gpt-4o",
      countTokens,
    });
    expect(result.verdict).toBe("prefix-too-small");
    expect(result.recommendation).toBe("optimize-freely");
  });

  it("recommends restructuring when requests differ from the first character", () => {
    const result = analyzePrefix({
      samples: ["alpha payload", "beta payload"],
      model: "anthropic/claude-sonnet-4",
      countTokens,
    });
    expect(result.verdict).toBe("no-stable-prefix");
    expect(result.recommendation).toBe("restructure-for-caching");
  });

  it("does not claim a discount for a provider it cannot cite", () => {
    const stable = "S".repeat(6000);
    const result = analyzePrefix({
      samples: [`${stable}a`, `${stable}b`],
      model: "mystery/model",
      countTokens,
    });
    expect(result.verdict).toBe("provider-unknown");
    expect(result.rule).toBeNull();
  });
});

describe("effectiveInputTokens", () => {
  it("applies read and write multipliers", () => {
    const rule = findCacheRule("anthropic/claude-sonnet-4")!;
    // 1000 cached at 0.1 + 1000 written at 1.25 + 500 uncached = 100 + 1250 + 500
    expect(
      effectiveInputTokens({
        cachedTokens: 1000,
        cacheWriteTokens: 1000,
        uncachedTokens: 500,
        rule,
      }),
    ).toBeCloseTo(1850, 5);
  });

  it("falls back to raw addition with no rule", () => {
    expect(
      effectiveInputTokens({
        cachedTokens: 10,
        cacheWriteTokens: 20,
        uncachedTokens: 30,
        rule: null,
      }),
    ).toBe(60);
  });
});

describe("computeCacheAwareSavings", () => {
  const rule = findCacheRule("anthropic/claude-sonnet-4")!;

  it("flags the case where tokens drop but the bill rises", () => {
    // A big cached prefix, a tiny saving in the variable part, and a change that
    // rewrites the prefix. Gross looks positive; net must not.
    const result = computeCacheAwareSavings({
      baselineTotalTokens: 10_000,
      stablePrefixTokens: 9_000,
      optimizedVariableTokens: 900,
      breaksPrefix: true,
      rule,
      cacheHitRate: 0.9,
    });
    expect(result.grossTokensSaved).toBeGreaterThan(0);
    expect(result.netEffectiveTokensSaved).toBeLessThan(0);
    expect(result.cacheWouldBeDestroyed).toBe(true);
    expect(result.explanation).toContain("bill gets worse");
  });

  it("credits a change that leaves the prefix intact", () => {
    const result = computeCacheAwareSavings({
      baselineTotalTokens: 10_000,
      stablePrefixTokens: 9_000,
      optimizedVariableTokens: 400,
      breaksPrefix: false,
      rule,
      cacheHitRate: 0.9,
    });
    expect(result.netEffectiveTokensSaved).toBeCloseTo(600, 5);
    expect(result.cacheWouldBeDestroyed).toBe(false);
    expect(result.explanation).toContain("byte-identical");
  });

  it("tracks raw tokens when nothing is cacheable", () => {
    const result = computeCacheAwareSavings({
      baselineTotalTokens: 500,
      stablePrefixTokens: 0,
      optimizedVariableTokens: 400,
      breaksPrefix: false,
      rule,
    });
    expect(result.netEffectiveTokensSaved).toBe(100);
    expect(result.grossTokensSaved).toBe(100);
    expect(result.explanation).toContain("token saving is the saving");
  });

  it("clamps an out-of-range hit rate instead of producing nonsense", () => {
    const high = computeCacheAwareSavings({
      baselineTotalTokens: 10_000,
      stablePrefixTokens: 9_000,
      optimizedVariableTokens: 500,
      breaksPrefix: false,
      rule,
      cacheHitRate: 5,
    });
    expect(Number.isFinite(high.netEffectiveTokensSaved)).toBe(true);
    expect(high.baselineEffectiveTokens).toBeGreaterThan(0);
  });
});
