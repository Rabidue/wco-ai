/**
 * Tool-definition analysis.
 *
 * This is where agent context actually bloats. A tool array is sent on *every*
 * turn of an agent loop, so a 4,000-token tool block on a 12-turn task costs
 * 48,000 input tokens before the agent has done anything useful. Unlike a data
 * payload, it is usually identical every time, which makes it both the biggest
 * offender and the best caching candidate.
 *
 * The analysis here is deliberately conservative about what it calls safe:
 *  - Removing whitespace and redundant JSON Schema noise is lossless.
 *  - Shortening a description changes what the model knows and is LOSSY. It is
 *    reported as an opportunity, never applied automatically, and always labelled.
 */

export type ToolDialect =
  | "openai-tools"
  | "openai-functions"
  | "anthropic-tools"
  | "mcp-tools"
  | "unknown";

export interface DetectedTool {
  name: string;
  /** The raw tool object as supplied. */
  raw: unknown;
  /** Tokens this single tool contributes. */
  tokens: number;
  /** Tokens attributable to human-readable descriptions. */
  descriptionTokens: number;
  /** Tokens attributable to the parameter schema. */
  schemaTokens: number;
  /** Number of parameters declared. */
  parameterCount: number;
  /** Deepest nesting level in the parameter schema. */
  schemaDepth: number;
}

export interface ToolSchemaAnalysis {
  dialect: ToolDialect;
  toolCount: number;
  totalTokens: number;
  descriptionTokens: number;
  schemaTokens: number;
  /** Tools ranked by token cost, most expensive first. */
  tools: DetectedTool[];
  /** Lossless byte-level savings available with no semantic change. */
  losslessSavingTokens: number;
  /** Findings, ordered by size of the opportunity. */
  findings: ToolFinding[];
  notes: string[];
}

export interface ToolFinding {
  id: string;
  severity: "high" | "medium" | "low";
  /** True when acting on this finding changes what the model is told. */
  lossy: boolean;
  title: string;
  detail: string;
  /** Estimated tokens recoverable per request, when it can be estimated. */
  estimatedTokens?: number;
}

/** Depth of a JSON structure, 0 for scalars. */
function depthOf(value: unknown, seen = new Set<object>()): number {
  if (value === null || typeof value !== "object") return 0;
  if (seen.has(value as object)) return 0;
  seen.add(value as object);
  let max = 0;
  for (const child of Object.values(value as Record<string, unknown>)) {
    max = Math.max(max, depthOf(child, seen));
  }
  seen.delete(value as object);
  return max + 1;
}

/** Collect every string under `description`/`title` keys, at any depth. */
function collectDescriptions(value: unknown, out: string[] = []): string[] {
  if (value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectDescriptions(item, out);
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      (key === "description" || key === "title") &&
      typeof child === "string"
    ) {
      out.push(child);
    } else {
      collectDescriptions(child, out);
    }
  }
  return out;
}

/** Count declared parameters across common schema shapes. */
function countParameters(schema: unknown): number {
  if (!schema || typeof schema !== "object") return 0;
  const props = (schema as Record<string, unknown>).properties;
  if (props && typeof props === "object")
    return Object.keys(props as object).length;
  return 0;
}

/**
 * Find object sub-schemas that appear identically in more than one place.
 *
 * This is the finding developers recognize instantly: an address, a pagination
 * envelope, or a money type pasted into six tools. Each copy is billed on every
 * turn. The fix — declaring it once and referencing it with `$ref` — is genuinely
 * lossless, because a JSON Schema `$ref` to a `$defs` entry validates identically
 * to the inlined copy.
 *
 * Only structural sub-schemas with real substance are considered: a fragment must
 * have properties of its own, so `{"type":"string"}` repeated fifty times is not
 * reported as a refactoring opportunity.
 */
