/**
 * @wco-ai/core — WCO AI, Word & Context Optimization.
 *
 * Use fewer tokens. Keep the context.
 *
 * This package makes no network requests, requires no API key, sends no
 * telemetry, downloads no code at runtime, and never executes caller-supplied
 * modules. Everything it does happens in the calling process.
 *
 * ```ts
 * import { wco } from '@wco-ai/core';
 *
 * const result = await wco.compress(jsonPayload);
 * console.log(result.output);
 * ```
 */
import { resolveLimits, WCOParseError } from "@wco-ai/adapter-sdk";
import type { AdapterOptions, TargetProfile } from "@wco-ai/adapter-sdk";
import { profileInput } from "@wco-ai/adapter-sdk";
import { findEntry, listRegistry } from "./adapters/index.js";
import { analyze, compare, optimize } from "./router.js";
import { resolveTokenizer } from "./tokenizer/index.js";
import type { CompressionResult, OptimizeOptions } from "./types.js";

/** Options for reversing a transformation. */
export interface DecompressOptions {
  /** Adapter id that produced the text. Required: WCO does not guess a format. */
  adapter: string;
  /** Expected adapter version. When supplied and mismatched, the call is refused. */
  version?: string;
  model?: string;
  limits?: OptimizeOptions["limits"];
}

/**
 * Reverse a transformation.
 *
 * The adapter must be named explicitly. WCO deliberately does not sniff the
 * format, because guessing wrong on untrusted text is how parsers become attack
 * surfaces.
 */
export async function decompress(
  text: string,
  options: DecompressOptions,
): Promise<unknown> {
  const entry = findEntry(options.adapter);
  if (!entry) {
    throw new WCOParseError(
      "Unknown adapter. WCO only decodes formats in its compiled allowlist.",
    );
  }
  if (!entry.enabled) {
    throw new WCOParseError("That adapter is currently disabled.");
  }
  if (options.version && options.version !== entry.adapter.version) {
    throw new WCOParseError(
      "Adapter version mismatch. Refusing to decode text produced by a different version.",
    );
  }
  const decoder = entry.adapter.decompress;
  if (typeof decoder !== "function") {
    throw new WCOParseError("That adapter is not reversible.");
  }

  const limits = resolveLimits(options.limits);
  const tokenizer = await resolveTokenizer(options.model);
  const target: TargetProfile = {
    model: options.model,
    tokenizer: tokenizer.descriptor,
    allowedLoss: "lossless",
    objective: "balanced",
  };
  const adapterOptions: AdapterOptions = {
    // The profile describes the *encoded* text here, which decoders do not read,
    // but the contract requires one.
    profile: profileInput(text, limits, {
      category: "text",
      baselineCharacters: text.length,
    }),
    target,
    limits,
  };
  return decoder.call(entry.adapter, text, adapterOptions);
}

/** Public description of one installed adapter, safe to expose over the API. */
export interface CompressorInfo {
  id: string;
  version: string;
  title: string;
  description: string;
  category: string;
  loss: string;
  status: string;
  license: string;
  source: string;
  upstreamVersion: string;
  enabled: boolean;
  reversible: boolean;
  browserSafe: boolean;
  deterministic: boolean;
  autoEligible: boolean;
  lastVerified: string;
  evidence: readonly string[];
  maturityRationale: string;
  maxSafeInputCharacters: number;
}

/** List every installed adapter with its governance metadata. */
export function listCompressors(): CompressorInfo[] {
  return listRegistry().map((entry) => ({
    id: entry.adapter.id,
    version: entry.adapter.version,
    title: entry.adapter.title,
    description: entry.adapter.description,
    category: entry.adapter.category,
    loss: entry.adapter.loss,
    status: entry.adapter.status,
    license: entry.adapter.provenance.license,
    source: entry.adapter.provenance.source,
    upstreamVersion: entry.adapter.provenance.upstreamVersion,
    enabled: entry.enabled,
    reversible: entry.adapter.capabilities.reversible,
    browserSafe: entry.adapter.capabilities.browserSafe,
    deterministic: entry.adapter.capabilities.deterministic,
    autoEligible:
      entry.enabled &&
      (entry.adapter.status === "stable" || entry.adapter.status === "beta") &&
      entry.adapter.loss === "lossless",
    lastVerified: entry.lastVerified,
    evidence: entry.evidence,
    maturityRationale: entry.maturityRationale,
    maxSafeInputCharacters: entry.adapter.capabilities.maxSafeInputCharacters,
  }));
}

/**
 * The simple lossless path.
 *
 * Equivalent to `optimize` with `kind: 'structured'` and `allowedLoss:
 * 'lossless'`, which are also the defaults. It exists so the first line of a
 * developer's first example stays short.
 */
export async function compress(
  value: unknown,
  options: Omit<OptimizeOptions, "allowedLoss" | "kind"> = {},
): Promise<CompressionResult> {
  return optimize(value, {
    ...options,
    kind: "structured",
    allowedLoss: "lossless",
  });
}

/** The WCO facade, matching the documented developer experience. */
export const wco = {
  optimize,
  compress,
  compare,
  analyze,
  decompress,
  listCompressors,
} as const;

export { analyze, compare, optimize };
export { listRegistry, findEntry } from "./adapters/index.js";
export {
  compactJsonAdapter,
  csvSchemaAdapter,
  markdownTableAdapter,
  toonAdapter,
  tronAdapter,
  yamlAdapter,
} from "./adapters/index.js";
export {
  listModels,
  findModel,
  resolveTokenizer,
  preloadEncodings,
  MODEL_REGISTRY,
} from "./tokenizer/index.js";
export type {
  ModelTokenizerEntry,
  Tokenizer,
  EncodingId,
} from "./tokenizer/index.js";
export * from "./cache/index.js";
export * from "./agent/index.js";
export * from "./types.js";
export type {
  AdapterCategory,
  InputProfile,
  LossModel,
  MaturityStatus,
  Objective,
  ResourceLimits,
  SupportResult,
  TokenizerDescriptor,
  WCOAdapter,
} from "@wco-ai/adapter-sdk";
export {
  WCOLimitError,
  WCOParseError,
  DEFAULT_LIMITS,
} from "@wco-ai/adapter-sdk";
