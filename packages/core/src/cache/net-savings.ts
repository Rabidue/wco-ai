/**
 * Cache-aware net savings.
 *
 * A tokens-saved figure is not a savings figure. Three things sit between them:
 *
 *  1. The instruction overhead of explaining a non-obvious format to the model,
 *     which the engine already subtracts.
 *  2. Cache reads, which make the *unchanged* baseline far cheaper than its raw
 *     token count suggests.
 *  3. Cache writes, which make a *churning* prompt more expensive than an
 *     uncached one on every single call.
 *
 * Ignore 2 and 3 and it is entirely possible to report a healthy token saving on
 * a workload whose bill went up. This module exists so that cannot happen
 * silently.
 */
import type { ProviderCacheRule } from "./provider-cache-rules.js";

export interface BilledTokenInput {
  /** Tokens that hit a cache read. */
  cachedTokens: number;
  /** Tokens written to the cache on this call. */
  cacheWriteTokens: number;
  /** Tokens billed at the normal uncached input rate. */
  uncachedTokens: number;
  rule: ProviderCacheRule | null;
}

/**
 * Convert a token breakdown into "effective input tokens": the count that,
 * multiplied by the base input price, gives the actual charge. This keeps all
 * cache arithmetic in token space so it stays valid when prices change.
 */
export function effectiveInputTokens(input: BilledTokenInput): number {
  const { cachedTokens, cacheWriteTokens, uncachedTokens, rule } = input;
  if (!rule) return cachedTokens + cacheWriteTokens + uncachedTokens;
  return (
    cachedTokens * rule.cacheReadMultiplier +
    cacheWriteTokens * rule.cacheWriteMultiplier +
    uncachedTokens
  );
}

export interface CacheAwareSavingsInput {
  /** Total tokens in the request as it is sent today. */
  baselineTotalTokens: number;
  /** Tokens in the stable prefix, 0 when nothing is cacheable. */
  stablePrefixTokens: number;
  /**
   * Tokens in the variable remainder after WCO optimizes it. Must be the
   * *optimized* figure including any instruction overhead.
   */
  optimizedVariableTokens: number;
  /** Whether the proposed change rewrites bytes inside the stable prefix. */
  breaksPrefix: boolean;
  rule: ProviderCacheRule | null;
  /**
   * Total tokens of the optimized payload, including instruction overhead.
   *
   * Required whenever `breaksPrefix` is true. Once a transformation rewrites the
   * cacheable prefix, "prefix + variable" is no longer a meaningful decomposition
   * of the result, because the old prefix does not appear in the output at all.
   * Reconstructing the optimized size as `stablePrefixTokens + variable` in that
   * case inflates it and can make a genuine saving look like a loss.
   */
  optimizedTotalTokens?: number;
  /**
   * Whether the optimized payload is itself stable between calls, and therefore
   * forms a *new* cacheable prefix from the second request onwards.
   *
   * This matters more than it looks. A deterministic transformation of a stable
   * payload is also stable, so it re-caches at its new, smaller size. Assuming
   * every post-transform call is a full cache write overstates the cost of
   * transforming and manufactures `preserve-cache` verdicts that are not real.
   */
  optimizedPrefixAlsoStable?: boolean;
  /**
   * Fraction of calls that hit a warm cache, 0..1. Defaults to a deliberately
   * conservative 0.5 rather than an optimistic 1.0, because a cold cache is the
   * common case in bursty traffic and TTLs expire.
   */
  cacheHitRate?: number;
}

export interface CacheAwareSavings {
  /** Effective input tokens today, accounting for existing cache behaviour. */
  baselineEffectiveTokens: number;
  /** Effective input tokens after the proposed change. */
  optimizedEffectiveTokens: number;
  /** Positive means the change is cheaper. Negative means it costs more. */
  netEffectiveTokensSaved: number;
  /** Same figure as a share of the baseline, 0..1 (may be negative). */
  netEffectiveSavingsRatio: number;
  /**
   * The naive figure a tokens-only tool would report. Kept so the difference
   * between the honest number and the flattering one is visible.
   */
  grossTokensSaved: number;
  /**
   * True when gross savings are positive but net savings are not. This is the
   * single most important flag in the file: it is the case where a token
   * optimizer makes the bill worse.
   */
  cacheWouldBeDestroyed: boolean;
  explanation: string;
}

