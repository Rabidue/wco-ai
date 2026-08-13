/**
 * The WCO router.
 *
 * Its job is not to compress. Its job is to decide, with evidence, whether
 * compressing is worth it at all — and to keep the baseline whenever the answer
 * is no, uncertain, or too close to call.
 *
 * Non-negotiables enforced here:
 *  - Auto always measures the untouched input and compact JSON as competitors.
 *  - Instruction overhead counts against a candidate's saving.
 *  - A lossless candidate is verified by round trip before it can win.
 *  - Any adapter throw, timeout, or limit breach fails closed to the baseline.
 *  - A candidate that does not clear both the absolute and relative safety
 *    margins loses to the baseline.
 *  - Estimated token counts are never presented as exact.
 */
import {
  deepEqual,
  nowMs,
  profileInput,
  resolveLimits,
  WCOLimitError,
} from "@wco-ai/adapter-sdk";
import type {
  AdapterOptions,
  InputProfile,
  ResourceLimits,
  TargetProfile,
  WCOAdapter,
} from "@wco-ai/adapter-sdk";
import {
  autoEligibleAdapters,
  BASELINE_ADAPTER,
  enabledAdapters,
  findEntry,
} from "./adapters/index.js";
import { stringifyStrict } from "./adapters/compact-json.js";
import { resolveTokenizer } from "./tokenizer/index.js";
import type { Tokenizer } from "./tokenizer/index.js";
import { DEFAULT_MIN_SAVINGS_RATIO, DEFAULT_SAFETY_MARGIN } from "./types.js";
import type {
  AnalysisResult,
  CandidateResult,
  CompressionResult,
  OptimizeOptions,
} from "./types.js";
import type { CacheDecision } from "./types.js";
import { analyzePrefix } from "./cache/prefix-analysis.js";
import { computeCacheAwareSavings } from "./cache/net-savings.js";
import { CACHE_RULES_VERSION } from "./cache/provider-cache-rules.js";

/** Internal record of one measured candidate. */
interface Measured {
  adapter: WCOAdapter;
  result: CandidateResult;
  output?: string;
  instructionText?: string;
}

/**
 * Run the full optimization.
 *
 * Async because exact tokenizers load lazily. The synchronous `compressSync`
 * exists for callers who cannot await, and reports estimated counts.
 */
