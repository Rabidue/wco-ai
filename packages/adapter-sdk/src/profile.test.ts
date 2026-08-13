import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIMITS,
  resolveLimits,
  safeAssign,
  safeObject,
  Deadline,
} from "./guards.js";
import { findRecordArray, profileInput } from "./profile.js";
import { deepEqual } from "./harness/index.js";
import { WCOLimitError } from "./types.js";

function profile(value: unknown) {
  let baseline = "";
  try {
    baseline = JSON.stringify(value) ?? "null";
  } catch {
    baseline = "";
  }
  return profileInput(value, DEFAULT_LIMITS, {
    baselineCharacters: baseline.length,
  });
}

describe("resolveLimits", () => {
  it("returns defaults when nothing is supplied", () => {
    expect(resolveLimits()).toEqual(DEFAULT_LIMITS);
  });

  it("lets callers tighten a limit", () => {
    expect(resolveLimits({ maxDepth: 4 }).maxDepth).toBe(4);
  });

  it("refuses to let callers widen a limit past the default ceiling", () => {
    expect(resolveLimits({ maxDepth: 1_000_000 }).maxDepth).toBe(
      DEFAULT_LIMITS.maxDepth,
    );
  });

  it("ignores non-positive and non-finite values", () => {
    expect(resolveLimits({ maxNodes: -5 }).maxNodes).toBe(
      DEFAULT_LIMITS.maxNodes,
    );
    expect(resolveLimits({ maxNodes: Number.NaN }).maxNodes).toBe(
      DEFAULT_LIMITS.maxNodes,
    );
  });
});

describe("prototype pollution guards", () => {
  it("creates prototype-less objects", () => {
    const obj = safeObject();
    expect(Object.getPrototypeOf(obj)).toBeNull();
  });

  it("rejects __proto__ assignment", () => {
    expect(() =>
      safeAssign(safeObject(), "__proto__", { admin: true }),
    ).toThrow(WCOLimitError);
  });

  it("rejects constructor and prototype assignment", () => {
    expect(() => safeAssign(safeObject(), "constructor", 1)).toThrow(
      WCOLimitError,
    );
    expect(() => safeAssign(safeObject(), "prototype", 1)).toThrow(
      WCOLimitError,
    );
  });

  it("does not leak an assignment onto Object.prototype", () => {
    const target = safeObject();
    try {
      safeAssign(target, "__proto__", { polluted: true });
    } catch {
      /* expected */
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("profileInput", () => {
  it("detects a uniform flat table", () => {
    const p = profile([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    expect(p.shape).toBe("uniform-object-array");
    expect(p.uniformKeys).toBe(true);
    expect(p.flatRecords).toBe(true);
    expect(p.recordCount).toBe(2);
    expect(p.keyUnion).toEqual(["id", "name"]);
  });

  it("detects non-uniform keys", () => {
    const p = profile([{ id: 1 }, { name: "b" }]);
    expect(p.uniformKeys).toBe(false);
    expect(p.shape).toBe("mixed-object-array");
  });

  it("detects key order differences as non-uniform", () => {
    const p = profile([
      { id: 1, name: "a" },
      { name: "b", id: 2 },
    ]);
    expect(p.uniformKeys).toBe(false);
  });

  it("detects nested records as non-flat", () => {
    const p = profile([{ id: 1, meta: { a: 1 } }]);
    expect(p.flatRecords).toBe(false);
  });

  it("flags delimiter risk in values and keys", () => {
    expect(profile([{ v: "a,b" }]).hasDelimiterRisk).toBe(true);
    expect(profile([{ "a,b": 1 }]).hasDelimiterRisk).toBe(true);
    expect(profile([{ v: "clean" }]).hasDelimiterRisk).toBe(false);
  });

  it("flags newlines separately", () => {
    expect(profile([{ v: "a\nb" }]).hasNewlines).toBe(true);
    expect(profile([{ v: "a,b" }]).hasNewlines).toBe(false);
  });

  it("flags non-JSON values", () => {
    expect(profile([{ v: Number.NaN }]).hasNonJsonValues).toBe(true);
    expect(profile([{ v: new Date(0) }]).hasNonJsonValues).toBe(true);
    expect(profile([{ v: 1n }]).hasNonJsonValues).toBe(true);
    expect(profile([{ v: undefined }]).hasNonJsonValues).toBe(true);
    expect(profile([{ v: 1 }]).hasNonJsonValues).toBe(false);
  });

  it("flags hostile keys", () => {
    const hostile = JSON.parse('[{"__proto__":{"a":1},"id":1}]') as unknown;
    expect(profile(hostile).hasHostileKeys).toBe(true);
  });

  it("rejects payloads deeper than the limit before allocating", () => {
    let node: unknown = { leaf: 1 };
    for (let i = 0; i < 80; i += 1) node = { child: node };
    expect(() => profile(node)).toThrow(WCOLimitError);
  });

  it("rejects payloads with too many nodes", () => {
    const limits = resolveLimits({ maxNodes: 10 });
    const value = Array.from({ length: 50 }, (_, i) => ({ i }));
    expect(() =>
      profileInput(value, limits, { baselineCharacters: 0 }),
    ).toThrow(WCOLimitError);
  });

  it("classifies text payloads", () => {
    const p = profileInput("hello world", DEFAULT_LIMITS, {
      category: "text",
      baselineCharacters: 11,
    });
    expect(p.category).toBe("text");
    expect(p.shape).toBe("text");
  });

  it("computes numeric leaf ratio", () => {
    const p = profile([{ a: 1, b: "x" }]);
    expect(p.numericLeafRatio).toBeCloseTo(0.5);
  });
});

describe("findRecordArray", () => {
  it("finds a bare array of objects", () => {
    expect(findRecordArray([{ a: 1 }])).toHaveLength(1);
  });

  it("unwraps a single-property array wrapper", () => {
    expect(findRecordArray({ items: [{ a: 1 }] })).toHaveLength(1);
  });

  it("does not unwrap a multi-property object", () => {
    expect(findRecordArray({ items: [{ a: 1 }], total: 1 })).toBeNull();
  });

  it("returns null for arrays with non-object members", () => {
    expect(findRecordArray([{ a: 1 }, 2])).toBeNull();
  });

  it("returns null for empty arrays", () => {
    expect(findRecordArray([])).toBeNull();
  });
});

describe("deepEqual", () => {
  it("ignores key order", () => {
    expect(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });

  it("treats prototype-less objects as equal to plain objects", () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare["a"] = 1;
    expect(deepEqual(bare, { a: 1 })).toBe(true);
  });

  it("distinguishes missing keys", () => {
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
  });

  it("distinguishes null from undefined", () => {
    expect(deepEqual({ a: null }, { a: undefined })).toBe(false);
  });

  it("distinguishes number from numeric string", () => {
    expect(deepEqual({ a: 1 }, { a: "1" })).toBe(false);
  });

  it("compares arrays by position", () => {
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
  });
});

describe("Deadline", () => {
  it("does not throw within budget", () => {
    const d = new Deadline(1000);
    expect(() => d.checkNow()).not.toThrow();
  });

  it("throws once the budget is exceeded", async () => {
    const d = new Deadline(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(() => d.checkNow()).toThrow(WCOLimitError);
  });
});
