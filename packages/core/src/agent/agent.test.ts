import { describe, expect, it } from "vitest";
import {
  analyzeRequestTools,
  analyzeToolSchemas,
  compactToolDefinitions,
  detectToolDialect,
  findToolArrays,
} from "./tool-schema.js";
import { analyzeToolResult, projectContextGrowth } from "./tool-result.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

const openaiTool = {
  type: "function",
  function: {
    name: "search_orders",
    description: "Search customer orders by any combination of filters.",
    parameters: {
      type: "object",
      properties: {
        customerId: { type: "string", description: "The customer identifier." },
        status: { type: "string", enum: ["open", "shipped", "cancelled"] },
      },
      required: ["customerId"],
    },
  },
};

const anthropicTool = {
  name: "get_weather",
  description: "Get the weather for a location.",
  input_schema: { type: "object", properties: { city: { type: "string" } } },
};

const mcpTool = {
  name: "read_file",
  description: "Read a file from disk.",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
};

describe("detectToolDialect", () => {
  it("identifies each supported dialect", () => {
    expect(detectToolDialect([openaiTool])).toBe("openai-tools");
    expect(detectToolDialect([anthropicTool])).toBe("anthropic-tools");
    expect(detectToolDialect([mcpTool])).toBe("mcp-tools");
    expect(detectToolDialect([{ name: "legacy", parameters: {} }])).toBe(
      "openai-functions",
    );
  });

  it("returns unknown rather than guessing", () => {
    expect(detectToolDialect([])).toBe("unknown");
    expect(detectToolDialect(["a string"])).toBe("unknown");
    expect(detectToolDialect({ not: "an array" })).toBe("unknown");
    expect(detectToolDialect([{ unrelated: true }])).toBe("unknown");
  });
});

describe("analyzeToolSchemas", () => {
  it("refuses to analyse an unrecognized shape", () => {
    const result = analyzeToolSchemas({ nope: true }, { countTokens });
    expect(result.dialect).toBe("unknown");
    expect(result.toolCount).toBe(0);
    expect(result.findings).toHaveLength(0);
    expect(result.notes[0]).toContain("not a recognized tool-definition array");
  });

  it("ranks tools by cost and splits description from schema tokens", () => {
    const result = analyzeToolSchemas([openaiTool, anthropicTool], {
      countTokens,
    });
    expect(result.dialect).toBe("openai-tools");
    expect(result.toolCount).toBe(2);
    expect(result.tools[0].tokens).toBeGreaterThanOrEqual(
      result.tools[1].tokens,
    );
    expect(result.descriptionTokens).toBeGreaterThan(0);
    expect(result.schemaTokens).toBeGreaterThan(0);
    expect(result.totalTokens).toBeGreaterThan(0);
  });

  it("labels description trimming as lossy and never applies it", () => {
    const chatty = {
      type: "function",
      function: {
        name: "x",
        description: "A very long human-oriented description. ".repeat(40),
        parameters: { type: "object", properties: { a: { type: "string" } } },
      },
    };
    const result = analyzeToolSchemas([chatty], { countTokens });
    const finding = result.findings.find((f) => f.id === "description-heavy");
    expect(finding).toBeDefined();
    expect(finding?.lossy).toBe(true);
    expect(finding?.detail).toContain("LOSSY");
    // The compaction helper must not touch descriptions.
    expect(compactToolDefinitions([chatty])).toContain(
      "A very long human-oriented description.",
    );
  });

  it("flags a large tool array as a routing problem, losslessly", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      ...anthropicTool,
      name: `tool_${i}`,
    }));
    const result = analyzeToolSchemas(many, { countTokens });
    const finding = result.findings.find((f) => f.id === "many-tools");
    expect(finding).toBeDefined();
    expect(finding?.lossy).toBe(false);
    expect(finding?.severity).toBe("high");
  });

  it("projects the per-turn multiplier when turns are supplied", () => {
    const result = analyzeToolSchemas([openaiTool], {
      countTokens,
      expectedTurns: 12,
    });
    expect(result.notes.some((n) => n.includes("12 turns"))).toBe(true);
  });

  it("always notes that tool definitions are the best caching candidate", () => {
    const result = analyzeToolSchemas([openaiTool], { countTokens });
    expect(result.notes.some((n) => n.includes("caching"))).toBe(true);
  });

  it("compaction is byte-lossless and reversible", () => {
    const compact = compactToolDefinitions([openaiTool, anthropicTool]);
    expect(JSON.parse(compact)).toEqual([openaiTool, anthropicTool]);
  });

  it("finds sub-schemas duplicated across tools and prices only the recoverable copies", () => {
    // An address schema pasted into several tools: the classic real-world case.
    const address = {
      type: "object",
      properties: {
        line1: { type: "string" },
        city: { type: "string" },
        postal_code: { type: "string" },
        country: { type: "string" },
      },
    };
    const tools = [
      {
        type: "function",
        function: {
          name: "ship",
          parameters: {
            type: "object",
            properties: { origin: address, destination: address },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "rate",
          parameters: { type: "object", properties: { origin: address } },
        },
      },
    ];

    const result = analyzeToolSchemas(tools, { countTokens });
    const finding = result.findings.find((f) => f.id === "duplicate-fragments");
    expect(finding).toBeDefined();
    // Hoisting into $defs validates identically, so this must never read as lossy.
    expect(finding!.lossy).toBe(false);
    // Three copies exist, so exactly two are recoverable — not all three.
    const oneCopy = countTokens(JSON.stringify(address));
    expect(finding!.estimatedTokens).toBe(oneCopy * 2);
    // The advice must not be stated as unconditionally safe.
    expect(finding!.detail).toContain("$ref");
  });

  it("does not report trivial repeated schemas as a refactoring opportunity", () => {
    // {"type":"string"} appears many times in every real schema. Reporting it
    // would bury the findings that matter under noise.
    const tools = [
      {
        type: "function",
        function: {
          name: "a",
          parameters: {
            type: "object",
            properties: {
              one: { type: "string" },
              two: { type: "string" },
              three: { type: "string" },
              four: { type: "string" },
            },
          },
        },
      },
    ];
    const result = analyzeToolSchemas(tools, { countTokens });
    expect(
      result.findings.find((f) => f.id === "duplicate-fragments"),
    ).toBeUndefined();
  });
});

