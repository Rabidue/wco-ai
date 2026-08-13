/**
 * Public result and option types for `@wco-ai/core`.
 *
 * These shapes are shared verbatim with the hosted API, the Node client, and the
 * Python client, so a decision looks identical wherever it was made.
 */
import type {
  AdapterCategory,
  InputProfile,
  LossModel,
  MaturityStatus,
  Objective,
  ResourceLimits,
  TokenizerDescriptor,
} from "@wco-ai/adapter-sdk";

export type {
  AdapterCategory,
  LossModel,
  MaturityStatus,
  Objective,
  TokenizerDescriptor,
};

/** How Auto ranks and whether it may transform at all. */
export type Strategy = "auto" | "pinned" | "baseline";

/** Options accepted by every entry point. */
export interface OptimizeOptions {
  /** Payload family. Defaults to `structured`. */
  kind?: AdapterCategory;
  /** Selection strategy. Defaults to `auto`. */
  strategy?: Strategy;
  /** Provider-qualified model id, used to resolve a tokenizer and evidence. */
  model?: string;
  /** Ranking objective. Defaults to `balanced`. */
  objective?: Objective;
  /** Maximum authorized loss. Defaults to `lossless`. */
  allowedLoss?: LossModel;
  /** Restrict the candidate set to these adapter ids. */
  candidates?: readonly string[];
  /** Require this exact adapter. Implies `strategy: 'pinned'`. */
  adapter?: string;
  /** Task label used for evidence lookup, e.g. `tool-selection`. */
  task?: string;
  /**
   * Minimum net token saving required before Auto will transform. Defaults to
   * `DEFAULT_SAFETY_MARGIN`. Expressed in tokens, not percent, because a percent
   * of a tiny payload is meaningless.
   */
  minNetTokensSaved?: number;
  /** Minimum net saving as a fraction of baseline tokens, 0..1. Defaults to 0.05. */
  minNetSavingsRatio?: number;
  /** Allow adapters whose maturity is `experimental`. Defaults to false. */
  includeExperimental?: boolean;
  /** Tighten resource ceilings. Cannot widen past the compiled defaults. */
  limits?: Partial<ResourceLimits>;
  /**
   * Verify the round trip before accepting a lossless candidate. Defaults to
   * true. Turning it off is not recommended and is reported in warnings.
   */
  verifyRoundTrip?: boolean;
  /**
   * Prior requests from the same workload, most recent last.
   *
   * When supplied, the router works out which part of the request never changes
   * and treats an eligible provider cache prefix as a competing optimization.
   * Without these, WCO cannot know what is stable and says so rather than
   * guessing.
   */
  priorRequests?: readonly string[];
  /**
   * Share of calls expected to hit a warm cache, 0..1. Used only by the
   * cache-aware arithmetic; defaults to a conservative 0.5.
   */
  cacheHitRate?: number;
}

/**
 * The cache verdict attached to a decision.
 *
 * Present only when `priorRequests` were supplied, because stability cannot be
 * inferred from a single request. `preserveCache` is the important field: when
 * true, the honest recommendation is to change nothing.
 */
export interface CacheDecision {
  verdict: string;
  recommendation: string;
  stablePrefixTokens: number;
  rulesVersion: string;
  preserveCache: boolean;
  explanation: string;
  netEffectiveTokensSaved?: number;
  cacheWouldBeDestroyed?: boolean;
}

/** One candidate's measured outcome, win or lose. */
export interface CandidateResult {
  id: string;
  version: string;
  title: string;
  status: MaturityStatus;
  loss: LossModel;
  eligible: boolean;
  /** Present only for eligible candidates that produced output. */
  outputCharacters?: number;
  outputTokens?: number;
  instructionTokens?: number;
  netTokensSaved?: number;
  netSavingsPercent?: number;
  compressionMs?: number;
  roundTripVerified?: boolean;
  /** Machine-readable reason this candidate was not used. */
  rejectedReason?: string;
  warnings?: readonly string[];
}

/** The stable result shape returned by `optimize`, `compress`, and `compare`. */
export interface CompressionResult {
  output: string;
  selected: { id: string; version: string; loss: LossModel; title: string };
  baseline: { id: string; characters: number; tokens?: number };
  inputCharacters: number;
  outputCharacters: number;
  inputTokens?: number;
  outputTokens?: number;
  instructionTokens?: number;
  netTokensSaved?: number;
  netSavingsPercent?: number;
  compressionMs: number;
  tokenizer?: TokenizerDescriptor;
  roundTrip?: { verified: boolean };
  /** Plain-language explanation of why this candidate won. */
  reason: string;
  /** True when WCO deliberately kept the baseline or raw input. */
  bypassed: boolean;
  warnings: string[];
  alternatives: CandidateResult[];
  /** Instruction text the model needs, returned separately so it is never silently prepended. */
  instructionText?: string;
  /** Cache verdict, present only when prior requests were supplied. */
  cache?: CacheDecision;
}

/** The result of `analyze`. */
export interface AnalysisResult {
  profile: InputProfile;
  tokenizer: TokenizerDescriptor;
  baselineCharacters: number;
  baselineTokens?: number;
  /** Adapters likely to be worth measuring, most promising first. */
  likelyStrategies: Array<{
    id: string;
    title: string;
    confidence: number;
    rationale: string;
  }>;
  /** Adapters that cannot handle this payload, with reasons. */
  ineligible: Array<{ id: string; title: string; reason: string }>;
  notes: string[];
}

/** The default safety margin, in tokens, below which Auto will not transform. */
export const DEFAULT_SAFETY_MARGIN = 8;

/** The default minimum relative saving Auto requires. */
export const DEFAULT_MIN_SAVINGS_RATIO = 0.05;
