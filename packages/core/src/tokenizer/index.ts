/**
 * Tokenizer registry.
 *
 * WCO reports a token count as `exact` only when it comes from the model's real
 * vocabulary. Where a provider does not publish a JavaScript-usable tokenizer,
 * WCO uses the closest available BPE, marks the result `exact: false`, and names
 * the substitution in the tokenizer id so no caller can mistake the number for
 * ground truth. A character heuristic is never presented as an exact count.
 */
import type { TokenizerDescriptor } from "@wco-ai/adapter-sdk";

/** Encodings shipped by `gpt-tokenizer`, loaded lazily per encoding. */
export type EncodingId =
  | "o200k_base"
  | "o200k_harmony"
  | "cl100k_base"
  | "p50k_base"
  | "r50k_base";

/** A resolved tokenizer able to count tokens for a string. */
export interface Tokenizer {
  descriptor: TokenizerDescriptor;
  count(text: string): number;
}

type EncodeFn = (text: string) => number[];

const encoderCache = new Map<EncodingId, EncodeFn>();

/**
 * Dynamically import one encoding. Subpath imports keep browser bundles small:
 * a page that only targets GPT-4o never loads the older vocabularies.
 */
async function loadEncoder(encoding: EncodingId): Promise<EncodeFn> {
  const cached = encoderCache.get(encoding);
  if (cached) return cached;

  let mod: { encode: EncodeFn };
  switch (encoding) {
    case "o200k_base":
      mod = (await import("gpt-tokenizer/encoding/o200k_base")) as unknown as {
        encode: EncodeFn;
      };
      break;
    case "o200k_harmony":
      mod = (await import(
        "gpt-tokenizer/encoding/o200k_harmony"
      )) as unknown as { encode: EncodeFn };
      break;
    case "cl100k_base":
      mod = (await import("gpt-tokenizer/encoding/cl100k_base")) as unknown as {
        encode: EncodeFn;
      };
      break;
    case "p50k_base":
      mod = (await import("gpt-tokenizer/encoding/p50k_base")) as unknown as {
        encode: EncodeFn;
      };
      break;
    case "r50k_base":
      mod = (await import("gpt-tokenizer/encoding/r50k_base")) as unknown as {
        encode: EncodeFn;
      };
      break;
    default: {
      const exhaustive: never = encoding;
      throw new Error(`Unknown encoding: ${String(exhaustive)}`);
    }
  }

  encoderCache.set(encoding, mod.encode);
  return mod.encode;
}

/** A model entry in the registry. */
export interface ModelTokenizerEntry {
  /** Provider-qualified model id. */
  model: string;
  /** Human-readable label for the UI. */
  label: string;
  /** Provider family. */
  provider: string;
  /** Encoding WCO uses for this model. */
  encoding: EncodingId;
  /**
   * True only when `encoding` is the model's actual tokenizer. False means the
   * count is an approximation and must be surfaced as an estimate.
   */
  exact: boolean;
  /** Context window in tokens, used by the planner tool. */
  contextWindow: number;
  /** Why an approximation is being used, shown in the UI when `exact` is false. */
  approximationNote?: string;
}

/**
 * The model registry.
 *
 * OpenAI models use their real published vocabularies and are exact. Every other
 * provider is explicitly an approximation: Anthropic, Google, Meta, DeepSeek,
 * Mistral, and Qwen do not ship a JavaScript tokenizer that WCO can vendor
 * without a network download, so their counts are labeled estimates.
 */