describe("analyzeToolResult", () => {
  const records = Array.from({ length: 80 }, (_, i) => ({
    id: i,
    name: `Order ${i}`,
    notes: "A long internal note that no agent ever reads. ".repeat(10),
  }));

  it("flags an unpaginated result as lossy to fix", () => {
    const result = analyzeToolResult(records, { countTokens });
    expect(result.shape).toBe("array-of-records");
    expect(result.recordCount).toBe(80);
    const finding = result.findings.find((f) => f.id === "unpaginated");
    expect(finding?.severity).toBe("high");
    expect(finding?.lossy).toBe(true);
  });

  it("identifies the field that dominates the cost", () => {
    const result = analyzeToolResult(records, { countTokens });
    expect(result.fieldCosts?.[0].field).toBe("notes");
    const finding = result.findings.find((f) => f.id === "dominant-field");
    expect(finding).toBeDefined();
    expect(finding?.detail).toContain("notes");
  });

  it("surfaces transcript carry cost, which is not lossy to fix", () => {
    const result = analyzeToolResult(records, {
      countTokens,
      remainingTurns: 8,
    });
    const finding = result.findings.find((f) => f.id === "transcript-carry");
    expect(finding).toBeDefined();
    expect(finding?.lossy).toBe(false);
    expect(finding?.estimatedTokens).toBe(result.tokens * 8);
  });

  it("handles a large text result", () => {
    const result = analyzeToolResult("word ".repeat(3000), { countTokens });
    expect(result.shape).toBe("text");
    expect(result.findings.some((f) => f.id === "large-text")).toBe(true);
  });

  it("notes when a uniform record array suits a tabular adapter", () => {
    const uniform = Array.from({ length: 5 }, (_, i) => ({ a: i, b: "x" }));
    const result = analyzeToolResult(uniform, { countTokens });
    expect(result.commonFields).toEqual(["a", "b"]);
    expect(result.notes.some((n) => n.includes("tabular"))).toBe(true);
  });
});

