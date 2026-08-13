# Authoring an adapter

An adapter teaches WCO one additional way to represent a payload. The router
then decides — per payload, per model — whether that representation actually
costs fewer tokens than sending the original.

You do not need to make your adapter win. You need to make it **honest about
when it loses**, and the router will do the rest.

## The contract

```ts
import type { Adapter } from "@wco-ai/adapter-sdk";

export const myAdapter: Adapter = {
  id: "my-format",
  version: "1.0.0",
  label: "My Format",
  loss: "lossless",

  /**
   * Cheap, pure, and total: given a profile of the payload, may this adapter be
   * used at all? Return a refusal with a reason rather than throwing later.
   */
  supports(profile) {
    if (!profile.isArrayOfObjects) {
      return {
        ok: false,
        reason: "Only an array of objects can be tabulated.",
      };
    }
    if (profile.hasNegativeZero) {
      return { ok: false, reason: "This format cannot preserve -0." };
    }
    return { ok: true };
  },

  /** Deterministic. The same input must always produce the same output. */
  compress(value, context) {
    return { output: encodeSomehow(value) };
  },

  /** Must return a value deeply equal to what `compress` received. */
  decompress(text) {
    return decodeSomehow(text);
  },

  /**
   * What the model must be told in order to read this format. Its token cost is
   * subtracted from the saving, so keep it as short as it can be while remaining
   * unambiguous.
   */
  instruction: "Rows are pipe-delimited. The first row names the fields.",
};
```

## Why `supports` matters more than it looks

`supports` is where honesty is implemented. The temptation with a new format is
to accept everything and degrade quietly on the awkward cases. WCO does the
opposite: an adapter that cannot represent something must say so, and the router
will pick something else or keep the baseline.

A worked example from the shipped TOON adapter: the TOON specification mandates
that `-0` serializes as `0`. That is a defensible spec decision, but it means a
payload containing `-0` cannot round-trip. Rather than quietly rounding and still
advertising `loss: "lossless"`, the adapter declines the payload. The same
applies to a literal `__proto__` key. The result is that when WCO says
"lossless", the word means what it says.

## The instruction is a real cost

Every adapter that changes the representation must explain itself to the model,
and that explanation is tokens. On a 40-row table an instruction is noise; on a
three-row object it is often more expensive than everything it saves. This is
precisely why WCO keeps the baseline so often, and why an adapter cannot be
evaluated on compression ratio alone.

Write the shortest instruction that leaves no ambiguity. Do not include examples
unless the format is genuinely unguessable without one.

## Conformance

```ts
import { runConformance } from "@wco-ai/adapter-sdk/harness";
import { myAdapter } from "./my-adapter";

runConformance(myAdapter);
```

This runs your adapter against the shared hostile-input corpus and asserts:

| Property         | What is checked                                                      |
| ---------------- | -------------------------------------------------------------------- |
| Round trip       | `decompress(compress(x))` deeply equals `x` for every accepted input |
| Type fidelity    | `1` vs `"1"`, `true` vs `"true"`, `null` vs `""`, `"0001"` vs `1`    |
| Determinism      | Repeated `compress` calls produce byte-identical output              |
| Totality         | `supports` never throws, on any input including cyclic and huge      |
| Refusal honesty  | Anything `supports` accepts must actually round-trip                 |
| Resource limits  | Ceilings on nodes, depth, and output size are respected              |
| Injection safety | A literal `__proto__` key never pollutes a prototype                 |

Expect to fail on the first run. The corpus contains the values that break real
implementations, which is the entire reason it exists.

## Getting into the default candidate set

Adapters ship in one of two states:

**Benchmark-only** — measured and published, but not offered to the router. This
is the right home for a format that is interesting but not a winner.

**Default candidate** — considered on every matching request. Requires winning
at least one dataset family in the benchmark suite, and passing conformance.

Add your adapter to `benchmarks/datasets` if it needs a payload shape the suite
does not yet cover, then run `pnpm bench` and include the regenerated results.
If your adapter never wins, say so in your pull request — that is a legitimate
and publishable finding, not a failure.
