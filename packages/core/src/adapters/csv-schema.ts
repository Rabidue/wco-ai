/**
 * CSV with an explicit type sidecar.
 *
 * Plain CSV is NOT lossless for JSON: it cannot distinguish the number 1 from
 * the string "1", the boolean true from the string "true", null from an empty
 * string, or a missing key from a present-but-empty one. This adapter therefore
 * emits a compact type sidecar in the header so `decompress` can rebuild the
 * exact original values. Without the sidecar the round-trip invariant fails, and
 * an adapter that fails it cannot be labeled lossless.
 *
 * Wire format:
 *
 *   #wco/csv1 <recordKey?> <len>
 *   name:s,age:n,active:b,note:s
 *   Ada,36,true,"has, comma"
 *
 * Type codes: `s` string, `n` number, `b` boolean, `u` null, `m` mixed (the cell
 * carries its own JSON), and `?` optional (key absent in some records).
 */
import {
  assertDeclaredLength,
  assertOutputSize,
  Deadline,
  isJsonPrimitive,
  safeAssign,
  safeObject,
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
import { findRecordArray } from "@wco-ai/adapter-sdk";

const MAGIC = "#wco/csv1";

/** Per-column type code. */
type TypeCode = "s" | "n" | "b" | "u" | "m";

interface ColumnSpec {
  key: string;
  type: TypeCode;
  optional: boolean;
}

export const csvSchemaAdapter: WCOAdapter = {
  id: "csv-schema",
  version: "1.0.0",
  category: "structured",
  loss: "lossless",
  status: "stable",
  title: "CSV + type sidecar",
  description:
    "Comma-separated rows with a compact per-column type header, so numbers, booleans, nulls, and optional keys survive the round trip.",
  capabilities: {
    categories: ["structured"],
    shapes: ["uniform-object-array", "mixed-object-array"],
    deterministic: true,
    reversible: true,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 5_000_000,
  },
  provenance: {
    license: "Apache-2.0",
    source: "https://www.rfc-editor.org/rfc/rfc4180",
    upstreamVersion: "RFC 4180 + WCO type sidecar v1",
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured") {
      return { supported: false, code: "wrong-category" };
    }
    if (profile.hasNonJsonValues) {
      return {
        supported: false,
        code: "non-json-values",
        reason: "Values are not JSON-representable.",
      };
    }
    if (profile.recordCount < 2) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason:
          "A tabular layout needs at least two records to amortize its header.",
      };
    }
    if (!profile.flatRecords) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason:
          "Records contain nested objects or arrays, which a flat table cannot express.",
      };
    }
    if (profile.keyUnion.length === 0) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason: "Records have no keys.",
      };
    }
    void target;
    // Confidence drops when values need heavy quoting, because the quoting
    // overhead can erase the saving from dropping repeated key names.
    const confidence = profile.hasNewlines
      ? 0.35
      : profile.hasDelimiterRisk
        ? 0.6
        : 0.9;
    return { supported: true, confidence };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    const deadline = new Deadline(options.limits.cpuDeadlineMs);
    const records = findRecordArray(input);
    if (!records) throw new WCOParseError("Input is not an array of objects.");

    const recordKey = Array.isArray(input)
      ? ""
      : (Object.keys(input as object)[0] ?? "");
    const columns = deriveColumns(records, deadline);

    const lines: string[] = [];
    lines.push(`${MAGIC} ${encodeToken(recordKey)} ${records.length}`);
    lines.push(
      columns
        .map((c) => `${encodeToken(c.key)}:${c.type}${c.optional ? "?" : ""}`)
        .join(","),
    );

    for (const record of records) {
      deadline.check();
      const cells: string[] = [];
      for (const column of columns) {
        const present = Object.prototype.hasOwnProperty.call(
          record,
          column.key,
        );
        if (!present) {
          // A sentinel distinct from both empty string and null.
          cells.push("\u0000");
          continue;
        }
        cells.push(encodeCell(record[column.key], column.type));
      }
      lines.push(cells.join(","));
    }

    const output = lines.join("\n");
    assertOutputSize(output, options.limits);

    return {
      output,
      instructionText:
        "The data below is CSV. The first line declares the record count. The second line declares column names and types (s=string, n=number, b=boolean, u=null, m=JSON). Values are comma-separated and quoted when they contain a comma, quote, or newline.",
      meta: { columns: columns.length, rows: records.length },
    };
  },

  decompress(output: string, options: AdapterOptions): unknown {
    const deadline = new Deadline(options.limits.cpuDeadlineMs);
    assertOutputSize(output, options.limits);

    const lines = splitPhysicalLines(output);
    const header = lines[0];
    if (header === undefined || !header.startsWith(MAGIC)) {
      throw new WCOParseError("Input is not WCO CSV.");
    }

    const headerParts = header.slice(MAGIC.length).trim().split(" ");
    const recordKey = decodeToken(headerParts[0] ?? "");
    const declared = Number(headerParts[1] ?? "NaN");
    assertDeclaredLength(declared, options.limits);

    const columnLine = lines[1];
    if (columnLine === undefined)
      throw new WCOParseError("Missing column declaration.");
    const columns = parseColumns(columnLine);

    const records: Record<string, unknown>[] = [];
    let cursor = 2;
    while (cursor < lines.length) {
      deadline.check();
      const { cells, next } = readRow(lines, cursor, columns.length);
      cursor = next;
      if (cells === null) break;
      const record = safeObject();
      for (let i = 0; i < columns.length; i += 1) {
        const column = columns[i] as ColumnSpec;
        const cell = cells[i] ?? "";
        if (cell === "\u0000") continue;
        safeAssign(record, column.key, decodeCell(cell, column.type));
      }
      records.push(record);
    }

    if (records.length !== declared) {
      throw new WCOParseError(
        "Declared record count does not match the number of rows.",
      );
    }

    if (recordKey === "") return records;
    const wrapper = safeObject();
    safeAssign(wrapper, recordKey, records);
    return wrapper;
  },
};

