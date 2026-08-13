import {
  Deadline,
  HOSTILE_KEYS,
  isJsonPrimitive,
  isPlainObject,
} from "./guards.js";
import { WCOLimitError } from "./types.js";
import type {
  AdapterCategory,
  InputProfile,
  PayloadShape,
  ResourceLimits,
} from "./types.js";

/** Characters that make a value risky inside delimiter-based formats. */
const DELIMITER_RISK = /[,\t;|:"'\\\r\n]/;

interface WalkState {
  nodeCount: number;
  maxDepth: number;
  hasNonJsonValues: boolean;
  hasNegativeZero: boolean;
  hasHostileKeys: boolean;
  hasDelimiterRisk: boolean;
  hasNewlines: boolean;
  longestStringLength: number;
  numericLeaves: number;
  totalLeaves: number;
}

/**
 * Walk a value to collect the structural facts every adapter needs, enforcing
 * node-count and depth limits during the walk so a hostile payload cannot make
 * the profiler itself the denial-of-service vector.
 */
function walk(
  value: unknown,
  depth: number,
  state: WalkState,
  limits: ResourceLimits,
  deadline: Deadline,
): void {
  deadline.check();
  state.nodeCount += 1;
  if (state.nodeCount > limits.maxNodes) {
    throw new WCOLimitError(
      "too-many-nodes",
      "Input exceeded the maximum node count.",
    );
  }
  if (depth > state.maxDepth) state.maxDepth = depth;
  if (depth > limits.maxDepth) {
    throw new WCOLimitError(
      "too-deep",
      "Input exceeded the maximum nesting depth.",
    );
  }

  if (Array.isArray(value)) {
    for (const item of value) walk(item, depth + 1, state, limits, deadline);
    return;
  }

  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (HOSTILE_KEYS.has(key)) state.hasHostileKeys = true;
      if (DELIMITER_RISK.test(key)) state.hasDelimiterRisk = true;
      walk(value[key], depth + 1, state, limits, deadline);
    }
    return;
  }

  state.totalLeaves += 1;

  if (typeof value === "string") {
    if (value.length > state.longestStringLength)
      state.longestStringLength = value.length;
    if (DELIMITER_RISK.test(value)) state.hasDelimiterRisk = true;
    if (value.includes("\n") || value.includes("\r")) state.hasNewlines = true;
    return;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) state.hasNonJsonValues = true;
    else {
      state.numericLeaves += 1;
      if (Object.is(value, -0)) state.hasNegativeZero = true;
    }
    return;
  }

  if (value === null || typeof value === "boolean") return;

  // bigint, symbol, function, undefined, Date, Map, Set, class instances.
  state.hasNonJsonValues = true;
}

/** Classify the top-level structural shape of a value. */
function classifyShape(
  value: unknown,
  uniformKeys: boolean,
  flatRecords: boolean,
): PayloadShape {
  if (Array.isArray(value)) {
    if (value.length === 0) return "empty";
    const allObjects = value.every((v) => isPlainObject(v));
    if (allObjects) {
      return uniformKeys && flatRecords
        ? "uniform-object-array"
        : "mixed-object-array";
    }
    if (value.every((v) => isJsonPrimitive(v))) return "primitive-array";
    return "mixed-object-array";
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return "empty";
    const nested = keys.some((k) => {
      const v = value[k];
      return Array.isArray(v) || isPlainObject(v);
    });
    return nested ? "nested-object" : "flat-object";
  }
  if (typeof value === "string") return "text";
  return "scalar";
}

/**
 * Find the record array a tabular adapter would target. Handles both a bare
 * array and the very common `{ items: [...] }` single-key wrapper.
 */
export function findRecordArray(
  value: unknown,
): Record<string, unknown>[] | null {
  const candidate = Array.isArray(value)
    ? value
    : unwrapSingleArrayProperty(value);
  if (!candidate || candidate.length === 0) return null;
  if (!candidate.every((item) => isPlainObject(item))) return null;
  return candidate as Record<string, unknown>[];
}

function unwrapSingleArrayProperty(value: unknown): unknown[] | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  const only = value[keys[0] as string];
  return Array.isArray(only) ? only : null;
}

/**
 * Build the shared input profile. This is the only place that walks the payload
 * structurally; adapters read the profile instead of repeating the work.
 */
export function profileInput(
  value: unknown,
  limits: ResourceLimits,
  options: { category?: AdapterCategory; baselineCharacters: number },
): InputProfile {
  const deadline = new Deadline(limits.cpuDeadlineMs);
  const state: WalkState = {
    nodeCount: 0,
    maxDepth: 0,
    hasNonJsonValues: false,
    hasNegativeZero: false,
    hasHostileKeys: false,
    hasDelimiterRisk: false,
    hasNewlines: false,
    longestStringLength: 0,
    numericLeaves: 0,
    totalLeaves: 0,
  };

  walk(value, 0, state, limits, deadline);

  const records = findRecordArray(value);
  let keyUnion: string[] = [];
  let uniformKeys = false;
  let flatRecords = false;
  let recordCount = 0;

  if (records) {
    recordCount = records.length;
    const seen = new Set<string>();
    const firstKeys = Object.keys(records[0] as Record<string, unknown>);
    uniformKeys = true;
    flatRecords = true;
    for (const record of records) {
      deadline.check();
      const keys = Object.keys(record);
      if (keys.length !== firstKeys.length) uniformKeys = false;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i] as string;
        seen.add(key);
        if (firstKeys[i] !== key) uniformKeys = false;
        const cell = record[key];
        if (!isJsonPrimitive(cell)) flatRecords = false;
      }
    }
    keyUnion = [...seen];
    if (keyUnion.length !== firstKeys.length) uniformKeys = false;
  }

  const category: AdapterCategory =
    options.category ?? (typeof value === "string" ? "text" : "structured");

  return Object.freeze({
    category,
    shape:
      category === "text"
        ? "text"
        : classifyShape(value, uniformKeys, flatRecords),
    baselineCharacters: options.baselineCharacters,
    nodeCount: state.nodeCount,
    maxDepth: state.maxDepth,
    recordCount,
    keyUnion: Object.freeze(keyUnion),
    uniformKeys,
    flatRecords,
    hasDelimiterRisk: state.hasDelimiterRisk,
    hasNewlines: state.hasNewlines,
    hasNonJsonValues: state.hasNonJsonValues,
    hasNegativeZero: state.hasNegativeZero,
    hasHostileKeys: state.hasHostileKeys,
    longestStringLength: state.longestStringLength,
    numericLeafRatio:
      state.totalLeaves === 0 ? 0 : state.numericLeaves / state.totalLeaves,
  });
}
