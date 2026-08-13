/**
 * The adapter registry.
 *
 * This is a compiled, server-controlled allowlist. A caller selects an adapter
 * by its declared id and nothing else: never by module path, package name,
 * command, URL, or executable. Adding an adapter requires a code change,
 * a conformance run, and a release.
 */
import type { MaturityStatus, WCOAdapter } from "@wco-ai/adapter-sdk";
import { compactJsonAdapter } from "./compact-json.js";
import { csvSchemaAdapter } from "./csv-schema.js";
import { toonAdapter } from "./toon.js";
import { tronAdapter } from "./tron.js";
import { yamlAdapter } from "./yaml.js";
import { markdownTableAdapter } from "./markdown-table.js";

/** Registry entry with the governance metadata the brief requires. */
export interface RegistryEntry {
  adapter: WCOAdapter;
  /**
   * Kill switch. When false the adapter cannot be selected by any path,
   * including an explicit pin, and `/v1/compressors` reports it disabled.
   */
  enabled: boolean;
  /** Date of the most recent WCO conformance run, ISO 8601. */
  lastVerified: string;
  /** Models and tasks for which WCO has its own measured evidence. */
  evidence: readonly string[];
  /** Why this adapter carries its maturity label. */
  maturityRationale: string;
}

/**
 * Adapters shipped in `@wco-ai/core`.
 *
 * Everything here is pure TypeScript, dependency-light, browser-safe, and runs
 * with no network access. Research implementations that need Python, Rust, or
 * model weights are deliberately absent: they belong in isolated workers, not in
 * a package that runs inside a customer's browser.
 */
export const REGISTRY: readonly RegistryEntry[] = Object.freeze([
  {
    adapter: compactJsonAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: ["all shapes: mandatory control"],
    maturityRationale:
      "Stable. The mandatory baseline. Defined by RFC 8259 and implemented without third-party code.",
  },
  {
    adapter: csvSchemaAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: ["flat uniform tables: WCO-reproduced"],
    maturityRationale:
      "Stable for flat uniform tables only. The type sidecar is what makes the round trip lossless; plain CSV would not qualify.",
  },
  {
    adapter: toonAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: ["uniform object arrays: WCO-reproduced token counts"],
    maturityRationale:
      "Beta. Uses the official pinned implementation and passes WCO round-trip and injection fixtures, but independent agentic benchmarking (arXiv:2605.29676v2) reports accuracy costs and multi-turn parsing cascades, so it is never a default.",
  },
  {
    adapter: tronAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: ["repeated object shapes: WCO-reproduced token counts"],
    maturityRationale:
      "Beta. Implemented from the official specification using its provably-safe class-promotion rule. Independent benchmarking reports the strongest token reduction of the agentic notations tested, but also an accuracy cost, so it must earn each selection on measured results.",
  },
  {
    adapter: yamlAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: [],
    maturityRationale:
      "Benchmark-only. Included so the Arena can compare a human-readable notation, but never eligible for Auto because YAML typing and parsing are ambiguous.",
  },
  {
    adapter: markdownTableAdapter,
    enabled: true,
    lastVerified: "2026-08-12",
    evidence: [],
    maturityRationale:
      "Benchmark-only. Markdown tables lose type information and cannot round-trip, so they are labeled lossy and excluded from Auto.",
  },
]);

const BY_ID = new Map(REGISTRY.map((entry) => [entry.adapter.id, entry]));

/** All registry entries, including disabled ones, for `/v1/compressors`. */
export function listRegistry(): readonly RegistryEntry[] {
  return REGISTRY;
}

/** Look up one entry by id. Returns undefined for an unknown id. */
export function findEntry(id: string): RegistryEntry | undefined {
  return BY_ID.get(id);
}

/** Adapters currently selectable, honoring the kill switch. */
export function enabledAdapters(): readonly WCOAdapter[] {
  return REGISTRY.filter(
    (entry) => entry.enabled && entry.adapter.status !== "disabled",
  ).map((entry) => entry.adapter);
}

/**
 * Adapters Auto may consider.
 *
 * Only `stable` and `beta` adapters qualify. Experimental adapters require an
 * explicit opt-in, and benchmark-only adapters are never eligible.
 */
export function autoEligibleAdapters(
  options: { includeExperimental?: boolean } = {},
): readonly WCOAdapter[] {
  const allowed: MaturityStatus[] = options.includeExperimental
    ? ["stable", "beta", "experimental"]
    : ["stable", "beta"];
  return enabledAdapters().filter((adapter) =>
    allowed.includes(adapter.status),
  );
}

/** The mandatory baseline, always present. */
export const BASELINE_ADAPTER = compactJsonAdapter;

export {
  compactJsonAdapter,
  csvSchemaAdapter,
  markdownTableAdapter,
  toonAdapter,
  tronAdapter,
  yamlAdapter,
};
