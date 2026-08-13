import { WCOLimitError } from "./types.js";
import type { ResourceLimits } from "./types.js";

/** Keys that must never be written onto a reconstructed object. */
export const HOSTILE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Conservative default ceilings. Callers may tighten but not silently widen. */
export const DEFAULT_LIMITS: ResourceLimits = Object.freeze({
  maxInputCharacters: 5_000_000,
  maxOutputCharacters: 5_000_000,
  maxNodes: 1_000_000,
  maxDepth: 64,
  maxDeclaredArrayLength: 1_000_000,
  cpuDeadlineMs: 5_000,
});

/** Merge caller limits over the defaults, clamping to the defaults' ceilings. */
export function resolveLimits(
  partial?: Partial<ResourceLimits>,
): ResourceLimits {
  if (!partial) return DEFAULT_LIMITS;
  const merged: ResourceLimits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ResourceLimits)[]) {
    const value = partial[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      merged[key] = Math.min(value, DEFAULT_LIMITS[key]);
    }
  }
  return Object.freeze(merged);
}

/**
 * Create an object with no prototype, so assigning an attacker-controlled key
 * such as `__proto__` cannot reach `Object.prototype`.
 */
export function safeObject<T = unknown>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Assign a key onto a reconstructed object, rejecting prototype-pollution keys.
 * Used by every `decompress` implementation.
 */
export function safeAssign(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (HOSTILE_KEYS.has(key)) {
    throw new WCOLimitError(
      "hostile-key",
      "Rejected a reserved property name in decoded input.",
    );
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** A monotonic deadline guard that does not depend on wall-clock changes. */
export class Deadline {
  private readonly start: number;
  private readonly budgetMs: number;
  private checks = 0;

  constructor(budgetMs: number) {
    this.budgetMs = budgetMs;
    this.start = nowMs();
  }

  /**
   * Throw if the CPU budget is exhausted. Called inside hot loops. Only samples
   * the clock every 512 calls so the guard itself stays cheap.
   */
  check(): void {
    this.checks += 1;
    if ((this.checks & 511) !== 0) return;
    if (nowMs() - this.start > this.budgetMs) {
      throw new WCOLimitError(
        "cpu-deadline",
        "Optimization exceeded its time budget.",
      );
    }
  }

  /** Force a clock sample regardless of the sampling interval. */
  checkNow(): void {
    if (nowMs() - this.start > this.budgetMs) {
      throw new WCOLimitError(
        "cpu-deadline",
        "Optimization exceeded its time budget.",
      );
    }
  }

  elapsedMs(): number {
    return nowMs() - this.start;
  }
}

/** High-resolution clock available in both Node and browsers. */
export function nowMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

/** Assert a produced string fits the output ceiling before it is returned. */
export function assertOutputSize(output: string, limits: ResourceLimits): void {
  if (output.length > limits.maxOutputCharacters) {
    throw new WCOLimitError(
      "output-too-large",
      "Decoded or encoded output exceeded the configured size limit.",
    );
  }
}

/** Assert a declared array length is plausible before allocating for it. */
export function assertDeclaredLength(
  declared: number,
  limits: ResourceLimits,
): void {
  if (!Number.isInteger(declared) || declared < 0) {
    throw new WCOLimitError(
      "bad-declared-length",
      "Declared record count is not a valid integer.",
    );
  }
  if (declared > limits.maxDeclaredArrayLength) {
    throw new WCOLimitError(
      "declared-length-too-large",
      "Declared record count exceeded the configured limit.",
    );
  }
}

/**
 * True when a value is a plain JSON object (not an array, null, class instance,
 * Map, Set, Date, or any exotic object).
 */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/** True when a value can be represented in JSON without loss. */
export function isJsonPrimitive(
  value: unknown,
): value is string | number | boolean | null {
  if (value === null) return true;
  const t = typeof value;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(value as number);
  return false;
}
