/**
 * Compact JSON — the mandatory baseline.
 *
 * Every optimization is measured against this adapter and against the caller's
 * untouched input. The brief is explicit that keeping compact JSON is a valid and
 * often correct decision, so this adapter is a first-class competitor that can
 * and does win Auto, not a straw man.
 */
import {
  assertOutputSize,
  isPlainObject,
  WCOParseError,
} from "@wco-ai/adapter-sdk";
import type {
  AdapterOptions,
  AdapterResult,
  InputProfile,
  SupportResult,
  TargetProfile,
  WCOAdapter,
} from "@wco-ai/adapter-sdk";
import { reviveJson } from "./json-safe.js";

export const compactJsonAdapter: WCOAdapter = {
  id: "compact-json",
  version: "1.0.0",
  category: "structured",
  loss: "lossless",
  status: "stable",
  title: "Compact JSON",
  description:
    "JSON with all insignificant whitespace removed. The universal control every other candidate must beat.",
  capabilities: {
    categories: ["structured"],
    shapes: [
      "uniform-object-array",
      "mixed-object-array",
      "primitive-array",
      "nested-object",
      "flat-object",
      "scalar",
      "empty",
    ],
    deterministic: true,
    reversible: true,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 5_000_000,
  },
  provenance: {
    license: "Apache-2.0",
    source: "https://www.rfc-editor.org/rfc/rfc8259",
    upstreamVersion: "RFC 8259",
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured") {
      return {
        supported: false,
        code: "wrong-category",
        reason: "Baseline handles structured data.",
      };
    }
    if (profile.hasNonJsonValues) {
      return {
        supported: false,
        code: "non-json-values",
        reason: "Input contains values JSON cannot represent without loss.",
      };
    }
    void target;
    // The baseline is always eligible for structured data. Confidence is not
    // "will I win" but "am I safe": it is always safe.
    return { supported: true, confidence: 1 };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    const output = stringifyStrict(input);
    assertOutputSize(output, options.limits);
    return { output };
  },

  decompress(output: string, options: AdapterOptions): unknown {
    assertOutputSize(output, options.limits);
    return reviveJson(output, options.limits);
  },
};

/**
 * `JSON.stringify` that refuses to silently drop information.
 *
 * Plain `JSON.stringify` deletes `undefined` object properties, converts
 * `undefined` array items to `null`, and calls `toJSON`, all of which would make
 * a "lossless" claim false. This walks the value and throws instead.
 */
export function stringifyStrict(value: unknown): string {
  const parts: string[] = [];
  write(value, parts);
  return parts.join("");
}

function write(value: unknown, out: string[]): void {
  if (value === null) {
    out.push("null");
    return;
  }
  const type = typeof value;
  if (type === "string") {
    out.push(JSON.stringify(value));
    return;
  }
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new WCOParseError(
        "Input contains a non-finite number, which JSON cannot represent.",
      );
    }
    out.push(String(value));
    return;
  }
  if (type === "boolean") {
    out.push(value ? "true" : "false");
    return;
  }
  if (Array.isArray(value)) {
    out.push("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out.push(",");
      const item = value[i];
      if (item === undefined) {
        throw new WCOParseError(
          "Input contains an undefined array item, which JSON cannot represent.",
        );
      }
      write(item, out);
    }
    out.push("]");
    return;
  }
  if (isPlainObject(value)) {
    out.push("{");
    let first = true;
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child === undefined) {
        throw new WCOParseError(
          "Input contains an undefined property value, which JSON cannot represent.",
        );
      }
      if (!first) out.push(",");
      first = false;
      out.push(JSON.stringify(key), ":");
      write(child, out);
    }
    out.push("}");
    return;
  }
  throw new WCOParseError(
    "Input contains a value type JSON cannot represent without loss.",
  );
}
