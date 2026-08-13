/**
 * TRON — Token Reduced Object Notation.
 *
 * Specification: https://github.com/tron-format/tron-format.github.io/blob/main/SPEC.md (MIT).
 * TRON is a JSON superset that hoists repeated object shapes into `class`
 * declarations so property names are written once instead of per record.
 *
 * At the time of writing the TRON project publishes a specification and a web
 * playground but no JavaScript package WCO could pin and vendor, so this adapter
 * implements the specification directly and credits it. It deliberately emits
 * only the conservative subset of the grammar: positional arguments, no named
 * arguments, no comments, no class inheritance, and no trailing commas. That
 * subset is fully round-trippable and avoids the ambiguity the richer syntax
 * allows.
 *
 * Class-promotion rule: the specification's own "Token Efficient Encoding
 * Strategies" section notes that the greedy strategy "does not always guarantee
 * fewer tokens than pure JSON encoding", and gives a provably-safe alternative:
 * promote a shape to a class only when it has x > 1 properties and appears
 * n > (2x + 3) / (2x - 2) times. WCO uses the provably-safe rule, because a
 * router whose job is to never lose to its own baseline must not adopt a
 * heuristic its own specification describes as sometimes worse.
 */
import {
  assertOutputSize,
  Deadline,
  isPlainObject,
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

/** Class names are drawn from single-character identifiers first, per the spec's advice. */
const CLASS_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

interface ShapeInfo {
  /** Ordered property list that defines the shape. */
  keys: string[];
  /** Serialized key signature used for grouping. */
  signature: string;
  /** How many times this exact shape occurs. */
  count: number;
  /** Assigned class name, or null when the shape stays plain JSON. */
  className: string | null;
}

export const tronAdapter: WCOAdapter = {
  id: "tron",
  version: "1.0.0+spec.2025-11-22",
  category: "structured",
  loss: "lossless",
  status: "beta",
  title: "TRON",
  description:
    "Token Reduced Object Notation. Hoists repeated object shapes into class declarations so property names appear once. Strongest on repeated schemas, tool definitions, and similarly shaped records.",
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
    reversible: true,
    browserSafe: true,
    requiresIsolatedWorker: false,
    maxSafeInputCharacters: 2_000_000,
  },
  provenance: {
    license: "MIT",
    source: "https://github.com/tron-format/tron-format.github.io",
    upstreamVersion:
      "TRON SPEC (repository main, 2025-11-22 initial publication)",
    owner: "wco-ai/core",
    vendored: true,
  },

  supports(profile: InputProfile, target: TargetProfile): SupportResult {
    if (profile.category !== "structured") {
      return { supported: false, code: "wrong-category" };
    }
    if (profile.hasNonJsonValues) {
      return { supported: false, code: "non-json-values" };
    }
    if (profile.hasHostileKeys) {
      return {
        supported: false,
        code: "shape-unsupported",
        reason: "A reserved property name cannot be safely reconstructed.",
      };
    }
    if (profile.baselineCharacters > this.capabilities.maxSafeInputCharacters) {
      return { supported: false, code: "too-large" };
    }
    void target;

    // TRON needs a repeated shape to amortize a class declaration.
    const confidence =
      profile.recordCount >= 4 ? 0.8 : profile.recordCount >= 2 ? 0.45 : 0.15;
    return { supported: true, confidence };
  },

  compress(input: unknown, options: AdapterOptions): AdapterResult {
    const deadline = new Deadline(options.limits.cpuDeadlineMs);
    const shapes = new Map<string, ShapeInfo>();
    collectShapes(input, shapes, 0, options.limits.maxDepth, deadline);

    // Apply the specification's provably-safe promotion rule.
    let classIndex = 0;
    const promoted: ShapeInfo[] = [];
    for (const shape of [...shapes.values()].sort(
      (a, b) => b.count - a.count || a.signature.localeCompare(b.signature),
    )) {
      const x = shape.keys.length;
      const n = shape.count;
      if (x > 1 && n > (2 * x + 3) / (2 * x - 2)) {
        shape.className = classNameFor(classIndex);
        classIndex += 1;
        promoted.push(shape);
      }
    }

    const header = promoted
      .map(
        (shape) =>
          `class ${shape.className as string}: ${shape.keys.map(encodeIdentifier).join(",")}`,
      )
      .join("\n");

    const body = writeValue(
      input,
      shapes,
      0,
      options.limits.maxDepth,
      deadline,
    );
    const output = header === "" ? body : `${header}\n${body}`;
    assertOutputSize(output, options.limits);

    return {
      output,
      instructionText:
        'The data below is TRON, a JSON superset. Lines beginning with "class" declare an ordered property list for a repeated object shape. A call such as A(1,"x") builds an object by matching those values to that class\'s properties in order. Everything else follows JSON syntax.',
      meta: { classes: promoted.length, shapes: shapes.size },
    };
  },

  decompress(output: string, options: AdapterOptions): unknown {
    const parser = new TronParser(
      output,
      options.limits.maxDepth,
      options.limits.cpuDeadlineMs,
    );
    const value = parser.parseDocument();
    assertOutputSize(output, options.limits);
    return value;
  },
};

