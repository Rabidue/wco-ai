/**
 * Tool-result analysis.
 *
 * Tool *definitions* are stable and cacheable. Tool *results* are the opposite:
 * they change every turn, they are frequently enormous, and they accumulate in
 * the transcript for the rest of the conversation. A single unpaginated database
 * read can dominate the cost of an entire agent run.
 *
 * The advice here is about what to *fetch*, not how to reformat it. Truncating a
 * result is lossy by definition, so every recommendation says so plainly and
 * none of them are applied automatically.
 */

export interface ToolResultAnalysis {
  tokens: number;
  characters: number;
  /** Detected shape, used to choose the relevant advice. */
  shape: "array-of-records" | "single-record" | "text" | "other";
  recordCount?: number;
  /** Fields present on every record, when the result is a record array. */
  commonFields?: string[];
  /** Per-field token cost across the whole result, most expensive first. */
  fieldCosts?: Array<{ field: string; tokens: number; share: number }>;
  findings: ToolResultFinding[];
  notes: string[];
}

export interface ToolResultFinding {
  id: string;
  severity: "high" | "medium" | "low";
  lossy: boolean;
  title: string;
  detail: string;
  estimatedTokens?: number;
}

export interface ToolResultOptions {
  countTokens: (text: string) => number;
  /** Turns remaining after this result enters the transcript. */
  remainingTurns?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function analyzeToolResult(
  value: unknown,
  options: ToolResultOptions,
): ToolResultAnalysis {
  const { countTokens, remainingTurns } = options;
  const serialized =
    typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  const tokens = countTokens(serialized);
  const findings: ToolResultFinding[] = [];
  const notes: string[] = [];

  let shape: ToolResultAnalysis["shape"] = "other";
  let recordCount: number | undefined;
  let commonFields: string[] | undefined;
  let fieldCosts: ToolResultAnalysis["fieldCosts"];

  if (typeof value === "string") {
    shape = "text";
  } else if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(isRecord)
  ) {
    shape = "array-of-records";
    recordCount = value.length;
    const records = value as Array<Record<string, unknown>>;

    // Fields present on every record.
    const keySets = records.map((r) => new Set(Object.keys(r)));
    const first = keySets[0] ?? new Set<string>();
    commonFields = [...first].filter((k) => keySets.every((s) => s.has(k)));

    // Cost per field across the whole array.
    const perField = new Map<string, number>();
    for (const record of records) {
      for (const [key, val] of Object.entries(record)) {
        const cost = countTokens(`"${key}":${JSON.stringify(val) ?? ""}`);
        perField.set(key, (perField.get(key) ?? 0) + cost);
      }
    }
    fieldCosts = [...perField.entries()]
      .map(([field, fieldTokens]) => ({
        field,
        tokens: fieldTokens,
        share: tokens > 0 ? fieldTokens / tokens : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens);

    if (records.length >= 50) {
      findings.push({
        id: "unpaginated",
        severity: "high",
        lossy: true,
        title: `${records.length} records returned in a single tool result`,
        detail:
          "A result this size usually means the tool has no limit parameter, or the agent did not use it. Adding pagination is the single largest lever available here, but it IS lossy from the model's point of view: it will not see the rows you withhold. Decide deliberately whether the agent needs all of them.",
        estimatedTokens: Math.round(tokens * 0.8),
      });
    }

    const dominant = fieldCosts.filter((f) => f.share > 0.2);
    if (dominant.length > 0) {
      findings.push({
        id: "dominant-field",
        severity: "high",
        lossy: true,
        title: `${dominant.map((f) => `"${f.field}"`).join(", ")} dominate${dominant.length === 1 ? "s" : ""} the result`,
        detail: `${dominant
          .map(
            (f) =>
              `"${f.field}" is ${Math.round(f.share * 100)}% of the tokens`,
          )
          .join(
            "; ",
          )}. If the agent does not read these fields, having the tool omit them is the cheapest possible fix. This is lossy: confirm the field is genuinely unused before removing it.`,
        estimatedTokens: dominant.reduce((sum, f) => sum + f.tokens, 0),
      });
    }

    // A uniform record array is exactly what the lossless adapters are good at.
    if (
      commonFields.length > 0 &&
      commonFields.length === Object.keys(records[0] ?? {}).length
    ) {
      notes.push(
        "Every record shares the same fields, so this result is a strong candidate for a lossless tabular representation. Run it through the optimizer to get a measured figure rather than assuming a saving.",
      );
    }
  } else if (isRecord(value)) {
    shape = "single-record";
  }

  if (shape === "text" && tokens > 2000) {
    findings.push({
      id: "large-text",
      severity: "medium",
      lossy: true,
      title: "Large free-text tool result",
      detail:
        "Unstructured text of this size is usually a document dump. Extracting only the passages relevant to the current step, rather than passing the whole document, reduces tokens and typically improves the answer. Any extraction is lossy by construction.",
      estimatedTokens: Math.round(tokens * 0.6),
    });
  }

  if (remainingTurns && remainingTurns > 0 && tokens > 0) {
    const carried = tokens * remainingTurns;
    findings.push({
      id: "transcript-carry",
      severity: carried > 20_000 ? "high" : "medium",
      lossy: false,
      title: "This result is re-sent on every later turn",
      detail: `Once it enters the transcript, this ${tokens.toLocaleString()}-token result is resent on each of the ${remainingTurns} remaining turns, costing roughly ${carried.toLocaleString()} additional input tokens. Summarizing or evicting it after the step that needed it removes that carry cost. Compacting the transcript is a standard agent pattern and is not the same as compressing a payload.`,
      estimatedTokens: carried,
    });
  }

  findings.sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));

