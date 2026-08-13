/**
 * Cross-adapter conformance harness.
 *
 * Any adapter claiming `loss: 'lossless'` must satisfy the round-trip invariant
 * for the entire hostile-input corpus. This harness is exported so third-party
 * adapter authors run the identical suite WCO runs, rather than substituting
 * their own project's tests.
 */
import { DEFAULT_LIMITS, resolveLimits } from "../guards.js";
import { profileInput } from "../profile.js";
import type {
  AdapterOptions,
  ResourceLimits,
  TargetProfile,
  WCOAdapter,
} from "../types.js";

export interface HarnessCase {
  name: string;
  value: unknown;
  /**
   * When set, the adapter is expected to reject this input rather than encode
   * it. Used for oversized, hostile, and non-JSON fixtures.
   */
  expectRejection?: boolean;
}

export interface HarnessFailure {
  case: string;
  kind:
    | "unsupported"
    | "threw"
    | "round-trip-mismatch"
    | "nondeterministic"
    | "expected-rejection";
  detail: string;
}

export interface HarnessReport {
  adapterId: string;
  adapterVersion: string;
  total: number;
  encoded: number;
  skipped: number;
  failures: HarnessFailure[];
  passed: boolean;
}

/** Build a neutral target profile for harness runs. */
export function harnessTarget(
  overrides: Partial<TargetProfile> = {},
): TargetProfile {
  return {
    tokenizer: { id: "harness-estimate", exact: false },
    allowedLoss: "lossless",
    objective: "balanced",
    ...overrides,
  };
}

function buildOptions(
  value: unknown,
  limits: ResourceLimits,
  target: TargetProfile,
): AdapterOptions {
  const baseline = safeStringify(value);
  return {
    profile: profileInput(value, limits, {
      baselineCharacters: baseline.length,
    }),
    target,
    limits,
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "";
  }
}

/**
 * Structural deep equality that treats objects created with `Object.create(null)`
 * as equal to plain objects, ignores key order, and does not use JSON string
 * comparison (which would hide `undefined`/key-order differences).
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (typeof a === "number" && typeof b === "number") {
    return Number.isNaN(a) && Number.isNaN(b) ? true : a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    if (ak.length !== bk.length) return false;
    for (let i = 0; i < ak.length; i += 1) {
      if (ak[i] !== bk[i]) return false;
    }
    for (const key of ak) {
      if (
        !deepEqual(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Run the lossless round-trip and determinism invariants over a corpus.
 *
 * A case the adapter legitimately declines (`supports` returns false) is
 * counted as skipped, not failed: declining is the correct safe behavior. A
 * case the adapter *accepts* and then round-trips incorrectly is a hard failure.
 */
export function runConformance(
  adapter: WCOAdapter,
  cases: readonly HarnessCase[],
  options: {
    limits?: Partial<ResourceLimits>;
    target?: Partial<TargetProfile>;
  } = {},
): HarnessReport {
  const limits = resolveLimits(options.limits ?? DEFAULT_LIMITS);
  const target = harnessTarget(options.target);
  const failures: HarnessFailure[] = [];
  let encoded = 0;
  let skipped = 0;

  for (const testCase of cases) {
    let adapterOptions: AdapterOptions;
    try {
      adapterOptions = buildOptions(testCase.value, limits, target);
    } catch (error) {
      // The profiler itself rejected the payload (too deep, too many nodes).
      if (!testCase.expectRejection) {
        skipped += 1;
      }
      void error;
      continue;
    }

    const support = adapter.supports(adapterOptions.profile, target);
    if (!support.supported) {
      if (testCase.expectRejection) {
        encoded += 0;
      } else {
        skipped += 1;
      }
      continue;
    }

    let first: string;
    try {
      first = adapter.compress(testCase.value, adapterOptions).output;
    } catch (error) {
      if (testCase.expectRejection) {
        continue;
      }
      failures.push({
        case: testCase.name,
        kind: "threw",
        detail: error instanceof Error ? error.message : "unknown error",
      });
      continue;
    }

    if (testCase.expectRejection) {
      failures.push({
        case: testCase.name,
        kind: "expected-rejection",
        detail: "Adapter encoded a payload it should have rejected.",
      });
      continue;
    }

    encoded += 1;

    if (adapter.capabilities.deterministic) {
      const second = adapter.compress(testCase.value, adapterOptions).output;
      if (second !== first) {
        failures.push({
          case: testCase.name,
          kind: "nondeterministic",
          detail: "Two encodes of identical input produced different output.",
        });
        continue;
      }
    }

    if (adapter.loss === "lossless") {
      if (typeof adapter.decompress !== "function") {
        failures.push({
          case: testCase.name,
          kind: "round-trip-mismatch",
          detail: "Adapter claims lossless but implements no decompress().",
        });
        continue;
      }
      let decoded: unknown;
      try {
        decoded = adapter.decompress(first, adapterOptions);
      } catch (error) {
        failures.push({
          case: testCase.name,
          kind: "threw",
          detail: `decompress threw: ${error instanceof Error ? error.message : "unknown"}`,
        });
        continue;
      }
      if (!deepEqual(decoded, testCase.value)) {
        failures.push({
          case: testCase.name,
          kind: "round-trip-mismatch",
          detail:
            "decompress(compress(value)) did not deep-equal the original value.",
        });
      }
    }
  }

  return {
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    total: cases.length,
    encoded,
    skipped,
    failures,
    passed: failures.length === 0,
  };
}