export async function optimize(
  input: unknown,
  options: OptimizeOptions = {},
): Promise<CompressionResult> {
  const started = nowMs();
  const limits = resolveLimits(options.limits);
  const warnings: string[] = [];

  const tokenizer = await resolveTokenizer(options.model);
  if (options.model && !tokenizer.descriptor.exact) {
    warnings.push(
      `Token counts for ${options.model} are estimates, not exact counts. Tokenizer: ${tokenizer.descriptor.id}.`,
    );
  }
  if (!options.model) {
    warnings.push(
      "No model was supplied, so token counts come from a character heuristic and are estimates. Supply a model for exact counts on supported providers.",
    );
  }

  // 1. Establish the baseline. This must succeed; if it cannot, WCO has nothing
  //    safe to say and returns the input unchanged.
  let baselineOutput: string;
  try {
    baselineOutput =
      options.kind === "text" ? asText(input) : stringifyStrict(input);
  } catch (error) {
    return bypassResult(input, tokenizer, started, [
      ...warnings,
      `Input could not be serialized safely: ${errorMessage(error)}. Returning it unchanged.`,
    ]);
  }

  if (baselineOutput.length > limits.maxInputCharacters) {
    return bypassResult(input, tokenizer, started, [
      ...warnings,
      "Input exceeds the configured size limit, so no optimization was attempted.",
    ]);
  }

  let profile: InputProfile;
  try {
    profile = profileInput(input, limits, {
      category: options.kind ?? "structured",
      baselineCharacters: baselineOutput.length,
    });
  } catch (error) {
    return bypassResult(input, tokenizer, started, [
      ...warnings,
      `Input could not be profiled within safe limits: ${errorMessage(error)}. Returning the baseline unchanged.`,
    ]);
  }

  const baselineTokens = tokenizer.count(baselineOutput);
  const target: TargetProfile = {
    model: options.model,
    tokenizer: tokenizer.descriptor,
    task: options.task,
    allowedLoss: options.allowedLoss ?? "lossless",
    objective: options.objective ?? "balanced",
  };

  // 2. Build the candidate set.
  const strategy = options.adapter ? "pinned" : (options.strategy ?? "auto");

  if (strategy === "baseline") {
    return baselineResult({
      input,
      baselineOutput,
      baselineTokens,
      tokenizer,
      started,
      warnings: [
        ...warnings,
        'Strategy "baseline" was requested, so no candidate was evaluated.',
      ],
      alternatives: [],
      reason: "The caller requested the baseline representation explicitly.",
    });
  }

  let candidates: readonly WCOAdapter[];
  if (strategy === "pinned") {
    const entry = findEntry(options.adapter as string);
    if (!entry) {
      return baselineResult({
        input,
        baselineOutput,
        baselineTokens,
        tokenizer,
        started,
        warnings: [
          ...warnings,
          "The requested adapter is not in the WCO allowlist. Kept the baseline.",
        ],
        alternatives: [],
        reason:
          "The pinned adapter is unknown, so WCO fell back to the baseline.",
      });
    }
    if (!entry.enabled || entry.adapter.status === "disabled") {
      return baselineResult({
        input,
        baselineOutput,
        baselineTokens,
        tokenizer,
        started,
        warnings: [
          ...warnings,
          "The requested adapter is currently disabled by its kill switch.",
        ],
        alternatives: [],
        reason:
          "The pinned adapter is disabled, so WCO fell back to the baseline.",
      });
    }
    candidates = [entry.adapter];
  } else {
    const pool = autoEligibleAdapters({
      includeExperimental: options.includeExperimental === true,
    });
    candidates = options.candidates
      ? pool.filter((adapter) => options.candidates?.includes(adapter.id))
      : pool;
  }

  // 3. Measure every candidate. The baseline is measured too, as a real competitor.
  const measured: Measured[] = [];
  for (const adapter of candidates) {
    if (adapter.id === BASELINE_ADAPTER.id) continue;
    measured.push(
      measureCandidate(
        adapter,
        input,
        profile,
        target,
        limits,
        tokenizer,
        baselineTokens,
        options,
      ),
    );
  }

  // 4. Pick a winner. The baseline wins by default and must be beaten.
  const minAbsolute = options.minNetTokensSaved ?? DEFAULT_SAFETY_MARGIN;
  const minRatio = options.minNetSavingsRatio ?? DEFAULT_MIN_SAVINGS_RATIO;

  const viable = measured.filter(
    (m) =>
      m.result.eligible &&
      m.output !== undefined &&
      (m.result.netTokensSaved ?? 0) >= minAbsolute &&
      (m.result.netTokensSaved ?? 0) / Math.max(1, baselineTokens) >=
        minRatio &&
      (m.adapter.loss === "lossless"
        ? m.result.roundTripVerified === true
        : true),
  );

  // Loss policy: a lossy candidate can only win when the caller allowed loss.
  const allowed = viable.filter(
    (m) => target.allowedLoss === "lossy" || m.adapter.loss === "lossless",
  );

  const ranked = rankCandidates(allowed, target.objective);
  const alternatives = measured
    .map((m) => m.result)
    .sort(
      (a, b) =>
        (b.netTokensSaved ?? -Infinity) - (a.netTokensSaved ?? -Infinity),
    );

  if (ranked.length === 0) {
    return baselineResult({
      input,
      baselineOutput,
      baselineTokens,
      tokenizer,
      started,
      warnings,
      alternatives,
      reason: explainBypass(measured, minAbsolute, minRatio, baselineTokens),
    });
  }

  const winner = ranked[0] as Measured;
  const totalMs = nowMs() - started;

  // 5. Cache veto.
  //
  // A transformation that removes tokens but rewrites a cacheable prefix can
  // make the bill go UP, because the provider was already discounting those
  // tokens and now charges a write premium on every call instead. This is the
  // one failure mode a tokens-only optimizer cannot see, so it is checked after
  // a winner exists and before that winner is allowed out of the function.
  const cache = evaluateCache({
    options,
    tokenizer,
    baselineOutput,
    baselineTokens,
    winnerOutputTokens:
      (winner.result.outputTokens ?? 0) +
      (winner.result.instructionTokens ?? 0),
    winnerOutput: winner.output ?? baselineOutput,
    // Re-encode a prior payload with the winning adapter, so the cache arithmetic
    // can tell whether the optimized form is itself stable and therefore
    // re-cacheable. Returns undefined on any failure: an unknown answer must
    // degrade to the conservative assumption, never to a guess.
    reencodePrior: (prior) => {
      try {
        const parsed = JSON.parse(prior) as unknown;
        const priorProfile = profileInput(parsed, limits, {
          category: options.kind ?? "structured",
          baselineCharacters: prior.length,
        });
        if (!winner.adapter.supports(priorProfile, target).supported)
          return undefined;
        const produced = winner.adapter.compress(parsed, {
          profile: priorProfile,
          target,
          limits,
        });
        return typeof produced.output === "string"
          ? produced.output
          : undefined;
      } catch {
        return undefined;
      }
    },
  });

  if (cache?.preserveCache) {
    return baselineResult({
      input,
      baselineOutput,
      baselineTokens,
      tokenizer,
      started,
      warnings,
      alternatives,
      reason: cache.explanation,
      cache,
    });
  }

  return {
    output: winner.output as string,
    selected: {
      id: winner.adapter.id,
      version: winner.adapter.version,
      loss: winner.adapter.loss,
      title: winner.adapter.title,
    },
    baseline: {
      id: BASELINE_ADAPTER.id,
      characters: baselineOutput.length,
      tokens: baselineTokens,
    },
    inputCharacters: baselineOutput.length,
    outputCharacters: winner.result.outputCharacters ?? 0,
    inputTokens: baselineTokens,
    outputTokens: winner.result.outputTokens,
    instructionTokens: winner.result.instructionTokens,
    netTokensSaved: winner.result.netTokensSaved,
    netSavingsPercent: winner.result.netSavingsPercent,
    compressionMs: totalMs,
    tokenizer: tokenizer.descriptor,
    roundTrip: { verified: winner.result.roundTripVerified === true },
    reason: explainWinner(winner, baselineTokens),
    bypassed: false,
    warnings: [...warnings, ...(winner.result.warnings ?? [])],
    alternatives,
    instructionText: winner.instructionText,
    cache,
  };
}

