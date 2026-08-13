/**
 * YAML — benchmark-only.
 *
 * The brief classifies YAML as benchmark-only "because typing and parsing can be
 * ambiguous". WCO honors that: this adapter emits a deliberately narrow, safe
 * YAML subset for Arena comparison, declares itself lossy, and is excluded from
 * Auto by the registry.
 *
 * It is labeled lossy rather than lossless for an honest reason: a YAML consumer
 * other than WCO's own reader may apply YAML 1.1 type coercion, in which
 * unquoted `yes`, `no`, `on`, `off`, and `y` become booleans and `1:30` becomes
 * a sexagesimal number. WCO's own reader is not the one that matters when the
 * text is handed to a model, so the guarantee cannot be made.
 */
import {
  assertOutputSize,
  Deadline,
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

/** Strings YAML 1.1 readers may reinterpret as another type. */
const AMBIGUOUS = new Set([
  "y",
  "Y",
  "yes",
  "Yes",
  "YES",
  "n",
  "N",
  "no",
  "No",
  "NO",
  "true",
  "True",
  "TRUE",
  "false",
  "False",
  "FALSE",
  "on",
  "On",
  "ON",
  "off",
  "Off",
  "OFF",
  "null",
  "Null",
  "NULL",
  "~",
  "",
]);

export const yamlAdapter: WCOAdapter = {
  id: "yaml",
  version: "1.0.0",
  category: "structured",
  loss: "lossy",
  status: "beta",
  title: "YAML",
  description:
    "Indentation-based human-readable notation. Included for Arena comparison only: YAML type coercion rules make it unsafe as an automatic choice.",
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
    reversible: false,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 2_000_000,
  },
  provenance: {
    license: "Apache-2.0",
    source: "https://yaml.org/spec/1.2.2/",
    upstreamVersion: "YAML 1.2.2 safe subset (WCO emitter)",
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured")
      return { supported: false, code: "wrong-category" };
    if (profile.hasNonJsonValues)
      return { supported: false, code: "non-json-values" };
    if (target.allowedLoss === "lossless") {
      return {
        supported: false,
        code: "loss-not-allowed",
        reason:
          "YAML type coercion makes it unsafe under a lossless requirement.",
      };
    }
    return { supported: true, confidence: 0.3 };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    const deadline = new Deadline(options.limits.cpuDeadlineMs);
    const lines: string[] = [];
    writeNode(input, 0, lines, deadline, options.limits.maxDepth);
    const output = lines.join("\n");
    assertOutputSize(output, options.limits);
    return {
      output,
      instructionText: "The data below is YAML.",
      warnings: [
        "YAML is emitted for comparison only. Quoting is conservative, but a downstream YAML 1.1 reader may still coerce types, so WCO does not treat this as a lossless representation.",
      ],
    };
  },
};

function writeNode(
  value: unknown,
  indent: number,
  lines: string[],
  deadline: Deadline,
  maxDepth: number,
): void {
  deadline.check();
  if (indent / 2 > maxDepth)
    throw new WCOParseError("Input exceeds the depth limit.");
  const pad = " ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}[]`);
      return;
    }
    for (const item of value) {
      if (isContainer(item)) {
        lines.push(`${pad}-`);
        writeNode(item, indent + 2, lines, deadline, maxDepth);
      } else {
        lines.push(`${pad}- ${scalar(item)}`);
      }
    }
    return;
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      lines.push(`${pad}{}`);
      return;
    }
    for (const key of keys) {
      const child = value[key];
      if (isContainer(child)) {
        lines.push(`${pad}${scalar(key)}:`);
        writeNode(child, indent + 2, lines, deadline, maxDepth);
      } else {
        lines.push(`${pad}${scalar(key)}: ${scalar(child)}`);
      }
    }
    return;
  }

  lines.push(`${pad}${scalar(value)}`);
}

function isContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return false;
}

/** Emit a scalar, quoting whenever a reader could reinterpret it. */
function scalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new WCOParseError("Non-finite numbers cannot be represented.");
    return String(value);
  }
  const text = String(value);
  if (
    AMBIGUOUS.has(text) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(text) ||
    /[:#]\s/.test(text) ||
    /^\s|\s$/.test(text) ||
    /[\n\r\t]/.test(text) ||
    /^[-+]?[0-9.]/.test(text)
  ) {
    return JSON.stringify(text);
  }
  return text;
}