function findDuplicateFragments(
  tools: readonly DetectedTool[],
  countTokens: (text: string) => number,
): Array<{
  fragment: string;
  count: number;
  tokens: number;
  wastedTokens: number;
}> {
  const occurrences = new Map<string, number>();

  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const obj = value as Record<string, unknown>;
    // Only count things that look like a reusable object schema.
    const props = obj.properties;
    if (
      props &&
      typeof props === "object" &&
      Object.keys(props as object).length >= 2
    ) {
      const key = JSON.stringify(obj);
      if (key && key.length >= 60) {
        occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
      }
    }
    for (const child of Object.values(obj)) visit(child, depth + 1);
  };

  for (const tool of tools) visit(tool.raw, 0);

  const duplicates: Array<{
    fragment: string;
    count: number;
    tokens: number;
    wastedTokens: number;
  }> = [];

  for (const [fragment, count] of occurrences) {
    if (count < 2) continue;
    const tokens = countTokens(fragment);
    duplicates.push({
      fragment,
      count,
      tokens,
      // One copy has to stay; the rest are the recoverable part.
      wastedTokens: tokens * (count - 1),
    });
  }

  return duplicates.sort((a, b) => b.wastedTokens - a.wastedTokens);
}

/**
 * Identify which tool dialect a value uses.
 *
 * Returns 'unknown' rather than assuming, because analysing the wrong shape
 * produces confident nonsense.
 */
export function detectToolDialect(value: unknown): ToolDialect {
  if (!Array.isArray(value) || value.length === 0) return "unknown";
  const first = value[0];
  if (!first || typeof first !== "object") return "unknown";
  const obj = first as Record<string, unknown>;

  // OpenAI tools: { type: 'function', function: { name, description, parameters } }
  if (
    obj.type === "function" &&
    obj.function &&
    typeof obj.function === "object"
  ) {
    return "openai-tools";
  }
  // Anthropic: { name, description, input_schema }
  if (typeof obj.name === "string" && "input_schema" in obj)
    return "anthropic-tools";
  // MCP: { name, description, inputSchema }
  if (typeof obj.name === "string" && "inputSchema" in obj) return "mcp-tools";
  // Legacy OpenAI functions: { name, description, parameters }
  if (typeof obj.name === "string" && "parameters" in obj)
    return "openai-functions";
  return "unknown";
}

/** Extract (name, schema) for one tool in a known dialect. */
function extractTool(
  entry: unknown,
  dialect: ToolDialect,
): { name: string; schema: unknown } {
  const obj = (entry ?? {}) as Record<string, unknown>;
  switch (dialect) {
    case "openai-tools": {
      const fn = (obj.function ?? {}) as Record<string, unknown>;
      return { name: String(fn.name ?? "unnamed"), schema: fn.parameters };
    }
    case "anthropic-tools":
      return { name: String(obj.name ?? "unnamed"), schema: obj.input_schema };
    case "mcp-tools":
      return { name: String(obj.name ?? "unnamed"), schema: obj.inputSchema };
    case "openai-functions":
      return { name: String(obj.name ?? "unnamed"), schema: obj.parameters };
    default:
      return { name: String(obj.name ?? "unnamed"), schema: undefined };
  }
}

export interface ToolAnalysisOptions {
  countTokens: (text: string) => number;
  /** Model id, used only to look up cache rules for the findings. */
  model?: string;
  /** Expected turns in the agent loop, used for the growth projection. */
  expectedTurns?: number;
}

/**
 * Analyse a tool-definition array.
 *
 * Throws nothing. An unrecognized shape produces a `dialect: 'unknown'` result
 * with an explanatory note rather than a partial analysis.
 */