function classNameFor(index: number): string {
  const letter = CLASS_ALPHABET[index % 26] as string;
  const cycle = Math.floor(index / 26);
  return cycle === 0 ? letter : `${letter}${cycle}`;
}

/** Walk the payload counting how often each distinct object shape appears. */
function collectShapes(
  value: unknown,
  shapes: Map<string, ShapeInfo>,
  depth: number,
  maxDepth: number,
  deadline: Deadline,
): void {
  deadline.check();
  if (depth > maxDepth)
    throw new WCOParseError(
      "Input nesting exceeds the configured depth limit.",
    );

  if (Array.isArray(value)) {
    for (const item of value)
      collectShapes(item, shapes, depth + 1, maxDepth, deadline);
    return;
  }
  if (!isPlainObject(value)) return;

  const keys = Object.keys(value);
  if (keys.length > 0) {
    const signature = JSON.stringify(keys);
    const existing = shapes.get(signature);
    if (existing) existing.count += 1;
    else shapes.set(signature, { keys, signature, count: 1, className: null });
  }
  for (const key of keys) {
    collectShapes(value[key], shapes, depth + 1, maxDepth, deadline);
  }
}

/** Serialize a value, using class instantiation where a shape was promoted. */
function writeValue(
  value: unknown,
  shapes: Map<string, ShapeInfo>,
  depth: number,
  maxDepth: number,
  deadline: Deadline,
): string {
  deadline.check();
  if (depth > maxDepth)
    throw new WCOParseError(
      "Input nesting exceeds the configured depth limit.",
    );

  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new WCOParseError("Non-finite numbers cannot be represented.");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      writeValue(item, shapes, depth + 1, maxDepth, deadline),
    );
    return `[${items.join(",")}]`;
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    const shape = shapes.get(JSON.stringify(keys));
    const values = keys.map((key) =>
      writeValue(value[key], shapes, depth + 1, maxDepth, deadline),
    );
    if (shape?.className) {
      return `${shape.className}(${values.join(",")})`;
    }
    const pairs = keys.map(
      (key, i) => `${JSON.stringify(key)}:${values[i] as string}`,
    );
    return `{${pairs.join(",")}}`;
  }

  throw new WCOParseError(
    "Value type cannot be represented in TRON without loss.",
  );
}

/**
 * Identifiers are quoted whenever they are not a bare word, exactly as the
 * specification requires, so a property name containing a comma or colon cannot
 * break out of the class declaration.
 */
function encodeIdentifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * A recursive-descent TRON parser.
 *
 * Hand-written rather than regex-driven so it cannot suffer catastrophic
 * backtracking, and depth-limited so a nested payload cannot exhaust the stack.
 */
class TronParser {
  private readonly text: string;
  private pos = 0;
  private readonly classes = new Map<string, string[]>();
  private readonly maxDepth: number;
  private readonly deadline: Deadline;

  constructor(text: string, maxDepth: number, cpuDeadlineMs: number) {
    this.text = text;
    this.maxDepth = maxDepth;
    this.deadline = new Deadline(cpuDeadlineMs);
  }

  parseDocument(): unknown {
    this.skipTrivia();
    while (this.peekKeyword("class")) {
      this.parseClassDeclaration();
      this.skipTrivia();
    }
    const value = this.parseValue(0);
    this.skipTrivia();
    if (this.pos < this.text.length) {
      throw new WCOParseError(
        "Unexpected trailing content after the TRON document.",
      );
    }
    return value;
  }

