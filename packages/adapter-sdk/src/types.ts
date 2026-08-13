/**
 * WCO AI adapter contract.
 *
 * Every compressor that WCO can select must implement this interface and
 * declare its capabilities honestly. The router never trusts a caller-supplied
 * module path, package name, command, or URL: only compiled, allowlisted
 * adapters can be selected.
 */

/** Loss model of a transformation. */
export type LossModel = "lossless" | "lossy";

/** Broad payload family an adapter operates on. */
export type AdapterCategory =
  | "structured"
  | "text"
  | "code"
  | "rag"
  | "agent-memory";

/**
 * Maturity label. Only `stable` and `beta` adapters may be chosen by Auto, and
 * `beta` only inside benchmark cells where evidence clears the gates.
 */
export type MaturityStatus = "stable" | "beta" | "experimental" | "disabled";

/** Optimization objective used to rank eligible candidates. */
export type Objective = "tokens" | "latency" | "cost" | "balanced";

/** Selection strategy. */
export type Strategy = "auto" | "pinned" | "baseline";

/** Shape classification produced by the profiler. */
export type PayloadShape =
  | "uniform-object-array"
  | "mixed-object-array"
  | "primitive-array"
  | "nested-object"
  | "flat-object"
  | "scalar"
  | "empty"
  | "text"
  | "code"
  | "unknown";

/**
 * Structural description of the input, computed once and shared by every
 * candidate so adapters do not each re-walk the payload.
 */
export interface InputProfile {
  /** Detected category of the payload. */
  category: AdapterCategory;
  /** Detected structural shape. */
  shape: PayloadShape;
  /** Number of characters of the canonical baseline serialization. */
  baselineCharacters: number;
  /** Number of nodes (objects, arrays, primitives) walked. */
  nodeCount: number;
  /** Maximum nesting depth observed. */
  maxDepth: number;
  /** For array payloads, the number of records. */
  recordCount: number;
  /**
   * For arrays of objects, the union of keys across records, and whether every
   * record carried exactly the same key set in the same order.
   */
  keyUnion: readonly string[];
  /** True when every record has an identical key set. */
  uniformKeys: boolean;
  /** True when every leaf under the records is a primitive (no nested objects). */
  flatRecords: boolean;
  /** True when any string value contains a character that commonly needs escaping. */
  hasDelimiterRisk: boolean;
  /** True when any string value contains a newline. */
  hasNewlines: boolean;
  /** True when any value is a non-finite number, bigint, Date, Map, Set, or class instance. */
  hasNonJsonValues: boolean;
  /**
   * True when any numeric leaf is negative zero. Tracked separately because
   * several notations normalize `-0` to `0`, which breaks value identity even
   * though `-0 === 0` is true in JavaScript.
   */
  hasNegativeZero: boolean;
  /** True when the payload contains a key that could pollute a prototype. */
  hasHostileKeys: boolean;
  /** Longest single string value length. */
  longestStringLength: number;
  /** Ratio of numeric leaves to all leaves, 0..1. */
  numericLeafRatio: number;
}

/** Information about the model/tokenizer the optimization targets. */
export interface TargetProfile {
  /** Provider-qualified model id, e.g. `openai/gpt-4o-2024-08-06`. May be unknown. */
  model?: string;
  /** Tokenizer id resolved for the model. */
  tokenizer: TokenizerDescriptor;
  /** Task the payload participates in, used for evidence lookup. */
  task?: string;
  /** Maximum loss the caller authorized. */
  allowedLoss: LossModel;
  /** Ranking objective. */
  objective: Objective;
}

/** Identity of the tokenizer used to produce counts. */
export interface TokenizerDescriptor {
  id: string;
  version?: string;
  /**
   * True only when counts come from a real BPE/tokenizer implementation.
   * False means the number is a heuristic estimate and must be labeled as one.
   */
  exact: boolean;
}