describe("projectContextGrowth", () => {
  it("separates the linear prefix cost from the quadratic transcript cost", () => {
    const projection = projectContextGrowth({
      fixedPrefixTokens: 1000,
      perTurnTokens: 500,
      turns: 4,
    });
    // Turn inputs: 1000, 1500, 2000, 2500 = 7000
    expect(projection.totalInputTokens).toBe(7000);
    expect(projection.prefixCost).toBe(4000);
    expect(projection.transcriptCost).toBe(3000);
    expect(projection.perTurn).toHaveLength(4);
    expect(projection.perTurn[3].inputTokens).toBe(2500);
  });

  it("explains that caching does not fix transcript growth", () => {
    const projection = projectContextGrowth({
      fixedPrefixTokens: 100,
      perTurnTokens: 100,
      turns: 3,
    });
    expect(projection.explanation).toContain("caching does not fix");
  });
});

describe("findToolArrays", () => {
  /** A realistic OpenAI chat-completions request body. */
  const openaiRequest = {
    model: "gpt-4o",
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Find my orders." },
    ],
    tools: [openaiTool],
    tool_choice: "auto",
    temperature: 0.2,
  };

  /** A gateway-wrapped Anthropic request. */
  const gatewayEnvelope = {
    provider: "anthropic",
    metadata: { traceId: "abc123" },
    body: {
      model: "claude-sonnet-4",
      max_tokens: 1024,
      system: "You are a weather bot.",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [anthropicTool],
    },
  };

  it("locates a tool array inside a real OpenAI request body", () => {
    const found = findToolArrays(openaiRequest);
    expect(found).toHaveLength(1);
    expect(found[0].path).toBe("tools");
    expect(found[0].dialect).toBe("openai-tools");
  });

  it("locates a tool array nested inside a gateway envelope", () => {
    const found = findToolArrays(gatewayEnvelope);
    expect(found).toHaveLength(1);
    expect(found[0].path).toBe("body.tools");
    expect(found[0].dialect).toBe("anthropic-tools");
  });

  it("finds an MCP tool list under a non-obvious key", () => {
    const found = findToolArrays({
      result: { capabilities: { available: [mcpTool] } },
    });
    expect(found).toHaveLength(1);
    expect(found[0].path).toBe("result.capabilities.available");
    expect(found[0].dialect).toBe("mcp-tools");
  });

  it("returns nothing for a plain data payload", () => {
    expect(findToolArrays({ rows: [{ a: 1 }, { a: 2 }] })).toHaveLength(0);
    expect(findToolArrays([1, 2, 3])).toHaveLength(0);
    expect(findToolArrays("a string")).toHaveLength(0);
    expect(findToolArrays(null)).toHaveLength(0);
  });

  it("survives a self-referencing payload without hanging", () => {
    const cyclic: Record<string, unknown> = { tools: [openaiTool] };
    cyclic.self = cyclic;
    const found = findToolArrays(cyclic);
    expect(found).toHaveLength(1);
  });

  it("respects the depth bound instead of descending forever", () => {
    // Bury the tools deeper than the default maxDepth of 8.
    let deep: Record<string, unknown> = { tools: [openaiTool] };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };
    expect(findToolArrays(deep)).toHaveLength(0);
    expect(findToolArrays(deep, { maxDepth: 20 })).toHaveLength(1);
  });

  it("analyzeRequestTools works on a full request without pre-extraction", () => {
    const result = analyzeRequestTools(openaiRequest, {
      countTokens,
      expectedTurns: 10,
    });
    expect(result).not.toBeNull();
    expect(result?.path).toBe("tools");
    expect(result?.dialect).toBe("openai-tools");
    expect(result?.toolCount).toBe(1);
    expect(result?.totalTokens).toBeGreaterThan(0);
  });

  it("analyzeRequestTools returns null for a payload with no tools", () => {
    expect(
      analyzeRequestTools({ rows: [{ a: 1 }] }, { countTokens }),
    ).toBeNull();
  });

  it("analyzeRequestTools picks the largest array when several exist", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...anthropicTool,
      name: `t_${i}`,
    }));
    const payload = {
      primary: { tools: many },
      fallback: { tools: [anthropicTool] },
    };
    const result = analyzeRequestTools(payload, { countTokens });
    expect(result?.path).toBe("primary.tools");
    expect(result?.toolCount).toBe(12);
  });
});