export function computeCacheAwareSavings(
  input: CacheAwareSavingsInput,
): CacheAwareSavings {
  const {
    baselineTotalTokens,
    stablePrefixTokens,
    optimizedVariableTokens,
    breaksPrefix,
    rule,
    cacheHitRate = 0.5,
    optimizedTotalTokens,
    optimizedPrefixAlsoStable = false,
  } = input;

  const hitRate = Math.min(1, Math.max(0, cacheHitRate));
  const baselineVariableTokens = Math.max(
    0,
    baselineTotalTokens - stablePrefixTokens,
  );
  const cacheEligible =
    rule !== null &&
    stablePrefixTokens >= rule.minimumCacheableTokens &&
    stablePrefixTokens > 0;

  // Size of the optimized payload. Trust the caller when it supplies the total;
  // otherwise reconstruct it, which is only valid while the prefix survives.
  const optimizedTotal =
    optimizedTotalTokens ?? stablePrefixTokens + optimizedVariableTokens;

  // Baseline: the prefix is cached on a hit, written on a miss.
  const baselineEffectiveTokens = cacheEligible
    ? effectiveInputTokens({
        cachedTokens: stablePrefixTokens * hitRate,
        cacheWriteTokens: stablePrefixTokens * (1 - hitRate),
        uncachedTokens: baselineVariableTokens,
        rule,
      })
    : baselineTotalTokens;

  // Optimized billing. Three cases, and conflating them is what produces wrong
  // advice:
  //   1. The prefix survives            -> the discount survives with it.
  //   2. Prefix rewritten, result stable -> old cache lost once, new prefix caches.
  //   3. Prefix rewritten, result varies -> nothing caches, write premium always.
  const optimizedEffectiveTokens = cacheEligible
    ? breaksPrefix
      ? optimizedPrefixAlsoStable
        ? effectiveInputTokens({
            cachedTokens: optimizedTotal * hitRate,
            cacheWriteTokens: optimizedTotal * (1 - hitRate),
            uncachedTokens: 0,
            rule,
          })
        : effectiveInputTokens({
            cachedTokens: 0,
            cacheWriteTokens: optimizedTotal,
            uncachedTokens: 0,
            rule,
          })
      : effectiveInputTokens({
          cachedTokens: stablePrefixTokens * hitRate,
          cacheWriteTokens: stablePrefixTokens * (1 - hitRate),
          uncachedTokens: optimizedVariableTokens,
          rule,
        })
    : optimizedTotal;

  const netEffectiveTokensSaved =
    baselineEffectiveTokens - optimizedEffectiveTokens;
  const grossTokensSaved = baselineTotalTokens - optimizedTotal;
  const cacheWouldBeDestroyed =
    grossTokensSaved > 0 && netEffectiveTokensSaved <= 0;

  let explanation: string;
  if (!cacheEligible) {
    explanation =
      "No cacheable prefix applies, so billed tokens track raw tokens and the token saving is the saving.";
  } else if (cacheWouldBeDestroyed) {
    explanation = `This change removes ${Math.round(grossTokensSaved)} raw tokens but costs ${Math.abs(
      Math.round(netEffectiveTokensSaved),
    )} more effective tokens, because it rewrites a ${stablePrefixTokens}-token prefix that ${rule?.label} was already discounting. The token count improves and the bill gets worse. WCO will not recommend it.`;
  } else if (breaksPrefix) {
    explanation = optimizedPrefixAlsoStable
      ? `This change rewrites the ${stablePrefixTokens}-token cacheable prefix, so the first call after deploying it pays a full cache write. The optimized payload is itself stable, so a new prefix caches at its smaller size and the change comes out ahead by ${Math.round(
          netEffectiveTokensSaved,
        )} effective tokens per call from then on.`
      : `This change rewrites the cacheable prefix and still comes out ahead by ${Math.round(
          netEffectiveTokensSaved,
        )} effective tokens, but it forfeits the cache discount to do it. Prefer a variant that leaves the prefix untouched if one exists.`;
  } else {
    explanation = `The ${stablePrefixTokens}-token cacheable prefix is left byte-identical, so the ${rule?.label} discount survives and the change saves ${Math.round(
      netEffectiveTokensSaved,
    )} effective tokens on top of it.`;
  }

  return {
    baselineEffectiveTokens,
    optimizedEffectiveTokens,
    netEffectiveTokensSaved,
    netEffectiveSavingsRatio:
      baselineEffectiveTokens > 0
        ? netEffectiveTokensSaved / baselineEffectiveTokens
        : 0,
    grossTokensSaved,
    cacheWouldBeDestroyed,
    explanation,
  };
}