/** Resource ceilings enforced before and during a transformation. */
export interface ResourceLimits {
  maxInputCharacters: number;
  maxOutputCharacters: number;
  maxNodes: number;
  maxDepth: number;
  maxDeclaredArrayLength: number;
  cpuDeadlineMs: number;
}

/** Result of asking an adapter whether it can handle a payload. */
export interface SupportResult {
  supported: boolean;
  /** Machine-readable reason when unsupported. */
  code?: SupportRejectionCode;
  /** Human-readable, non-echoing explanation. */
  reason?: string;
  /**
   * Adapter's own confidence, 0..1, that it will beat the baseline for this
   * profile. The router uses this only to order work, never as evidence.
   */
  confidence?: number;
}

export type SupportRejectionCode =
  | "wrong-category"
  | "shape-unsupported"
  | "non-json-values"
  | "loss-not-allowed"
  | "too-large"
  | "too-deep"
  | "too-many-nodes"
  | "runtime-unavailable"
  | "status-disabled"
  | "no-evidence"
  | "delimiter-risk";

/** Options handed to an adapter for a single transformation. */
export interface AdapterOptions {
  profile: InputProfile;
  target: TargetProfile;
  limits: ResourceLimits;
  /** Adapter-specific settings, validated by the adapter itself. */
  settings?: Readonly<Record<string, unknown>>;
}

/** Output of a single adapter transformation. */
export interface AdapterResult {
  /** The transformed payload as a string ready to embed in a prompt. */
  output: string;
  /**
   * Tokens of instruction text the model needs in order to read this format.
   * Counted against the saving. Zero for formats that need no explanation.
   */
  instructionText?: string;
  /** Non-fatal warnings. Must not echo payload content. */
  warnings?: readonly string[];
  /** Adapter-specific metadata safe to log (no payload content). */
  meta?: Readonly<Record<string, string | number | boolean>>;
}

/** Provenance and licensing of the underlying implementation. */
export interface AdapterProvenance {
  /** SPDX identifier of the implementation's license. */
  license: string;
  /** Upstream project or specification URL. */
  source: string;
  /** Exact upstream version or commit this adapter targets. */
  upstreamVersion: string;
  /** Who owns this adapter inside WCO. */
  owner: string;
  /** True when the implementation ships inside this package (no runtime download). */
  vendored: boolean;
}

/** Capability declaration used by the registry and `/v1/compressors`. */
export interface AdapterCapabilities {
  categories: readonly AdapterCategory[];
  shapes: readonly PayloadShape[];
  /** True when identical input plus options always yields identical output. */
  deterministic: boolean;
  /** True when `decompress` is implemented and round-trip verified. */
  reversible: boolean;
  /** True when the adapter runs in a browser without extra runtime. */
  browserSafe: boolean;
  /** True when the adapter requires a non-JS runtime or model weights. */
  requiresIsolatedWorker: boolean;
  /** Adapter-specific safe ceilings, merged with router limits. */
  maxSafeInputCharacters: number;
}

/**
 * The adapter interface.
 *
 * `supports` must be cheap and must not throw. `compress` may throw; the router
 * treats a throw as a failed candidate and falls back to the baseline.
 */
export interface WCOAdapter {
  readonly id: string;
  readonly version: string;
  readonly category: AdapterCategory;
  readonly loss: LossModel;
  readonly status: MaturityStatus;
  readonly title: string;
  readonly description: string;
  readonly capabilities: AdapterCapabilities;
  readonly provenance: AdapterProvenance;
  supports(profile: InputProfile, target: TargetProfile): SupportResult;
  compress(input: unknown, options: AdapterOptions): AdapterResult;
  decompress?(output: string, options: AdapterOptions): unknown;
}

/** Error thrown when a payload violates a declared limit. */
export class WCOLimitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WCOLimitError";
    this.code = code;
  }
}

/** Error thrown when an adapter receives input it cannot parse. */
export class WCOParseError extends Error {
  readonly code = "parse-error";
  constructor(message: string) {
    super(message);
    this.name = "WCOParseError";
  }
}