/**
 * Decide whether the provider is already discounting this prompt, and whether
 * the proposed change would forfeit that discount.
 *
 * Returns undefined when no prior requests were supplied. That is deliberate:
 * cache stability cannot be inferred from a single request, and a guess here
 * would corrupt every downstream savings figure.
 */
function evaluateCache(args: {
  options: OptimizeOptions;
  tokenizer: Tokenizer;
  baselineOutput: string;
  baselineTokens: number;
  winnerOutputTokens: number;
  /** The winner's serialized output, needed to test whether it is itself stable. */
  winnerOutput: string;
  /** Re-encode a prior payload with the winning adapter, for stability testing. */
  reencodePrior?: (prior: string) => string | undefined;
}): CacheDecision | undefined {
  const {
    options,
    tokenizer,
    baselineOutput,
    baselineTokens,
    winnerOutputTokens,
    winnerOutput,
    reencodePrior,
  } = args;
  const priors = options.priorRequests;
  if (!priors || priors.length === 0) return undefined;

  const prefix = analyzePrefix({
    samples: [...priors, baselineOutput],
    model: options.model,
    countTokens: (text) => tokenizer.count(text),
  });

  // Any transformation rewrites the serialized payload from the first byte, so
  // if a stable prefix exists at all, the transformation breaks it.
  const breaksPrefix = prefix.stablePrefixTokens > 0;

  // Does the transformation produce something that is itself stable?
  //
  // If the prior payloads, re-encoded with the winning adapter, share a prefix
  // with this winner, then the optimized form re-caches at its new smaller size.
  // Without this check the arithmetic assumes every future call pays a full cache
  // write, which invents a cost that does not exist and suppresses real savings.
  let optimizedPrefixAlsoStable = false;
  if (breaksPrefix && reencodePrior) {
    const reencoded: string[] = [];
    for (const prior of priors) {
      const encoded = reencodePrior(prior);
      if (encoded !== undefined) reencoded.push(encoded);
    }
    if (reencoded.length > 0) {
      const optimizedPrefix = analyzePrefix({
        samples: [...reencoded, winnerOutput],
        model: options.model,
        countTokens: (text) => tokenizer.count(text),
      });
      optimizedPrefixAlsoStable = optimizedPrefix.verdict === "cacheable";
    }
  }

  const savings = computeCacheAwareSavings({
    baselineTotalTokens: baselineTokens,
    stablePrefixTokens: prefix.stablePrefixTokens,
    optimizedVariableTokens: Math.max(
      0,
      winnerOutputTokens - prefix.stablePrefixTokens,
    ),
    optimizedTotalTokens: winnerOutputTokens,
    optimizedPrefixAlsoStable,
    breaksPrefix,
    rule: prefix.rule,
    cacheHitRate: options.cacheHitRate,
  });

  const preserveCache =
    prefix.verdict === "cacheable" && savings.cacheWouldBeDestroyed;

  return {
    verdict: prefix.verdict,
    recommendation: preserveCache ? "preserve-cache" : prefix.recommendation,
    stablePrefixTokens: prefix.stablePrefixTokens,
    rulesVersion: CACHE_RULES_VERSION,
    preserveCache,
    explanation: preserveCache ? savings.explanation : prefix.explanation,
    netEffectiveTokensSaved: savings.netEffectiveTokensSaved,
    cacheWouldBeDestroyed: savings.cacheWouldBeDestroyed,
  };
}

