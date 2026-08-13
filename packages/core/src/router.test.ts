/**
 * Router behavior tests.
 *
 * These encode the promises WCO makes on its homepage. If any of them fails, the
 * marketing copy has become untrue.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { generateUniformTable } from "@wco-ai/adapter-sdk";
import { analyze, optimize } from "./router.js";
import { compress, decompress, listCompressors } from "./index.js";
import { preloadEncodings } from "./tokenizer/index.js";

const MODEL = "openai/gpt-4o";

beforeAll(async () => {
  // Warm the exact tokenizer so token assertions are exact, not heuristic.
  await preloadEncodings(["o200k_base", "cl100k_base"]);
});

describe("Auto always measures the baseline", () => {
  it("keeps the baseline for a tiny payload", async () => {
    const result = await optimize({ ok: true }, { model: MODEL });
    expect(result.bypassed).toBe(true);
    expect(result.selected.id).toBe("compact-json");
    expect(result.netTokensSaved).toBe(0);
  });

  it("keeps the baseline for a single record", async () => {
    const result = await optimize([{ id: 1, name: "Ada" }], { model: MODEL });
    expect(result.bypassed).toBe(true);
  });

  it("keeps the baseline for one large string", async () => {
    const result = await optimize({ body: "x".repeat(4000) }, { model: MODEL });
    expect(result.bypassed).toBe(true);
    expect(result.reason).toBeTruthy();
  });

  it("keeps the baseline for deeply irregular data", async () => {
    let nested: unknown = { leaf: true };
    for (let i = 0; i < 12; i += 1) nested = { level: i, child: nested };
    const result = await optimize(nested, { model: MODEL });
    expect(result.bypassed).toBe(true);
  });

  it("explains in plain language why it kept the baseline", async () => {
    const result = await optimize({ ok: true }, { model: MODEL });
    expect(result.reason.length).toBeGreaterThan(30);
    expect(result.reason).not.toMatch(/undefined|NaN|\[object/);
  });

  it("reports the baseline as a real competitor in the result", async () => {
    const result = await optimize(generateUniformTable(50), { model: MODEL });
    expect(result.baseline.id).toBe("compact-json");
    expect(result.baseline.tokens).toBeGreaterThan(0);
  });
});

describe("Auto wins only when the win is real", () => {
  it("beats the baseline on a large uniform table", async () => {
    const result = await optimize(generateUniformTable(200), { model: MODEL });
    expect(result.bypassed).toBe(false);
    expect(result.netTokensSaved).toBeGreaterThan(0);
    expect(result.outputTokens).toBeLessThan(result.inputTokens as number);
  });

  it("subtracts instruction overhead from the reported saving", async () => {
    const result = await optimize(generateUniformTable(200), { model: MODEL });
    const gross =
      (result.inputTokens as number) - (result.outputTokens as number);
    const net = result.netTokensSaved as number;
    expect(net).toBe(gross - (result.instructionTokens as number));
    expect(result.instructionTokens).toBeGreaterThan(0);
  });

  it("verifies the round trip before letting a candidate win", async () => {
    const result = await optimize(generateUniformTable(200), { model: MODEL });
    expect(result.roundTrip?.verified).toBe(true);
  });

  it("respects an explicit safety margin", async () => {
    const table = generateUniformTable(200);
    const permissive = await optimize(table, { model: MODEL });
    const strict = await optimize(table, {
      model: MODEL,
      minNetSavingsRatio: 0.99,
    });
    expect(permissive.bypassed).toBe(false);
    expect(strict.bypassed).toBe(true);
  });

  it("lists every alternative, including the ones it rejected", async () => {
    const result = await optimize(generateUniformTable(100), { model: MODEL });
    expect(result.alternatives.length).toBeGreaterThan(1);
    const rejected = result.alternatives.filter((a) => !a.eligible);
    for (const candidate of rejected) {
      expect(candidate.rejectedReason).toBeTruthy();
    }
  });
});

describe("loss policy", () => {
  it("refuses lossy adapters under the default lossless setting", async () => {
    const result = await optimize(generateUniformTable(100), { model: MODEL });
    const lossyWinner = result.selected.loss === "lossy";
    expect(lossyWinner).toBe(false);
  });

  it("records why each lossy adapter was excluded", async () => {
    const result = await optimize(generateUniformTable(100), { model: MODEL });
    const yaml = result.alternatives.find((a) => a.id === "yaml");
    expect(yaml?.eligible).toBe(false);
    expect(yaml?.rejectedReason).toMatch(/lossy|lossless/i);
  });

  it("allows a lossy candidate only when loss is explicitly permitted", async () => {
    const result = await optimize(generateUniformTable(100), {
      model: MODEL,
      allowedLoss: "lossy",
    });
    const yaml = result.alternatives.find((a) => a.id === "yaml");
    expect(yaml?.eligible).toBe(true);
  });
});

describe("tokenizer honesty", () => {
  it("marks OpenAI counts exact", async () => {
    const result = await optimize(generateUniformTable(20), {
      model: "openai/gpt-4o",
    });
    expect(result.tokenizer?.exact).toBe(true);
    expect(result.tokenizer?.id).toBe("o200k_base");
  });

  it("marks Anthropic counts as estimates and says so in a warning", async () => {
    const result = await optimize(generateUniformTable(20), {
      model: "anthropic/claude-sonnet-4",
    });
    expect(result.tokenizer?.exact).toBe(false);
    expect(result.warnings.some((w) => /estimate/i.test(w))).toBe(true);
  });

  it("falls back to a labeled heuristic when no model is given", async () => {
    const result = await optimize(generateUniformTable(20));
    expect(result.tokenizer?.exact).toBe(false);
    expect(result.tokenizer?.id).toBe("heuristic-chars-v1");
    expect(result.warnings.some((w) => /estimate/i.test(w))).toBe(true);
  });

  it("falls back to a labeled heuristic for an unknown model", async () => {
    const result = await optimize(generateUniformTable(20), {
      model: "acme/does-not-exist",
    });
    expect(result.tokenizer?.exact).toBe(false);
  });
});

describe("pinned adapters", () => {
  it("honors an explicit pin", async () => {
    const result = await optimize(generateUniformTable(100), {
      model: MODEL,
      adapter: "toon",
    });
    expect(result.selected.id).toBe("toon");
  });

  it("shows when a pinned adapter loses to the baseline", async () => {
    const result = await optimize([{ id: 1 }], {
      model: MODEL,
      adapter: "toon",
    });
    // Two records minimum; a single record cannot amortize, so the pin bypasses.
    expect(result.bypassed).toBe(true);
    expect(result.reason).toBeTruthy();
  });

  it("refuses an unknown adapter id instead of guessing", async () => {
    const result = await optimize(generateUniformTable(100), {
      model: MODEL,
      adapter: "definitely-not-real",
    });
    expect(result.bypassed).toBe(true);
    expect(result.warnings.join(" ")).toMatch(/allowlist/i);
  });

  it("refuses a module path, package name, or URL as an adapter id", async () => {
    for (const hostile of [
      "../../../etc/passwd",
      "node:child_process",
      "https://evil.example/adapter.js",
      "file:///tmp/x.js",
      "rm -rf /",
    ]) {
      const result = await optimize(generateUniformTable(50), {
        model: MODEL,
        adapter: hostile,
      });
      expect(result.bypassed).toBe(true);
      expect(result.selected.id).toBe("compact-json");
    }
  });
});

describe("candidate filtering", () => {
  it("restricts the field to the requested candidates", async () => {
    const result = await optimize(generateUniformTable(100), {
      model: MODEL,
      candidates: ["csv-schema"],
    });
    const ids = result.alternatives.map((a) => a.id);
    expect(ids).toEqual(["csv-schema"]);
  });

  it("excludes experimental adapters unless asked", async () => {
    const result = await optimize(generateUniformTable(100), { model: MODEL });
    for (const alternative of result.alternatives) {
      expect(alternative.status).not.toBe("experimental");
    }
  });
});

describe("objectives", () => {
  it("optimizes for tokens when asked", async () => {
    const result = await optimize(generateUniformTable(300), {
      model: MODEL,
      objective: "tokens",
    });
    const best = Math.max(
      ...result.alternatives
        .filter((a) => a.eligible)
        .map((a) => a.netTokensSaved ?? 0),
    );
    expect(result.netTokensSaved).toBe(best);
  });

  it("accepts every documented objective without throwing", async () => {
    for (const objective of [
      "tokens",
      "latency",
      "cost",
      "balanced",
    ] as const) {
      const result = await optimize(generateUniformTable(50), {
        model: MODEL,
        objective,
      });
      expect(result.selected.id).toBeTruthy();
    }
  });
});

describe("strategy: baseline", () => {
  it("does no work and says so", async () => {
    const result = await optimize(generateUniformTable(300), {
      model: MODEL,
      strategy: "baseline",
    });
    expect(result.bypassed).toBe(true);
    expect(result.selected.id).toBe("compact-json");
    expect(result.alternatives).toEqual([]);
  });
});

describe("fail closed", () => {
  it("returns the input unchanged when it cannot be serialized", async () => {
    const result = await optimize({ when: new Date(0) }, { model: MODEL });
    expect(result.bypassed).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("bypasses rather than throwing on a payload past the size limit", async () => {
    const result = await optimize(generateUniformTable(100), {
      model: MODEL,
      limits: { maxInputCharacters: 10 },
    });
    expect(result.bypassed).toBe(true);
  });

  it("bypasses rather than throwing on a payload past the depth limit", async () => {
    let nested: unknown = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) nested = { child: nested };
    const result = await optimize(nested, {
      model: MODEL,
      limits: { maxDepth: 5 },
    });
    expect(result.bypassed).toBe(true);
  });

  it("never throws for any corpus member", async () => {
    const payloads: unknown[] = [
      null,
      0,
      "",
      [],
      {},
      [{ a: 1 }],
      { deep: { deeper: { deepest: [1, 2, 3] } } },
      generateUniformTable(3),
    ];
    for (const payload of payloads) {
      await expect(optimize(payload, { model: MODEL })).resolves.toBeTruthy();
    }
  });
});

describe("compress convenience path", () => {
  it("is lossless by default", async () => {
    const result = await compress(generateUniformTable(100), { model: MODEL });
    expect(result.selected.loss).toBe("lossless");
  });

  it("produces output a caller can decode back to the original", async () => {
    const original = generateUniformTable(100);
    const result = await compress(original, { model: MODEL });
    if (result.bypassed) {
      expect(JSON.parse(result.output)).toEqual(original);
    } else {
      const decoded = await decompress(result.output, {
        adapter: result.selected.id,
        version: result.selected.version,
      });
      expect(decoded).toEqual(original);
    }
  });
});

describe("decompress", () => {
  it("requires an explicit adapter and never sniffs the format", async () => {
    await expect(
      decompress("id,name\n1,Ada", { adapter: "not-real" }),
    ).rejects.toThrow(/allowlist/i);
  });

  it("refuses a version mismatch", async () => {
    const result = await compress(generateUniformTable(100), { model: MODEL });
    await expect(
      decompress(result.output, {
        adapter: result.selected.id,
        version: "0.0.0-wrong",
      }),
    ).rejects.toThrow(/version/i);
  });

  it("refuses an irreversible adapter", async () => {
    await expect(
      decompress("| a |\n| --- |\n| 1 |", { adapter: "markdown-table" }),
    ).rejects.toThrow(/reversible/i);
  });
});

describe("analyze", () => {
  it("describes the payload shape without transforming it", async () => {
    const result = await analyze(generateUniformTable(50), { model: MODEL });
    expect(result.profile.shape).toBe("uniform-object-array");
    expect(result.profile.recordCount).toBe(50);
    expect(result.baselineTokens).toBeGreaterThan(0);
  });

  it("ranks likely strategies and explains each", async () => {
    const result = await analyze(generateUniformTable(50), { model: MODEL });
    expect(result.likelyStrategies.length).toBeGreaterThan(0);
    for (const strategy of result.likelyStrategies) {
      expect(strategy.rationale.length).toBeGreaterThan(10);
      expect(strategy.confidence).toBeGreaterThanOrEqual(0);
      expect(strategy.confidence).toBeLessThanOrEqual(1);
    }
  });

  it("explains why ineligible adapters cannot be used", async () => {
    const result = await analyze({ a: 1 }, { model: MODEL });
    for (const item of result.ineligible) {
      expect(item.reason.length).toBeGreaterThan(5);
    }
  });

  it("warns when records are not uniform", async () => {
    const result = await analyze([{ a: 1 }, { b: 2 }], { model: MODEL });
    expect(result.notes.join(" ")).toMatch(/identical key set|uniform/i);
  });
});

describe("listCompressors", () => {
  it("reports version, license, status, and last verification for each adapter", () => {
    const compressors = listCompressors();
    expect(compressors.length).toBeGreaterThan(3);
    for (const compressor of compressors) {
      expect(compressor.version).toBeTruthy();
      expect(compressor.license).toBeTruthy();
      expect(compressor.lastVerified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(compressor.maturityRationale.length).toBeGreaterThan(20);
    }
  });

  it("never marks a lossy adapter auto-eligible", () => {
    for (const compressor of listCompressors()) {
      if (compressor.loss === "lossy")
        expect(compressor.autoEligible).toBe(false);
    }
  });
});

describe("determinism", () => {
  it("returns an identical decision for identical input", async () => {
    const payload = generateUniformTable(120);
    const a = await optimize(payload, { model: MODEL });
    const b = await optimize(payload, { model: MODEL });
    expect(a.output).toBe(b.output);
    expect(a.selected.id).toBe(b.selected.id);
    expect(a.netTokensSaved).toBe(b.netTokensSaved);
  });
});
