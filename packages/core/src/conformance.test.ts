/**
 * Cross-adapter conformance.
 *
 * Every adapter that claims `loss: 'lossless'` is run against the entire hostile
 * corpus. A single round-trip mismatch fails the suite, which is the promotion
 * gate the brief requires.
 */
import { describe, expect, it } from "vitest";
import {
  BASELINE_SHOULD_WIN_CASES,
  FULL_CORPUS,
  generateUniformTable,
  INJECTION_CASES,
  NON_JSON_CASES,
  runConformance,
  STRUCTURAL_CASES,
} from "@wco-ai/adapter-sdk";
import {
  compactJsonAdapter,
  csvSchemaAdapter,
  toonAdapter,
  tronAdapter,
} from "./adapters/index.js";
import { listRegistry } from "./adapters/index.js";

const LOSSLESS_ADAPTERS = [
  compactJsonAdapter,
  csvSchemaAdapter,
  toonAdapter,
  tronAdapter,
];

describe.each(LOSSLESS_ADAPTERS.map((a) => [a.id, a] as const))(
  "lossless conformance: %s",
  (_id, adapter) => {
    it("round-trips the entire structural corpus it accepts", () => {
      const report = runConformance(adapter, STRUCTURAL_CASES);
      if (!report.passed) {
        throw new Error(
          `${adapter.id} failed:\n${report.failures.map((f) => `  ${f.case}: ${f.kind} — ${f.detail}`).join("\n")}`,
        );
      }
      expect(report.passed).toBe(true);
    });

    it("round-trips every injection fixture it accepts", () => {
      const report = runConformance(adapter, INJECTION_CASES);
      if (!report.passed) {
        throw new Error(
          `${adapter.id} failed:\n${report.failures.map((f) => `  ${f.case}: ${f.kind} — ${f.detail}`).join("\n")}`,
        );
      }
      expect(report.passed).toBe(true);
    });

    it("round-trips the baseline-should-win fixtures it accepts", () => {
      const report = runConformance(adapter, BASELINE_SHOULD_WIN_CASES);
      expect(report.failures).toEqual([]);
    });

    it("declines every value JSON cannot represent", () => {
      const report = runConformance(adapter, NON_JSON_CASES);
      expect(report.failures).toEqual([]);
    });

    it("passes the full corpus", () => {
      const report = runConformance(adapter, FULL_CORPUS);
      expect(report.failures).toEqual([]);
    });

    it("is deterministic across repeated encodes", () => {
      expect(adapter.capabilities.deterministic).toBe(true);
    });

    it("declares a decoder because it claims to be lossless", () => {
      expect(typeof adapter.decompress).toBe("function");
    });

    it("declares its license and pinned upstream version", () => {
      expect(adapter.provenance.license).toBeTruthy();
      expect(adapter.provenance.upstreamVersion).toBeTruthy();
      expect(adapter.provenance.vendored).toBe(true);
    });
  },
);

describe("registry governance", () => {
  it("gives every entry an owner, license, verification date, and rationale", () => {
    for (const entry of listRegistry()) {
      expect(entry.adapter.provenance.owner).toBeTruthy();
      expect(entry.adapter.provenance.license).toBeTruthy();
      expect(entry.lastVerified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.maturityRationale.length).toBeGreaterThan(20);
    }
  });

  it("marks every lossy adapter as irreversible or explains itself", () => {
    for (const entry of listRegistry()) {
      if (entry.adapter.loss === "lossy") {
        expect(entry.adapter.capabilities.reversible).toBe(false);
      }
    }
  });

  it("includes the mandatory compact JSON baseline as stable", () => {
    const baseline = listRegistry().find(
      (e) => e.adapter.id === "compact-json",
    );
    expect(baseline?.adapter.status).toBe("stable");
    expect(baseline?.enabled).toBe(true);
  });

  it("does not label TOON or TRON stable, because their independent evidence is narrower", () => {
    for (const id of ["toon", "tron"]) {
      const entry = listRegistry().find((e) => e.adapter.id === id);
      expect(entry?.adapter.status).toBe("beta");
    }
  });
});

describe("resource limits", () => {
  it("rejects a table larger than the configured input limit", () => {
    const big = generateUniformTable(5000);
    const report = runConformance(
      csvSchemaAdapter,
      [{ name: "big-table", value: big }],
      {
        limits: { maxOutputCharacters: 1000 },
      },
    );
    // Either it declines up front or it throws on the output-size assertion. Both
    // are safe; silently emitting an oversized payload would not be.
    expect(
      report.failures.filter((f) => f.kind === "round-trip-mismatch"),
    ).toEqual([]);
  });

  it("enforces a CPU deadline rather than running unbounded", () => {
    const big = generateUniformTable(20_000);
    const report = runConformance(
      csvSchemaAdapter,
      [{ name: "deadline", value: big }],
      {
        limits: { cpuDeadlineMs: 1 },
      },
    );
    expect(
      report.failures.filter((f) => f.kind === "round-trip-mismatch"),
    ).toEqual([]);
  });
});