/** Measure one candidate end to end, absorbing every failure mode. */
function measureCandidate(
  adapter: WCOAdapter,
  input: unknown,
  profile: InputProfile,
  target: TargetProfile,
  limits: ResourceLimits,
  tokenizer: Tokenizer,
  baselineTokens: number,
  options: OptimizeOptions,
): Measured {
  const base: CandidateResult = {
    id: adapter.id,
    version: adapter.version,
    title: adapter.title,
    status: adapter.status,
    loss: adapter.loss,
    eligible: false,
  };

  // Loss gate first: a lossy adapter must never run under a lossless request.
  if (adapter.loss === "lossy" && target.allowedLoss === "lossless") {
    return {
      adapter,
      result: {
        ...base,
        rejectedReason:
          "This adapter is lossy and the request required a lossless result. Lossy optimization must be opted into explicitly.",
      },
    };
  }

  const support = adapter.supports(profile, target);
  if (!support.supported) {
    return {
      adapter,
      result: {
        ...base,
        rejectedReason:
          support.reason ?? `Unsupported: ${support.code ?? "unknown reason"}.`,
      },
    };
  }

  const adapterOptions: AdapterOptions = { profile, target, limits };
  const startedAt = nowMs();
  let output: string;
  let instructionText: string | undefined;
  let adapterWarnings: readonly string[] | undefined;

  try {
    const produced = adapter.compress(input, adapterOptions);
    output = produced.output;
    instructionText = produced.instructionText;
    adapterWarnings = produced.warnings;
  } catch (error) {
    return {
      adapter,
      result: {
        ...base,
        compressionMs: nowMs() - startedAt,
        rejectedReason:
          error instanceof WCOLimitError
            ? `Rejected by a resource limit (${error.code}).`
            : `The adapter declined this payload: ${errorMessage(error)}`,
      },
    };
  }

  const compressionMs = nowMs() - startedAt;

  // Verify the round trip before this candidate is allowed to compete.
  let roundTripVerified: boolean | undefined;
  if (adapter.loss === "lossless") {
    if (options.verifyRoundTrip === false) {
      roundTripVerified = undefined;
    } else if (typeof adapter.decompress !== "function") {
      return {
        adapter,
        result: {
          ...base,
          compressionMs,
          rejectedReason:
            "The adapter claims a lossless result but provides no decoder, so WCO cannot verify it.",
        },
      };
    } else {
      try {
        const decoded = adapter.decompress(output, adapterOptions);
        roundTripVerified = deepEqual(decoded, input);
      } catch (error) {
        return {
          adapter,
          result: {
            ...base,
            compressionMs,
            rejectedReason: `Round-trip verification failed: ${errorMessage(error)}`,
          },
        };
      }
      if (!roundTripVerified) {
        return {
          adapter,
          result: {
            ...base,
            compressionMs,
            outputCharacters: output.length,
            rejectedReason:
              "Decoding the result did not reproduce the original value, so it cannot be treated as lossless.",
          },
        };
      }
    }
  }

  const outputTokens = tokenizer.count(output);
  const instructionTokens = instructionText
    ? tokenizer.count(instructionText)
    : 0;
  const netTokensSaved = baselineTokens - outputTokens - instructionTokens;
  const netSavingsPercent =
    baselineTokens === 0
      ? 0
      : Number(((netTokensSaved / baselineTokens) * 100).toFixed(2));

  return {
    adapter,
    output,
    instructionText,
    result: {
      ...base,
      eligible: true,
      outputCharacters: output.length,
      outputTokens,
      instructionTokens,
      netTokensSaved,
      netSavingsPercent,
      compressionMs,
      roundTripVerified,
      warnings: adapterWarnings,
    },
  };
}