  return {
    tokens,
    characters: serialized.length,
    shape,
    recordCount,
    commonFields,
    fieldCosts,
    findings,
    notes,
  };
}

export interface ContextGrowthInput {
  /** Stable system + tool-definition tokens, sent every turn. */
  fixedPrefixTokens: number;
  /** Average tokens added to the transcript per turn. */
  perTurnTokens: number;
  turns: number;
}

export interface ContextGrowthProjection {
  /** Cumulative input tokens across the whole run. */
  totalInputTokens: number;
  /** Tokens attributable purely to resending the fixed prefix. */
  prefixCost: number;
  /** Tokens attributable to transcript accumulation. */
  transcriptCost: number;
  perTurn: Array<{ turn: number; inputTokens: number }>;
  explanation: string;
}

/**
 * Project context growth across an agent loop.
 *
 * The point of this is to make the quadratic term visible. Transcript history is
 * resent every turn, so turn N pays for turns 1..N-1 again. Practitioners
 * consistently underestimate this, and it is usually a bigger number than any
 * reformatting saving.
 */
export function projectContextGrowth(
  input: ContextGrowthInput,
): ContextGrowthProjection {
  const { fixedPrefixTokens, perTurnTokens, turns } = input;
  const perTurn: Array<{ turn: number; inputTokens: number }> = [];
  let total = 0;
  let transcript = 0;

  for (let turn = 1; turn <= turns; turn += 1) {
    const inputTokens = fixedPrefixTokens + transcript;
    perTurn.push({ turn, inputTokens });
    total += inputTokens;
    transcript += perTurnTokens;
  }

  const prefixCost = fixedPrefixTokens * turns;
  const transcriptCost = total - prefixCost;

  return {
    totalInputTokens: total,
    prefixCost,
    transcriptCost,
    perTurn,
    explanation: `Over ${turns} turns this run bills roughly ${total.toLocaleString()} input tokens. ${prefixCost.toLocaleString()} of that is the fixed prefix resent every turn, which is what prompt caching discounts. ${transcriptCost.toLocaleString()} is transcript accumulation, which grows quadratically and which caching does not fix, because the transcript is different every turn. If the transcript term dominates, working on payload formatting is optimizing the wrong number.`,
  };
}
