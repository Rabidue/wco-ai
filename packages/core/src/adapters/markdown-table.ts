/**
 * Markdown table — benchmark-only.
 *
 * Included so the Arena can measure the format many teams reach for by instinct.
 * It is honestly labeled lossy and excluded from Auto: a Markdown table cannot
 * express nesting, cannot distinguish the number 1 from the string "1", and
 * cannot represent a missing key differently from an empty cell.
 */
import {
  assertOutputSize,
  Deadline,
  findRecordArray,
  isJsonPrimitive,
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

export const markdownTableAdapter: WCOAdapter = {
  id: "markdown-table",
  version: "1.0.0",
  category: "structured",
  loss: "lossy",
  status: "beta",
  title: "Markdown table",
  description:
    "A pipe-delimited Markdown table. Familiar and readable, but it discards type information and cannot express nesting, so WCO treats it as lossy.",
  capabilities: {
    categories: ["structured"],
    shapes: ["uniform-object-array"],
    deterministic: true,
    reversible: false,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 2_000_000,
  },
  provenance: {
    license: "Apache-2.0",
    source: "https://github.github.com/gfm/#tables-extension-",
    upstreamVersion: "GitHub Flavored Markdown tables extension",
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured")
      return { supported: false, code: "wrong-category" };
    if (target.allowedLoss === "lossless") {
      return {
        supported: false,
        code: "loss-not-allowed",
        reason:
          "A Markdown table discards type information, so it cannot satisfy a lossless requirement.",
      };
    }
    if (profile.recordCount < 2 || !profile.flatRecords) {
      return { supported: false, code: "shape-unsupported" };
    }
    return { supported: true, confidence: 0.25 };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    const deadline = new Deadline(options.limits.cpuDeadlineMs);
    const records = findRecordArray(input);
    if (!records) throw new WCOParseError("Input is not an array of objects.");

    const columns: string[] = [];
    const seen = new Set<string>();
    for (const record of records) {
      deadline.check();
      for (const key of Object.keys(record)) {
        if (!seen.has(key)) {
          seen.add(key);
          columns.push(key);
        }
      }
    }

    const lines: string[] = [];
    lines.push(`| ${columns.map(escapeCell).join(" | ")} |`);
    lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
    for (const record of records) {
      deadline.check();
      const cells = columns.map((column) => {
        const value = record[column];
        if (value === undefined) return "";
        if (value === null) return "";
        if (!isJsonPrimitive(value))
          return escapeCell(JSON.stringify(value) ?? "");
        return escapeCell(String(value));
      });
      lines.push(`| ${cells.join(" | ")} |`);
    }

    const output = lines.join("\n");
    assertOutputSize(output, options.limits);
    return {
      output,
      instructionText: "The data below is a Markdown table.",
      warnings: [
        "A Markdown table cannot distinguish a number from a numeric string, null from an empty cell, or a missing key from an empty value. WCO reports this adapter as lossy.",
      ],
    };
  },
};

/** Escape a cell so its content cannot introduce a new column or row. */
function escapeCell(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, "<br>");
}