/** Order viable candidates by the requested objective. */
function rankCandidates(
  candidates: Measured[],
  objective: TargetProfile["objective"],
): Measured[] {
  const sorted = [...candidates];
  switch (objective) {
    case "latency":
      sorted.sort(
        (a, b) =>
          (a.result.compressionMs ?? Infinity) -
            (b.result.compressionMs ?? Infinity) ||
          (b.result.netTokensSaved ?? 0) - (a.result.netTokensSaved ?? 0),
      );
      break;
    case "tokens":
    case "cost":
      sorted.sort(
        (a, b) =>
          (b.result.netTokensSaved ?? 0) - (a.result.netTokensSaved ?? 0),
      );
      break;
    case "balanced":
    default:
      // Prefer the biggest saving, but break near-ties toward the more mature
      // adapter and then the faster one. A 1% edge is not worth taking a beta
      // adapter over a stable one.
      sorted.sort((a, b) => {
        const aNet = a.result.netTokensSaved ?? 0;
        const bNet = b.result.netTokensSaved ?? 0;
        const relative =
          Math.abs(aNet - bNet) / Math.max(1, Math.max(aNet, bNet));
        if (relative > 0.05) return bNet - aNet;
        const maturity =
          maturityRank(a.adapter.status) - maturityRank(b.adapter.status);
        if (maturity !== 0) return maturity;
        return (a.result.compressionMs ?? 0) - (b.result.compressionMs ?? 0);
      });
      break;
  }
  return sorted;
}

function maturityRank(status: WCOAdapter["status"]): number {
  switch (status) {
    case "stable":
      return 0;
    case "beta":
      return 1;
    case "experimental":
      return 2;
    default:
      return 3;
  }
}

interface BaselineArgs {
  input: unknown;
  baselineOutput: string;
  baselineTokens: number;
  tokenizer: Tokenizer;
  started: number;
  warnings: string[];
  alternatives: CandidateResult[];
  reason: string;
  cache?: CacheDecision;
}