export const MODEL_REGISTRY: readonly ModelTokenizerEntry[] = Object.freeze([
  // ---- OpenAI: exact ----
  {
    model: "openai/gpt-4o",
    label: "GPT-4o",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 128_000,
  },
  {
    model: "openai/gpt-4o-mini",
    label: "GPT-4o mini",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 128_000,
  },
  {
    model: "openai/gpt-4.1",
    label: "GPT-4.1",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 1_047_576,
  },
  {
    model: "openai/gpt-4.1-mini",
    label: "GPT-4.1 mini",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 1_047_576,
  },
  {
    model: "openai/gpt-4.1-nano",
    label: "GPT-4.1 nano",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 1_047_576,
  },
  {
    model: "openai/gpt-4-turbo",
    label: "GPT-4 Turbo",
    provider: "OpenAI",
    encoding: "cl100k_base",
    exact: true,
    contextWindow: 128_000,
  },
  {
    model: "openai/gpt-3.5-turbo",
    label: "GPT-3.5 Turbo",
    provider: "OpenAI",
    encoding: "cl100k_base",
    exact: true,
    contextWindow: 16_385,
  },
  {
    model: "openai/o3",
    label: "o3",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 200_000,
  },
  {
    model: "openai/o4-mini",
    label: "o4-mini",
    provider: "OpenAI",
    encoding: "o200k_base",
    exact: true,
    contextWindow: 200_000,
  },
  {
    model: "openai/gpt-oss-120b",
    label: "gpt-oss-120b",
    provider: "OpenAI",
    encoding: "o200k_harmony",
    exact: true,
    contextWindow: 131_072,
  },

  // ---- Non-OpenAI: approximations, clearly labeled ----
  {
    model: "anthropic/claude-opus-4",
    label: "Claude Opus 4",
    provider: "Anthropic",
    encoding: "o200k_base",
    exact: false,
    contextWindow: 200_000,
    approximationNote:
      "Anthropic does not publish a vendorable tokenizer. Counted with o200k_base as an approximation.",
  },
  {
    model: "anthropic/claude-sonnet-4",
    label: "Claude Sonnet 4",
    provider: "Anthropic",
    encoding: "o200k_base",
    exact: false,
    contextWindow: 200_000,
    approximationNote:
      "Anthropic does not publish a vendorable tokenizer. Counted with o200k_base as an approximation.",
  },
  {
    model: "anthropic/claude-haiku-3-5",
    label: "Claude Haiku 3.5",
    provider: "Anthropic",
    encoding: "o200k_base",
    exact: false,
    contextWindow: 200_000,
    approximationNote:
      "Anthropic does not publish a vendorable tokenizer. Counted with o200k_base as an approximation.",
  },
  {
    model: "google/gemini-2-5-pro",
    label: "Gemini 2.5 Pro",
    provider: "Google",
    encoding: "o200k_base",
    exact: false,
    contextWindow: 1_048_576,
    approximationNote:
      "Gemini uses a SentencePiece vocabulary that requires a server call to count exactly. Counted with o200k_base as an approximation.",
  },
  {
    model: "google/gemini-2-5-flash",
    label: "Gemini 2.5 Flash",
    provider: "Google",
    encoding: "o200k_base",
    exact: false,
    contextWindow: 1_048_576,
    approximationNote:
      "Gemini uses a SentencePiece vocabulary that requires a server call to count exactly. Counted with o200k_base as an approximation.",
  },
  {
    model: "deepseek/deepseek-v3",
    label: "DeepSeek V3",
    provider: "DeepSeek",
    encoding: "cl100k_base",
    exact: false,
    contextWindow: 64_000,
    approximationNote:
      "DeepSeek ships a Python-only tokenizer. Counted with cl100k_base as an approximation.",
  },
  {
    model: "deepseek/deepseek-r1",
    label: "DeepSeek R1",
    provider: "DeepSeek",
    encoding: "cl100k_base",
    exact: false,
    contextWindow: 64_000,
    approximationNote:
      "DeepSeek ships a Python-only tokenizer. Counted with cl100k_base as an approximation.",
  },
  {
    model: "meta/llama-3-3-70b",
    label: "Llama 3.3 70B",
    provider: "Meta",
    encoding: "cl100k_base",
    exact: false,
    contextWindow: 128_000,
    approximationNote:
      "Llama 3 uses a 128k TikToken vocabulary WCO does not vendor. Counted with cl100k_base as an approximation.",
  },
  {
    model: "mistral/mistral-large",
    label: "Mistral Large",
    provider: "Mistral",
    encoding: "cl100k_base",
    exact: false,
    contextWindow: 128_000,
    approximationNote:
      "Mistral uses Tekken/SentencePiece vocabularies WCO does not vendor. Counted with cl100k_base as an approximation.",
  },
  {
    model: "qwen/qwen-2-5-72b",
    label: "Qwen 2.5 72B",
    provider: "Alibaba",
    encoding: "cl100k_base",
    exact: false,
    contextWindow: 131_072,
    approximationNote:
      "Qwen ships a Python-only tokenizer. Counted with cl100k_base as an approximation.",
  },
]);