export function analyzeToolSchemas(
  value: unknown,
  options: ToolAnalysisOptions,
): ToolSchemaAnalysis {
  const { countTokens } = options;
  const dialect = detectToolDialect(value);
  const notes: string[] = [];

  if (dialect === "unknown" || !Array.isArray(value)) {
    return {
      dialect: "unknown",
      toolCount: 0,
      totalTokens: 0,
      descriptionTokens: 0,
      schemaTokens: 0,
      tools: [],
      losslessSavingTokens: 0,
      findings: [],
      notes: [
        "This payload is not a recognized tool-definition array (OpenAI tools or functions, Anthropic tools, or MCP tools), so no tool-specific analysis was attempted.",
      ],
    };
  }

  const tools: DetectedTool[] = value.map((entry) => {
    const { name, schema } = extractTool(entry, dialect);
    const serialized = JSON.stringify(entry) ?? "";
    const descriptions = collectDescriptions(entry);
    const descriptionTokens = descriptions.reduce(
      (sum, d) => sum + countTokens(d),
      0,
    );
    const schemaSerialized =
      schema === undefined ? "" : (JSON.stringify(schema) ?? "");
    return {
      name,
      raw: entry,
      tokens: countTokens(serialized),
      descriptionTokens,
      schemaTokens: schemaSerialized ? countTokens(schemaSerialized) : 0,
      parameterCount: countParameters(schema),
      schemaDepth: depthOf(schema),
    };
  });

  tools.sort((a, b) => b.tokens - a.tokens);

  const totalTokens = tools.reduce((sum, t) => sum + t.tokens, 0);
  const descriptionTokens = tools.reduce(
    (sum, t) => sum + t.descriptionTokens,
    0,
  );
  const schemaTokens = tools.reduce((sum, t) => sum + t.schemaTokens, 0);

  // Lossless byte savings: the difference between the payload as supplied and a
  // minimally serialized form. This is real and safe: no semantics change.
  const asSupplied = JSON.stringify(value, null, 2) ?? "";
  const minimal = JSON.stringify(value) ?? "";
  const losslessSavingTokens = Math.max(
    0,
    countTokens(asSupplied) - countTokens(minimal),
  );

  const findings: ToolFinding[] = [];

  if (losslessSavingTokens > 0) {
    findings.push({
      id: "whitespace",
      severity: losslessSavingTokens > 200 ? "high" : "medium",
      lossy: false,
      title: "Tool definitions are pretty-printed",
      detail:
        "The tool array contains indentation and newlines that the model does not need. Serializing it compactly is byte-level lossless: no field, description, or constraint changes.",
      estimatedTokens: losslessSavingTokens,
    });
  }

  if (descriptionTokens > 0 && totalTokens > 0) {
    const share = descriptionTokens / totalTokens;
    if (share > 0.4) {
      findings.push({
        id: "description-heavy",
        severity: "high",
        lossy: true,
        title: `Descriptions are ${Math.round(share * 100)}% of the tool block`,
        detail:
          "Most of these tokens are prose written for humans. Shortening it usually works, but it changes what the model knows about when to call each tool, so it is a LOSSY change. WCO will not do it automatically. Test tool-selection accuracy before and after, on your own evaluation set.",
        estimatedTokens: Math.round(descriptionTokens * 0.4),
      });
    }
  }

  const deepTools = tools.filter((t) => t.schemaDepth >= 5);

  // Duplicated sub-schemas: the single most recognizable and safest structural win.
  const duplicates = findDuplicateFragments(tools, countTokens);
  const totalDuplicateWaste = duplicates.reduce(
    (sum, d) => sum + d.wastedTokens,
    0,
  );
  const top = duplicates[0];
  if (totalDuplicateWaste > 0 && top) {
    findings.push({
      id: "duplicate-fragments",
      severity: totalDuplicateWaste > 150 ? "high" : "medium",
      lossy: false,
      title: `${duplicates.length} schema fragment${
        duplicates.length === 1 ? " is" : "s are"
      } duplicated across tools`,
      detail: `The largest repeated fragment appears ${top.count} times at ${top.tokens} tokens per copy. Hoisting shared fragments into \`$defs\` and referencing them with \`$ref\` validates identically to the inlined copies, so this is lossless — provided your provider resolves \`$ref\` in tool schemas, which you should confirm before shipping.`,
      estimatedTokens: totalDuplicateWaste,
    });
  }

  if (deepTools.length > 0) {
    findings.push({
      id: "deep-schema",
      severity: "medium",
      lossy: false,
      title: `${deepTools.length} tool${deepTools.length === 1 ? "" : "s"} declare deeply nested parameters`,
      detail: `Deeply nested parameter schemas (${deepTools
        .map((t) => `${t.name} at depth ${t.schemaDepth}`)
        .join(
          ", ",
        )}) cost tokens on every turn and are harder for a model to fill correctly. Flattening the interface is a design change, not a compression one, but it usually reduces both tokens and tool-call errors.`,
    });
  }

  const biggest = tools[0];
  if (biggest) {
    if (tools.length > 1 && biggest.tokens > totalTokens * 0.3) {
      findings.push({
        id: "dominant-tool",
        severity: "medium",
        lossy: false,
        title: `"${biggest.name}" alone is ${Math.round((biggest.tokens / totalTokens) * 100)}% of the tool block`,
        detail:
          "One tool dominates the cost. If it is not needed on every turn, supplying it conditionally removes its full cost from the turns that do not use it. That is a routing change with no loss of fidelity.",
        estimatedTokens: biggest.tokens,
      });
    }
  }

  if (tools.length >= 20) {
    findings.push({
      id: "many-tools",
      severity: "high",
      lossy: false,
      title: `${tools.length} tools are sent on every turn`,
      detail:
        "Large tool arrays cost tokens on every turn and degrade selection accuracy as they grow. Filtering the array to the tools plausibly relevant to the current step is usually worth more than any reformatting, and loses nothing when the filter is correct.",
    });
  }

  const turns = options.expectedTurns;
  if (turns && turns > 1 && totalTokens > 0) {
    notes.push(
      `Across ${turns} turns this tool block costs approximately ${(totalTokens * turns).toLocaleString()} input tokens, because it is resent on every turn. Caching it, or filtering it per turn, compounds accordingly.`,
    );
  }

  notes.push(
    "Tool definitions are usually identical between turns, which makes them the strongest prompt-caching candidate in an agent request. Place them at the very front of the prompt so they fall inside a cacheable prefix.",
  );

  findings.sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));

  return {
    dialect,
    toolCount: tools.length,
    totalTokens,
    descriptionTokens,
    schemaTokens,
    tools,
    losslessSavingTokens,
    findings,
    notes,
  };
}