/** Build the result for the very common, and correct, "keep the baseline" case. */
function baselineResult(args: BaselineArgs): CompressionResult {
  return {
    output: args.baselineOutput,
    selected: {
      id: BASELINE_ADAPTER.id,
      version: BASELINE_ADAPTER.version,
      loss: "lossless",
      title: BASELINE_ADAPTER.title,
    },
    baseline: {
      id: BASELINE_ADAPTER.id,
      characters: args.baselineOutput.length,
      tokens: args.baselineTokens,
    },
    inputCharacters: args.baselineOutput.length,
    outputCharacters: args.baselineOutput.length,
    inputTokens: args.baselineTokens,
    outputTokens: args.baselineTokens,
    instructionTokens: 0,
    netTokensSaved: 0,
    netSavingsPercent: 0,
    compressionMs: nowMs() - args.started,
    tokenizer: args.tokenizer.descriptor,
    roundTrip: { verified: true },
    reason: args.reason,
    bypassed: true,
    warnings: args.warnings,
    alternatives: args.alternatives,
    cache: args.cache,
  };
}

/** Return the input untouched when even the baseline cannot be computed. */
function bypassResult(
  input: unknown,
  tokenizer: Tokenizer,
  started: number,
  warnings: string[],
): CompressionResult {
  const raw = typeof input === "string" ? input : safeInspect(input);
  return {
    output: raw,
    selected: {
      id: "raw",
      version: "1.0.0",
      loss: "lossless",
      title: "Original input",
    },
    baseline: { id: "raw", characters: raw.length },
    inputCharacters: raw.length,
    outputCharacters: raw.length,
    compressionMs: nowMs() - started,
    tokenizer: tokenizer.descriptor,
    reason:
      "WCO could not safely evaluate this payload, so the original input was returned unchanged.",
    bypassed: true,
    warnings,
    alternatives: [],
    netTokensSaved: 0,
    netSavingsPercent: 0,
  };
}

/** Explain, in plain language, why the baseline was kept. */
function explainBypass(
  measured: Measured[],
  minAbsolute: number,
  minRatio: number,
  baselineTokens: number,
): string {
  if (measured.length === 0) {
    return "No adapter was eligible for this payload, so compact JSON is the best available representation.";
  }

  const best = measured
    .filter((m) => m.result.eligible)
    .sort(
      (a, b) =>
        (b.result.netTokensSaved ?? -Infinity) -
        (a.result.netTokensSaved ?? -Infinity),
    )[0];

  if (!best) {
    const reasons = [
      ...new Set(measured.map((m) => m.result.rejectedReason).filter(Boolean)),
    ];
    return `No candidate could handle this payload safely. ${reasons[0] ?? ""}`.trim();
  }

  const net = best.result.netTokensSaved ?? 0;
  if (net <= 0) {
    return `Every candidate produced more tokens than compact JSON once format instructions were counted. The closest, ${best.result.title}, would have cost ${Math.abs(net)} extra tokens, so WCO kept the baseline.`;
  }

  const required = Math.max(minAbsolute, Math.ceil(minRatio * baselineTokens));
  return `The best candidate, ${best.result.title}, saved only ${net} net tokens, below the ${required}-token safety margin for a payload this size. WCO kept the baseline rather than take on format risk for a marginal win.`;
}

/** Explain, in plain language, why the winner won. */
function explainWinner(winner: Measured, baselineTokens: number): string {
  const net = winner.result.netTokensSaved ?? 0;
  const percent = winner.result.netSavingsPercent ?? 0;
  const instruction = winner.result.instructionTokens ?? 0;
  const parts: string[] = [];

  parts.push(
    `${winner.result.title} produced the best measured net result: ${net} fewer tokens than compact JSON (${percent}% of ${baselineTokens}).`,
  );
  if (instruction > 0) {
    parts.push(
      `That figure already subtracts ${instruction} tokens of format instructions.`,
    );
  }
  if (winner.result.roundTripVerified) {
    parts.push(
      "Decoding the output reproduced the original value exactly, so the transformation is lossless.",
    );
  }
  if (winner.adapter.status === "beta") {
    parts.push(
      "This adapter is beta: it passes WCO conformance but has narrower independent evidence than the stable set.",
    );
  }
  return parts.join(" ");
}

