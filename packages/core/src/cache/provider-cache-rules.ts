/**
 * Provider prompt-caching rules — dated, versioned, and cited.
 *
 * This file exists because gross token reduction is the wrong number. A payload
 * that sits inside a cacheable prefix may already be billed at a fraction of the
 * uncached input rate, and rewriting it can *destroy* that discount while a
 * naive tokens-saved figure still shows a win. Any savings claim WCO makes has
 * to be net of cache behaviour or it is not a savings claim, it is a guess.
 *
 * Rules for editing this file, identical in spirit to the price file:
 *  1. Bump `CACHE_RULES_VERSION` and `CACHE_RULES_DATE` on any change.
 *  2. Never add a rule without a resolvable `sourceUrl` and a `checkedOn` date.
 *  3. If a threshold cannot be confirmed on the provider's own documentation,
 *     omit the provider rather than guess. A missing provider degrades to
 *     "cache impact unknown", which is honest. A wrong threshold silently
 *     produces wrong money.
 */

export const CACHE_RULES_VERSION = "2026.08.1";
export const CACHE_RULES_DATE = "2026-08-12";

export const CACHE_RULES_DISCLAIMER =
  "Caching thresholds, discounts, and eligibility change without notice and vary by model, region, and account. These figures are a dated snapshot used to reason about whether a transformation is worthwhile. Your provider invoice, and the cached-token counts it reports, are the only authoritative numbers.";

/** How a provider decides what is cacheable. */
export type CacheMatchMode =
  /** Only an exact prefix match hits the cache. Reordering breaks it. */
  | "exact-prefix"
  /** The caller marks cache boundaries explicitly. */
  | "explicit-breakpoint"
  /** The provider caches automatically without caller action. */
  | "implicit";

export interface ProviderCacheRule {
  provider: string;
  /** Model id prefix this rule applies to, matching the tokenizer registry. */
  modelPrefix: string;
  label: string;
  matchModes: readonly CacheMatchMode[];
  /**
   * Minimum prompt tokens before caching can engage at all. Below this, a
   * cache-preserving recommendation is pointless and WCO should say so.
   */
  minimumCacheableTokens: number;
  /**
   * Multiplier applied to the base input price for a cache *read*. 0.1 means a
   * cached token costs a tenth of an uncached one.
   */
  cacheReadMultiplier: number;
  /**
   * Multiplier applied for a cache *write*. Above 1 means the first call costs
   * more than an uncached call, which is why churn is expensive.
   */
  cacheWriteMultiplier: number;
  /** Default time-to-live in seconds, when the provider publishes one. */
  defaultTtlSeconds?: number;
  sourceUrl: string;
  checkedOn: string;
  note?: string;
}

/**
 * Only providers whose caching behaviour is documented on their own pages.
 *
 * The multipliers are the ones that matter for WCO's arithmetic: they convert a
 * token count into a *billed* token count, which is the only quantity a customer
 * can check against an invoice.
 */
export const PROVIDER_CACHE_RULES: readonly ProviderCacheRule[] = [
  {
    provider: "OpenAI",
    modelPrefix: "openai/",
    label: "OpenAI prompt caching",
    matchModes: ["exact-prefix", "implicit"],
    minimumCacheableTokens: 1024,
    cacheReadMultiplier: 0.5,
    cacheWriteMultiplier: 1,
    sourceUrl: "https://developers.openai.com/api/docs/guides/prompt-caching",
    checkedOn: "2026-08-12",
    note: "Caching engages on exact prefix matches from 1,024 input tokens. The read discount varies by model; 0.5 is used here as a conservative floor, and the model-specific cached input price in the price file takes precedence when present. Because the match is an exact prefix, any transformation applied to the *front* of a prompt can invalidate the cache entirely.",
  },
  {
    provider: "Anthropic",
    modelPrefix: "anthropic/",
    label: "Anthropic prompt caching",
    matchModes: ["explicit-breakpoint"],
    minimumCacheableTokens: 1024,
    cacheReadMultiplier: 0.1,
    cacheWriteMultiplier: 1.25,
    defaultTtlSeconds: 300,
    sourceUrl:
      "https://platform.claude.com/docs/en/build-with-claude/prompt-caching",
    checkedOn: "2026-08-12",
    note: "Cache reads are documented at 0.1x the base input price and writes at 1.25x, with a five-minute default TTL and a longer paid option. The write premium is the reason churn matters: a prompt that changes every call pays 1.25x forever and never collects the 0.1x read.",
  },
  {
    provider: "Google",
    modelPrefix: "google/",
    label: "Gemini context caching",
    matchModes: ["implicit", "explicit-breakpoint"],
    minimumCacheableTokens: 2048,
    cacheReadMultiplier: 0.25,
    cacheWriteMultiplier: 1,
    sourceUrl: "https://ai.google.dev/gemini-api/docs/caching",
    checkedOn: "2026-08-12",
    note: "Implicit caching is enabled by default on Gemini 2.5+ with published minimums from 2,048 tokens depending on the model. 2,048 is used as the floor so eligibility is not overstated for smaller models.",
  },
];

/** Find the cache rule for a model, or null when the provider is unknown. */
export function findCacheRule(
  model: string | undefined,
): ProviderCacheRule | null {
  if (!model) return null;
  const match = PROVIDER_CACHE_RULES.find((rule) =>
    model.startsWith(rule.modelPrefix),
  );
  return match ?? null;
}
