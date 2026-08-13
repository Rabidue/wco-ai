/**
 * Prefix stability analysis.
 *
 * The question this answers is not "can this payload be made smaller" but
 * "where does this request stop being identical to the last one". Everything
 * before that boundary is a caching opportunity and must be left alone.
 * Everything after it is where a transformation can pay for itself.
 *
 * Two or more sample requests are required. With a single request there is no
 * evidence of what is stable, and this module refuses to invent it.
 */
import {
  findCacheRule,
  type ProviderCacheRule,
} from "./provider-cache-rules.js";

export interface PrefixAnalysisInput {
  /** Two or more request bodies, most recent last. Order does not matter. */
  samples: readonly string[];
  model?: string;
  /** Token counter. Injected so this module never imports a tokenizer. */
  countTokens: (text: string) => number;
}

export type CacheVerdict =
  /** A stable prefix exists and clears the provider's minimum. */
  | "cacheable"
  /** A stable prefix exists but is too small to be billed as a cache hit. */
  | "prefix-too-small"
  /** Requests share no meaningful prefix, so caching cannot engage. */
  | "no-stable-prefix"
  /** Only one sample was supplied, so stability is unknown. */
  | "insufficient-samples"
  /** The provider's caching behaviour is not in the rules file. */
  | "provider-unknown";

export interface PrefixAnalysis {
  verdict: CacheVerdict;
  /** Characters shared by every sample, from the start. */
  stablePrefixCharacters: number;
  /** Token count of the shared prefix, when a counter was supplied. */
  stablePrefixTokens: number;
  /** Share of the smallest sample that is stable, 0..1. */
  stableRatio: number;
  /** The provider rule applied, when one was found. */
  rule: ProviderCacheRule | null;
  /**
   * True when a transformation would rewrite bytes inside the stable prefix.
   * When this is true, optimizing the prefix trades a large, certain cache
   * discount for a small, uncertain token reduction.
   */
  transformWouldBreakPrefix: boolean;
  /** Plain-language explanation, safe to show a user verbatim. */
  explanation: string;
  /** What WCO recommends doing about caching, before any adapter is chosen. */
  recommendation:
    | "preserve-prefix-and-optimize-suffix"
    | "optimize-freely"
    | "restructure-for-caching"
    | "insufficient-evidence";
}

/** Longest common prefix across all samples, in characters. */
export function longestCommonPrefix(samples: readonly string[]): string {
  if (samples.length === 0) return "";
  const firstSample = samples[0] ?? "";
  if (samples.length === 1) return firstSample;
  let prefix = firstSample;
  for (let i = 1; i < samples.length; i += 1) {
    const candidate = samples[i] ?? "";
    let end = 0;
    const max = Math.min(prefix.length, candidate.length);
    while (end < max && prefix.charCodeAt(end) === candidate.charCodeAt(end))
      end += 1;
    prefix = prefix.slice(0, end);
    if (prefix.length === 0) break;
  }
  return prefix;
}

export function analyzePrefix(input: PrefixAnalysisInput): PrefixAnalysis {
  const { samples, model, countTokens } = input;
  const rule = findCacheRule(model);

  if (samples.length < 2) {
    return {
      verdict: "insufficient-samples",
      stablePrefixCharacters: 0,
      stablePrefixTokens: 0,
      stableRatio: 0,
      rule,
      transformWouldBreakPrefix: false,
      explanation:
        "Cache impact cannot be assessed from a single request. Supply at least two consecutive requests from the same workload so WCO can see which part does not change.",
      recommendation: "insufficient-evidence",
    };
  }

  const prefix = longestCommonPrefix(samples);
  const prefixTokens = prefix.length > 0 ? countTokens(prefix) : 0;
  const smallest = samples.reduce(
    (min, s) => Math.min(min, s.length),
    Number.POSITIVE_INFINITY,
  );
  const stableRatio =
    smallest > 0 && Number.isFinite(smallest) ? prefix.length / smallest : 0;

  if (!rule) {
    return {
      verdict: "provider-unknown",
      stablePrefixCharacters: prefix.length,
      stablePrefixTokens: prefixTokens,
      stableRatio,
      rule: null,
      transformWouldBreakPrefix: prefix.length > 0,
      explanation:
        prefix.length > 0
          ? `These requests share a ${prefixTokens}-token prefix, but WCO has no dated caching rule for this model, so it will not claim a cache discount it cannot cite. Treat the shared prefix as potentially cacheable and avoid rewriting it.`
          : "These requests share no common prefix, and WCO has no dated caching rule for this model.",
      recommendation:
        prefix.length > 0
          ? "preserve-prefix-and-optimize-suffix"
          : "optimize-freely",
    };
  }

  if (prefix.length === 0) {
    return {
      verdict: "no-stable-prefix",
      stablePrefixCharacters: 0,
      stablePrefixTokens: 0,
      stableRatio: 0,
      rule,
      transformWouldBreakPrefix: false,
      explanation: `These requests differ from the very first character, so ${rule.label} cannot engage at all. Every call is billed as a full uncached prompt. Moving the stable instructions and tool definitions to the front would make caching possible and is likely worth more than any reformatting.`,
      recommendation: "restructure-for-caching",
    };
  }

  if (prefixTokens < rule.minimumCacheableTokens) {
    return {
      verdict: "prefix-too-small",
      stablePrefixCharacters: prefix.length,
      stablePrefixTokens: prefixTokens,
      stableRatio,
      rule,
      transformWouldBreakPrefix: false,
      explanation: `The shared prefix is ${prefixTokens} tokens, below the ${rule.minimumCacheableTokens}-token minimum ${rule.label} needs before a cache hit is billed. Caching is not currently paying for anything here, so the payload can be optimized without protecting the prefix.`,
      recommendation: "optimize-freely",
    };
  }

  const readPct = Math.round((1 - rule.cacheReadMultiplier) * 100);
  return {
    verdict: "cacheable",
    stablePrefixCharacters: prefix.length,
    stablePrefixTokens: prefixTokens,
    stableRatio,
    rule,
    transformWouldBreakPrefix: true,
    explanation: `${prefixTokens} tokens at the front of every request are identical, which clears the ${rule.minimumCacheableTokens}-token minimum for ${rule.label}. Those tokens are already discounted by roughly ${readPct}% on a cache read, so rewriting them would forfeit a certain discount for an uncertain one. Leave the prefix byte-identical and optimize only the variable part after it.`,
    recommendation: "preserve-prefix-and-optimize-suffix",
  };
}