const REGISTRY_BY_MODEL = new Map(
  MODEL_REGISTRY.map((entry) => [entry.model, entry]),
);

/** Package version of the vendored tokenizer implementation, pinned in package.json. */
export const TOKENIZER_IMPL_VERSION = "gpt-tokenizer@3.4.0";

/** Look up a model entry. Returns undefined for unknown models. */
export function findModel(
  model: string | undefined,
): ModelTokenizerEntry | undefined {
  if (!model) return undefined;
  return REGISTRY_BY_MODEL.get(model);
}

/** All registered models, for UI selects and `/v1/compressors`. */
export function listModels(): readonly ModelTokenizerEntry[] {
  return MODEL_REGISTRY;
}

/**
 * The heuristic fallback used only when no model is supplied and no encoding has
 * been loaded. It is always reported as `exact: false` with the id
 * `heuristic-chars-v1` so it can never be mistaken for a real count.
 *
 * The divisor is deliberately conservative for structured data, which tokenizes
 * denser than prose because of punctuation.
 */
export function heuristicCount(text: string): number {
  if (text.length === 0) return 0;
  let punctuation = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isAlnum =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 32;
    if (!isAlnum) punctuation += 1;
  }
  const alnum = text.length - punctuation;
  return Math.max(1, Math.ceil(alnum / 3.8 + punctuation / 1.4));
}

/** The descriptor for the heuristic estimator. */
export const HEURISTIC_DESCRIPTOR: TokenizerDescriptor = Object.freeze({
  id: "heuristic-chars-v1",
  version: "1",
  exact: false,
  note: "No model was specified, or its encoding could not be loaded, so this is a character-based estimate rather than a token count. Choose a model for an exact or provider-approximated count.",
});

/** A tokenizer that never touches a vocabulary; always an estimate. */
export const heuristicTokenizer: Tokenizer = Object.freeze({
  descriptor: HEURISTIC_DESCRIPTOR,
  count: heuristicCount,
});

/**
 * Resolve a tokenizer for a model.
 *
 * Async because encodings load lazily. Unknown models fall back to the heuristic
 * estimator rather than guessing an encoding, because silently assuming a
 * vocabulary is exactly the kind of unverified claim WCO refuses to make.
 */
export async function resolveTokenizer(model?: string): Promise<Tokenizer> {
  const entry = findModel(model);
  if (!entry) return heuristicTokenizer;

  try {
    const encode = await loadEncoder(entry.encoding);
    const descriptor: TokenizerDescriptor = {
      id: entry.exact
        ? entry.encoding
        : `${entry.encoding}-approx-for-${entry.provider.toLowerCase()}`,
      version: TOKENIZER_IMPL_VERSION,
      exact: entry.exact,
      // An estimate must always travel with the reason it is an estimate,
      // otherwise a caller has no way to know which substitution was made.
      ...(entry.exact ? {} : { note: entry.approximationNote }),
    };
    return {
      descriptor,
      count: (text: string) => (text.length === 0 ? 0 : encode(text).length),
    };
  } catch {
    // A failed encoding load must degrade to a labeled estimate, never to a
    // silent exact-looking number.
    return heuristicTokenizer;
  }
}

/**
 * Synchronous tokenizer resolution for callers that cannot await. Returns a real
 * tokenizer only if its encoding was already loaded by a previous async call.
 */
export function resolveTokenizerSync(model?: string): Tokenizer {
  const entry = findModel(model);
  if (!entry) return heuristicTokenizer;
  const encode = encoderCache.get(entry.encoding);
  if (!encode) return heuristicTokenizer;
  return {
    descriptor: {
      id: entry.exact
        ? entry.encoding
        : `${entry.encoding}-approx-for-${entry.provider.toLowerCase()}`,
      version: TOKENIZER_IMPL_VERSION,
      exact: entry.exact,
      ...(entry.exact ? {} : { note: entry.approximationNote }),
    },
    count: (text: string) => (text.length === 0 ? 0 : encode(text).length),
  };
}

/** Warm a set of encodings so later synchronous counts are exact. */
export async function preloadEncodings(
  encodings: readonly EncodingId[],
): Promise<void> {
  await Promise.all(encodings.map((encoding) => loadEncoder(encoding)));
}
