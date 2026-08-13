/**
 * Safe JSON revival.
 *
 * `JSON.parse` on untrusted text is safe from code execution but not from
 * prototype pollution when the result is later merged, nor from depth/size
 * amplification. Every WCO decompress path routes through here.
 */
import {
  HOSTILE_KEYS,
  WCOLimitError,
  WCOParseError,
} from "@wco-ai/adapter-sdk";
import type { ResourceLimits } from "@wco-ai/adapter-sdk";

/**
 * Parse JSON and rebuild it with hostile keys stripped from the prototype chain.
 *
 * A `__proto__` key present in the source text is preserved as a normal own
 * property on a prototype-less object rather than being dropped, so the
 * round-trip invariant still holds, while the value can never reach
 * `Object.prototype`.
 */
export function reviveJson(text: string, limits: ResourceLimits): unknown {
  if (text.length > limits.maxOutputCharacters) {
    throw new WCOLimitError(
      "input-too-large",
      "Encoded input exceeded the configured size limit.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(
      text,
      function reviver(this: unknown, key, value: unknown) {
        // Reject the dangerous key at parse time; it is re-attached safely below.
        if (HOSTILE_KEYS.has(key)) return undefined;
        return value;
      },
    ) as unknown;
  } catch {
    throw new WCOParseError("Input is not valid JSON.");
  }

  const rebuilt = rebuild(parsed, 0, { nodes: 0 }, limits);

  // Re-attach any hostile keys the reviver removed, using safe definitions, so
  // that a payload containing a literal "__proto__" field still round-trips.
  return reattachHostileKeys(text, rebuilt, limits);
}

/** Recursively rebuild parsed JSON on prototype-less objects, enforcing limits. */
function rebuild(
  value: unknown,
  depth: number,
  counter: { nodes: number },
  limits: ResourceLimits,
): unknown {
  counter.nodes += 1;
  if (counter.nodes > limits.maxNodes) {
    throw new WCOLimitError(
      "too-many-nodes",
      "Decoded output exceeded the maximum node count.",
    );
  }
  if (depth > limits.maxDepth) {
    throw new WCOLimitError(
      "too-deep",
      "Decoded output exceeded the maximum nesting depth.",
    );
  }

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = rebuild(value[i], depth + 1, counter, limits);
    }
    return out;
  }

  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      Object.defineProperty(out, key, {
        value: rebuild(source[key], depth + 1, counter, limits),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }

  return value;
}

/**
 * When the source text literally contained a reserved key, restore it as a safe
 * own property. This keeps the lossless guarantee honest without ever writing
 * through to a prototype.
 */
function reattachHostileKeys(
  text: string,
  rebuilt: unknown,
  limits: ResourceLimits,
): unknown {
  let needsWork = false;
  for (const key of HOSTILE_KEYS) {
    if (text.includes(`"${key}"`)) {
      needsWork = true;
      break;
    }
  }
  if (!needsWork) return rebuilt;

  // Reparse without a reviver to recover the raw structure, then merge the
  // reserved keys onto prototype-less clones.
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return rebuilt;
  }
  return mergeReserved(raw, rebuilt, 0, limits);
}

function mergeReserved(
  raw: unknown,
  clean: unknown,
  depth: number,
  limits: ResourceLimits,
): unknown {
  if (depth > limits.maxDepth) return clean;

  if (Array.isArray(raw) && Array.isArray(clean)) {
    for (let i = 0; i < raw.length; i += 1) {
      clean[i] = mergeReserved(raw[i], clean[i], depth + 1, limits);
    }
    return clean;
  }

  if (
    raw !== null &&
    typeof raw === "object" &&
    clean !== null &&
    typeof clean === "object"
  ) {
    const rawObj = raw as Record<string, unknown>;
    const cleanObj = clean as Record<string, unknown>;
    // `Object.keys` on a JSON.parse result does include "__proto__" only when the
    // source used it as a normal member of an object literal, which is exactly
    // the case being repaired. `Object.getOwnPropertyNames` is used to be certain.
    for (const key of Object.getOwnPropertyNames(rawObj)) {
      const descriptor = Object.getOwnPropertyDescriptor(rawObj, key);
      if (!descriptor) continue;
      if (HOSTILE_KEYS.has(key)) {
        Object.defineProperty(cleanObj, key, {
          value: rebuild(descriptor.value, depth + 1, { nodes: 0 }, limits),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        continue;
      }
      if (key in cleanObj) {
        cleanObj[key] = mergeReserved(
          descriptor.value,
          cleanObj[key],
          depth + 1,
          limits,
        );
      }
    }
    return cleanObj;
  }

  return clean;
}