/** Determine one column spec per key in the union, in first-seen order. */
function deriveColumns(
  records: readonly Record<string, unknown>[],
  deadline: Deadline,
): ColumnSpec[] {
  const order: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    deadline.check();
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key);
        order.push(key);
      }
    }
  }

  return order.map((key) => {
    let type: TypeCode | null = null;
    let optional = false;
    for (const record of records) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        optional = true;
        continue;
      }
      const observed = typeOf(record[key]);
      if (type === null) type = observed;
      else if (type !== observed) type = "m";
    }
    return { key, type: type ?? "u", optional };
  });
}

function typeOf(value: unknown): TypeCode {
  if (value === null) return "u";
  switch (typeof value) {
    case "string":
      return "s";
    case "number":
      return "n";
    case "boolean":
      return "b";
    default:
      return "m";
  }
}

function parseColumns(line: string): ColumnSpec[] {
  const specs: ColumnSpec[] = [];
  for (const part of line.split(",")) {
    const idx = part.lastIndexOf(":");
    if (idx < 0) throw new WCOParseError("Malformed column declaration.");
    const key = decodeToken(part.slice(0, idx));
    let flag = part.slice(idx + 1);
    let optional = false;
    if (flag.endsWith("?")) {
      optional = true;
      flag = flag.slice(0, -1);
    }
    if (
      flag !== "s" &&
      flag !== "n" &&
      flag !== "b" &&
      flag !== "u" &&
      flag !== "m"
    ) {
      throw new WCOParseError("Unknown column type code.");
    }
    specs.push({ key, type: flag, optional });
  }
  return specs;
}

/**
 * Encode a header token so a key containing a comma, colon, space, or newline can
 * never split the header. Percent-encoding keeps it reversible and unambiguous.
 */
function encodeToken(token: string): string {
  let out = "";
  for (const char of token) {
    if (
      char === "," ||
      char === ":" ||
      char === " " ||
      char === "\n" ||
      char === "\r" ||
      char === "%" ||
      char === "?"
    ) {
      out += `%${char.codePointAt(0)!.toString(16).padStart(2, "0").toUpperCase()}`;
    } else {
      out += char;
    }
  }
  return out === "" ? "%00" : out;
}

function decodeToken(token: string): string {
  if (token === "%00") return "";
  return token.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

/** Encode one cell, quoting per RFC 4180 when the value contains a special char. */
function encodeCell(value: unknown, type: TypeCode): string {
  if (type === "m" || !isJsonPrimitive(value)) {
    // Mixed columns carry their own JSON so type information is never lost.
    return quote(JSON.stringify(value) ?? "null");
  }
  if (value === null) return "u";
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number") return String(value);
  // Strings. The empty string must be distinguishable from null, so it is
  // written as an explicit pair of quotes.
  if (value === "") return '""';
  return quote(value);
}

function decodeCell(cell: string, type: TypeCode): unknown {
  if (type === "m") {
    const raw = unquote(cell);
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new WCOParseError("Malformed JSON in a mixed-type cell.");
    }
  }
  if (type === "u") return null;
  if (type === "b") {
    if (cell === "t") return true;
    if (cell === "f") return false;
    throw new WCOParseError("Malformed boolean cell.");
  }
  if (type === "n") {
    const parsed = Number(cell);
    if (!Number.isFinite(parsed) || cell.trim() === "") {
      throw new WCOParseError("Malformed numeric cell.");
    }
    return parsed;
  }
  if (cell === "u") return null;
  return unquote(cell);
}

function quote(value: string): string {
  if (
    /[",\r\n]/.test(value) ||
    value === "u" ||
    value === "t" ||
    value === "f" ||
    value === ""
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function unquote(cell: string): string {
  if (cell.length >= 2 && cell.startsWith('"') && cell.endsWith('"')) {
    return cell.slice(1, -1).replace(/""/g, '"');
  }
  return cell;
}

/** Split on newlines that are not inside a quoted field. */
function splitPhysicalLines(text: string): string[] {
  return text.split("\n");
}

/**
 * Read one logical row starting at `start`, joining physical lines when a quoted
 * field spans a newline. Returns the parsed cells and the next cursor position.
 */
function readRow(
  lines: readonly string[],
  start: number,
  expectedCells: number,
): { cells: string[] | null; next: number } {
  let cursor = start;
  let buffer = lines[cursor] ?? "";
  if (cursor === lines.length - 1 && buffer === "")
    return { cells: null, next: cursor + 1 };
  cursor += 1;

  // Continue absorbing lines while quotes are unbalanced.
  while (countUnescapedQuotes(buffer) % 2 !== 0 && cursor < lines.length) {
    buffer += `\n${lines[cursor] ?? ""}`;
    cursor += 1;
  }

  const cells = parseCsvLine(buffer);
  if (cells.length !== expectedCells) {
    throw new WCOParseError(
      "Row column count does not match the declared schema.",
    );
  }
  return { cells, next: cursor };
}

function countUnescapedQuotes(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') count += 1;
  }
  return count;
}

/** RFC 4180 field splitter. Does not use a regex, so it cannot backtrack. */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  let quotedField = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '""';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      quotedField = true;
      continue;
    }
    if (char === ",") {
      cells.push(quotedField ? `"${current}"` : current);
      current = "";
      quotedField = false;
      continue;
    }
    current += char;
  }
  cells.push(quotedField ? `"${current}"` : current);
  return cells;
}
