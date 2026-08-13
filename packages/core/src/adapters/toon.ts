/**
 * TOON — Token-Oriented Object Notation.
 *
 * This adapter wraps the OFFICIAL implementation (`@toon-format/toon`) at a
 * pinned version. WCO does not reimplement TOON and does not create a dialect.
 * Specification: https://github.com/toon-format/spec (SPEC v4.1, MIT).
 * Implementation: https://github.com/toon-format/toon (MIT).
 *
 * TOON is a beta candidate here, not the product identity and not a presumed
 * winner. WCO's own measurements show it tying or losing to compact JSON and to
 * CSV on several common shapes, so it competes on measured results like every
 * other candidate.
 *
 * Two shapes are declined rather than silently mis-encoded, because WCO's
 * lossless claim must be literally true:
 *
 *  1. Payloads containing negative zero. TOON SPEC section 2 requires `-0` to
 *     normalize to `0`, so the round trip is not value-identical.
 *  2. Payloads containing a literal `__proto__`, `constructor`, or `prototype`
 *     key, which do not survive host-object normalization.
 */
import { assertOutputSize, WCOParseError } from "@wco-ai/adapter-sdk";
import type {
  AdapterOptions,
  AdapterResult,
  InputProfile,
  SupportResult,
  TargetProfile,
  WCOAdapter,
} from "@wco-ai/adapter-sdk";
import { decode as toonDecode, encode as toonEncode } from "@toon-format/toon";
import { reviveJson } from "./json-safe.js";

/** Exact upstream version this adapter is tested against. */
const TOON_IMPL_VERSION = "4.1.1";
const TOON_SPEC_VERSION = "4.1";

export const toonAdapter: WCOAdapter = {
  id: "toon",
  version: `1.0.0+toon.${TOON_IMPL_VERSION}`,
  category: "structured",
  loss: "lossless",
  status: "beta",
  title: "TOON",
  description:
    "Token-Oriented Object Notation. Declares array length and field names once, then emits indented rows. Strongest on uniform arrays of objects; frequently ties or loses to compact JSON on irregular data.",
  capabilities: {
    categories: ["structured"],
    shapes: [
      "uniform-object-array",
      "mixed-object-array",
      "nested-object",
      "flat-object",
      "primitive-array",
    ],
    deterministic: true,
    reversible: true,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 2_000_000,
  },
  provenance: {
    license: "MIT",
    source: "https://github.com/toon-format/toon",
    upstreamVersion: `@toon-format/toon@${TOON_IMPL_VERSION} (SPEC v${TOON_SPEC_VERSION})`,
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured") {
      return { supported: false, code: "wrong-category" };
    }
    if (profile.hasNonJsonValues) {
      return {
        supported: false,
        code: "non-json-values",
        reason:
          "TOON normalizes NaN, Infinity, dates, maps, and sets, which would break the lossless guarantee.",
      };
    }
    if (profile.hasHostileKeys) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason:
          "A reserved property name in the payload does not survive host-object normalization, so a lossless round trip cannot be guaranteed.",
      };
    }
    if (profile.hasNegativeZero) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason:
          "TOON SPEC section 2 requires negative zero to normalize to zero, so this payload cannot round-trip with value identity.",
      };
    }
    if (profile.baselineCharacters > this.capabilities.maxSafeInputCharacters) {
      return { supported: false, code: "too-large" };
    }
    void target;

    // TOON's advantage comes from amortizing a field list across rows. With
    // fewer than two uniform records there is nothing to amortize, and the
    // header is pure overhead.
    const confidence =
      profile.shape === "uniform-object-array" && profile.recordCount >= 3
        ? 0.85
        : profile.recordCount >= 2
          ? 0.5
          : 0.2;

    return { supported: true, confidence };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    // `supports()` already declines negative zero using the shared profile. This
    // second check exists because `compress` is a public entry point that a
    // caller could reach directly, and a lossless claim must never depend on the
    // caller having asked politely first.
    if (containsNegativeZero(input, 0, options.limits.maxDepth)) {
      throw new WCOParseError(
        "TOON normalizes negative zero to zero, so this payload cannot round-trip losslessly.",
      );
    }

    let output: string;
    try {
      output = toonEncode(input);
    } catch (error) {
      throw new WCOParseError(
        `TOON encoding rejected this payload: ${error instanceof Error ? error.message : "unknown reason"}`,
      );
    }
    assertOutputSize(output, options.limits);

    return {
      output,
      instructionText:
        "The data below is TOON. Each array header gives the element count in brackets and the field names in braces; the indented lines that follow are rows whose comma-separated cells map to those fields in order. Quoted cells are strings.",
      meta: { specVersion: TOON_SPEC_VERSION, implVersion: TOON_IMPL_VERSION },
    };
  },

  decompress(output: string, options: AdapterOptions): unknown {
    assertOutputSize(output, options.limits);
    let decoded: unknown;
    try {
      decoded = toonDecode(output);
    } catch (error) {
      throw new WCOParseError(
        `TOON decoding failed: ${error instanceof Error ? error.message : "unknown reason"}`,
      );
    }
    // Route the decoded value through the safe rebuilder so a decoded object can
    // never carry a polluting prototype into the caller's application.
    return reviveJson(JSON.stringify(decoded) ?? "null", options.limits);
  },
};

/**
 * Detect negative zero anywhere in a payload.
 *
 * `Object.is(-0, 0)` is false, which is the only reliable way to spot it, since
 * `-0 === 0` is true.
 */
function containsNegativeZero(
  value: unknown,
  depth: number,
  maxDepth: number,
): boolean {
  if (depth > maxDepth) return false;
  if (typeof value === "number") return Object.is(value, -0);
  if (Array.isArray(value)) {
    return value.some((item) =>
      containsNegativeZero(item, depth + 1, maxDepth),
    );
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (
        containsNegativeZero(
          (value as Record<string, unknown>)[key],
          depth + 1,
          maxDepth,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}