/** Profile and explain a payload without transforming it. */
export async function analyze(
  input: unknown,
  options: OptimizeOptions = {},
): Promise<AnalysisResult> {
  const limits = resolveLimits(options.limits);
  const tokenizer = await resolveTokenizer(options.model);
  const notes: string[] = [];

  let baselineOutput = "";
  try {
    baselineOutput =
      options.kind === "text" ? asText(input) : stringifyStrict(input);
  } catch (error) {
    notes.push(
      `This payload cannot be serialized as JSON without loss: ${errorMessage(error)}`,
    );
  }

  const profile = profileInput(input, limits, {
    category: options.kind ?? "structured",
    baselineCharacters: baselineOutput.length,
  });

  const target: TargetProfile = {
    model: options.model,
    tokenizer: tokenizer.descriptor,
    task: options.task,
    allowedLoss: options.allowedLoss ?? "lossless",
    objective: options.objective ?? "balanced",
  };

  const likelyStrategies: AnalysisResult["likelyStrategies"] = [];
  const ineligible: AnalysisResult["ineligible"] = [];

  for (const adapter of enabledAdapters()) {
    if (adapter.id === BASELINE_ADAPTER.id) continue;
    const support = adapter.supports(profile, target);
    if (support.supported) {
      likelyStrategies.push({
        id: adapter.id,
        title: adapter.title,
        confidence: support.confidence ?? 0.5,
        rationale: rationaleFor(adapter.id, profile),
      });
    } else {
      ineligible.push({
        id: adapter.id,
        title: adapter.title,
        reason: support.reason ?? `Unsupported: ${support.code ?? "unknown"}.`,
      });
    }
  }

  likelyStrategies.sort((a, b) => b.confidence - a.confidence);

  if (!tokenizer.descriptor.exact) {
    notes.push(
      "Token counts below are estimates. Supply a model with a published tokenizer for exact counts.",
    );
  }
  if (profile.recordCount >= 2 && profile.uniformKeys && profile.flatRecords) {
    notes.push(
      "This payload is a uniform flat table, the shape where tabular notations have the most room to win.",
    );
  }
  if (profile.recordCount > 0 && !profile.uniformKeys) {
    notes.push(
      "Records do not share an identical key set, which removes most of the advantage tabular notations rely on.",
    );
  }
  if (profile.hasDelimiterRisk) {
    notes.push(
      "Some values contain delimiter characters, so quoting overhead will reduce the benefit of delimited formats.",
    );
  }

  return {
    profile,
    tokenizer: tokenizer.descriptor,
    baselineCharacters: baselineOutput.length,
    baselineTokens:
      baselineOutput.length > 0 ? tokenizer.count(baselineOutput) : 0,
    likelyStrategies,
    ineligible,
    notes,
  };
}

function rationaleFor(id: string, profile: InputProfile): string {
  switch (id) {
    case "csv-schema":
      return profile.flatRecords && profile.uniformKeys
        ? "Flat uniform records are the ideal shape for a delimited table with a type sidecar."
        : "Records are eligible but not perfectly uniform, so the header may not fully amortize.";
    case "toon":
      return profile.shape === "uniform-object-array"
        ? "Uniform arrays of objects are the shape TOON was designed for."
        : "TOON can encode this shape, but without uniform records it falls back to list form and saves little.";
    case "tron":
      return profile.recordCount >= 4
        ? "Repeated object shapes let TRON hoist property names into a class declaration."
        : "Too few repetitions to amortize a class declaration reliably.";
    default:
      return "Eligible for measurement.";
  }
}

/** Rank all eligible candidates without choosing one. */
export async function compare(
  input: unknown,
  options: OptimizeOptions = {},
): Promise<CompressionResult> {
  // `compare` is `optimize` with the full alternatives list, which optimize
  // already returns. Keeping one implementation guarantees they never disagree.
  return optimize(input, options);
}

function asText(input: unknown): string {
  if (typeof input === "string") return input;
  throw new WCOLimitError(
    "not-text",
    "Text optimization requires a string input.",
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** Describe a value for the bypass path without risking a throw. */
function safeInspect(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