/**
 * Lossless compaction of a tool array: identical semantics, fewer bytes.
 *
 * This only removes serialization whitespace. It deliberately does not touch
 * descriptions, drop fields, or reorder keys, because each of those changes what
 * the model receives in a way that needs evaluation.
 */
export function compactToolDefinitions(value: unknown): string {
  return JSON.stringify(value) ?? "";
}

/** A tool array found somewhere inside a larger payload. */
export interface LocatedToolArray {
  /** Dotted path from the payload root, e.g. `tools` or `body.tools`. */
  path: string;
  dialect: ToolDialect;
  value: unknown[];
}

/**
 * Find tool-definition arrays inside a full request object.
 *
 * Real callers do not hand WCO a bare tool array; they hand it an OpenAI or
 * Anthropic request body, sometimes wrapped in a gateway envelope. This walks
 * the object and reports every recognizable tool array with its path, so the
 * analyser can be pointed at a genuine request without the caller pre-extracting
 * anything.
 *
 * Bounded on purpose: it will not descend past `maxDepth` or inspect more than
 * `maxNodes` values, so a hostile payload cannot turn this into a denial of
 * service.
 */
export function findToolArrays(
  payload: unknown,
  opts: { maxDepth?: number; maxNodes?: number } = {},
): LocatedToolArray[] {
  const maxDepth = opts.maxDepth ?? 8;
  const maxNodes = opts.maxNodes ?? 5000;
  const found: LocatedToolArray[] = [];
  const seen = new Set<object>();
  let nodes = 0;

  const walk = (value: unknown, path: string, depth: number): void => {
    if (nodes >= maxNodes || depth > maxDepth) return;
    nodes += 1;
    if (value === null || typeof value !== "object") return;
    if (seen.has(value as object)) return;
    seen.add(value as object);

    if (Array.isArray(value)) {
      const dialect = detectToolDialect(value);
      if (dialect !== "unknown") {
        found.push({ path, dialect, value });
        // Do not descend into a recognized tool array; its interior is schema,
        // not more tools.
        return;
      }
      value.forEach((item, i) =>
        walk(item, path ? `${path}[${i}]` : `[${i}]`, depth + 1),
      );
      return;
    }

    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      walk(child, path ? `${path}.${key}` : key, depth + 1);
    }
  };

  walk(payload, "", 0);
  return found;
}

/**
 * Convenience: locate and analyse the largest tool array in a request payload.
 *
 * Returns null when the payload contains no recognizable tool definitions, which
 * is the honest answer for a plain data payload.
 */
export function analyzeRequestTools(
  payload: unknown,
  options: ToolAnalysisOptions,
): (ToolSchemaAnalysis & { path: string }) | null {
  const located = findToolArrays(payload);
  if (located.length === 0) return null;

  // If several arrays exist, the biggest one is the one that matters.
  const ranked = located
    .map((entry) => ({
      entry,
      analysis: analyzeToolSchemas(entry.value, options),
    }))
    .sort((a, b) => b.analysis.totalTokens - a.analysis.totalTokens);

  const best = ranked[0];
  if (!best) return null;
  return { ...best.analysis, path: best.entry.path || "(root)" };
}