  private parseClassDeclaration(): void {
    this.expectWord("class");
    this.skipInlineSpace();
    const name = this.readClassName();
    this.skipInlineSpace();
    this.expectChar(":");
    const keys: string[] = [];
    for (;;) {
      this.deadline.check();
      this.skipTrivia();
      if (this.atClassBoundary()) break;
      keys.push(this.readIdentifier());
      this.skipInlineSpace();
      if (this.text[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      // A newline also separates properties; the boundary check ends the list.
      if (this.text[this.pos] === "\n" || this.text[this.pos] === ";") {
        continue;
      }
      break;
    }
    if (keys.length === 0)
      throw new WCOParseError(
        "A TRON class must declare at least one property.",
      );
    if (this.classes.has(name))
      throw new WCOParseError("Duplicate TRON class declaration.");
    this.classes.set(name, keys);
    this.skipInlineSpace();
    if (this.text[this.pos] === ";") this.pos += 1;
  }

  /** True when the next token starts a new class or the data section. */
  private atClassBoundary(): boolean {
    const save = this.pos;
    this.skipTrivia();
    if (this.pos >= this.text.length) return true;
    if (this.peekKeyword("class")) {
      this.pos = save;
      return true;
    }
    // A bare identifier followed by "(" is a class instantiation, i.e. data.
    const idStart = this.pos;
    if (/[A-Za-z_"]/.test(this.text[this.pos] as string)) {
      try {
        this.readIdentifier();
        this.skipInlineSpace();
        const isCall = this.text[this.pos] === "(";
        this.pos = save;
        void idStart;
        return isCall;
      } catch {
        this.pos = save;
        return false;
      }
    }
    this.pos = save;
    // Any JSON-ish opener means the data section has begun.
    return /[[{\-0-9tfn]/.test(this.text[this.pos] as string);
  }

  private parseValue(depth: number): unknown {
    this.deadline.check();
    if (depth > this.maxDepth)
      throw new WCOParseError("TRON document exceeds the depth limit.");
    this.skipTrivia();
    const char = this.text[this.pos];
    if (char === undefined)
      throw new WCOParseError("Unexpected end of TRON document.");

    if (char === "[") return this.parseArray(depth);
    if (char === "{") return this.parseObject(depth);
    if (char === '"') return this.readString();
    if (char === "t" || char === "f" || char === "n") {
      const literal = this.tryReadLiteral();
      if (literal !== undefined) return literal.value;
    }
    if (char === "-" || (char >= "0" && char <= "9")) return this.readNumber();
    return this.parseClassInstantiation(depth);
  }

  private parseArray(depth: number): unknown[] {
    this.expectChar("[");
    const out: unknown[] = [];
    this.skipTrivia();
    if (this.text[this.pos] === "]") {
      this.pos += 1;
      return out;
    }
    for (;;) {
      this.deadline.check();
      out.push(this.parseValue(depth + 1));
      this.skipTrivia();
      const char = this.text[this.pos];
      if (char === ",") {
        this.pos += 1;
        this.skipTrivia();
        if (this.text[this.pos] === "]") {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (char === "]") {
        this.pos += 1;
        return out;
      }
      throw new WCOParseError("Malformed TRON array.");
    }
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.expectChar("{");
    const out = safeObject();
    this.skipTrivia();
    if (this.text[this.pos] === "}") {
      this.pos += 1;
      return out;
    }
    for (;;) {
      this.deadline.check();
      this.skipTrivia();
      const key = this.readString();
      this.skipTrivia();
      this.expectChar(":");
      safeAssign(out, key, this.parseValue(depth + 1));
      this.skipTrivia();
      const char = this.text[this.pos];
      if (char === ",") {
        this.pos += 1;
        this.skipTrivia();
        if (this.text[this.pos] === "}") {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (char === "}") {
        this.pos += 1;
        return out;
      }
      throw new WCOParseError("Malformed TRON object.");
    }
  }

  private parseClassInstantiation(depth: number): Record<string, unknown> {
    const name = this.readClassName();
    const keys = this.classes.get(name);
    if (!keys)
      throw new WCOParseError("Reference to an undeclared TRON class.");
    this.skipInlineSpace();
    this.expectChar("(");
    const values: unknown[] = [];
    this.skipTrivia();
    if (this.text[this.pos] !== ")") {
      for (;;) {
        this.deadline.check();
        values.push(this.parseValue(depth + 1));
        this.skipTrivia();
        const char = this.text[this.pos];
        if (char === ",") {
          this.pos += 1;
          this.skipTrivia();
          if (this.text[this.pos] === ")") break;
          continue;
        }
        if (char === ")") break;
        throw new WCOParseError("Malformed TRON class instantiation.");
      }
    }
    this.expectChar(")");
    if (values.length !== keys.length) {
      throw new WCOParseError(
        "TRON class instantiation argument count does not match its declaration.",
      );
    }
    const out = safeObject();
    for (let i = 0; i < keys.length; i += 1) {
      safeAssign(out, keys[i] as string, values[i]);
    }
    return out;
  }

  private tryReadLiteral(): { value: boolean | null } | undefined {
    if (
      this.text.startsWith("true", this.pos) &&
      !this.isIdentifierChar(this.text[this.pos + 4])
    ) {
      this.pos += 4;
      return { value: true };
    }
    if (
      this.text.startsWith("false", this.pos) &&
      !this.isIdentifierChar(this.text[this.pos + 5])
    ) {
      this.pos += 5;
      return { value: false };
    }
    if (
      this.text.startsWith("null", this.pos) &&
      !this.isIdentifierChar(this.text[this.pos + 4])
    ) {
      this.pos += 4;
      return { value: null };
    }
    return undefined;
  }

  private isIdentifierChar(char: string | undefined): boolean {
    return char !== undefined && /[A-Za-z0-9_]/.test(char);
  }

  private readNumber(): number {
    const start = this.pos;
    if (this.text[this.pos] === "-") this.pos += 1;
    while (
      this.pos < this.text.length &&
      /[0-9]/.test(this.text[this.pos] as string)
    )
      this.pos += 1;
    if (this.text[this.pos] === ".") {
      this.pos += 1;
      while (
        this.pos < this.text.length &&
        /[0-9]/.test(this.text[this.pos] as string)
      )
        this.pos += 1;
    }
    if (this.text[this.pos] === "e" || this.text[this.pos] === "E") {
      this.pos += 1;
      if (this.text[this.pos] === "+" || this.text[this.pos] === "-")
        this.pos += 1;
      while (
        this.pos < this.text.length &&
        /[0-9]/.test(this.text[this.pos] as string)
      )
        this.pos += 1;
    }
    const raw = this.text.slice(start, this.pos);
    const parsed = Number(raw);
    if (raw === "" || !Number.isFinite(parsed))
      throw new WCOParseError("Malformed TRON number.");
    return parsed;
  }

  private readString(): string {
    if (this.text[this.pos] !== '"')
      throw new WCOParseError("Expected a quoted TRON string.");
    const start = this.pos;
    this.pos += 1;
    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === "\\") {
        this.pos += 2;
        continue;
      }
      if (char === '"') {
        this.pos += 1;
        const raw = this.text.slice(start, this.pos);
        try {
          return JSON.parse(raw) as string;
        } catch {
          throw new WCOParseError(
            "Malformed escape sequence in a TRON string.",
          );
        }
      }
      this.pos += 1;
    }
    throw new WCOParseError("Unterminated TRON string.");
  }

  private readIdentifier(): string {
    if (this.text[this.pos] === '"') return this.readString();
    const start = this.pos;
    while (
      this.pos < this.text.length &&
      /[A-Za-z0-9_]/.test(this.text[this.pos] as string)
    ) {
      this.pos += 1;
    }
    if (this.pos === start)
      throw new WCOParseError("Expected a TRON identifier.");
    return this.text.slice(start, this.pos);
  }

  private readClassName(): string {
    const start = this.pos;
    while (
      this.pos < this.text.length &&
      /[A-Za-z0-9_]/.test(this.text[this.pos] as string)
    ) {
      this.pos += 1;
    }
    if (this.pos === start)
      throw new WCOParseError("Expected a TRON class name.");
    const name = this.text.slice(start, this.pos);
    if (/^[0-9]/.test(name))
      throw new WCOParseError("A TRON class name cannot start with a digit.");
    return name;
  }

  private peekKeyword(word: string): boolean {
    if (!this.text.startsWith(word, this.pos)) return false;
    const next = this.text[this.pos + word.length];
    return next === " " || next === "\t";
  }

  private expectWord(word: string): void {
    if (!this.text.startsWith(word, this.pos))
      throw new WCOParseError(`Expected "${word}".`);
    this.pos += word.length;
  }

  private expectChar(char: string): void {
    if (this.text[this.pos] !== char)
      throw new WCOParseError(`Expected "${char}" in TRON document.`);
    this.pos += 1;
  }

  private skipInlineSpace(): void {
    while (this.text[this.pos] === " " || this.text[this.pos] === "\t")
      this.pos += 1;
  }

  /** Skip whitespace and full-line comments. */
  private skipTrivia(): void {
    for (;;) {
      const char = this.text[this.pos];
      if (char === " " || char === "\t" || char === "\n" || char === "\r") {
        this.pos += 1;
        continue;
      }
      if (char === "#") {
        while (this.pos < this.text.length && this.text[this.pos] !== "\n")
          this.pos += 1;
        continue;
      }
      return;
    }
  }
}
