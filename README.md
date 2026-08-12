# WCO — Word & Context Optimization

**Use fewer tokens. Keep the context.**

WCO measures every safe way to represent a payload for a specific model,
subtracts the cost of explaining the format to that model, verifies that the
transformation can be reversed exactly, and picks the winner. When your original
payload is already the cheapest safe option, WCO says so and changes nothing.

[![CI](https://github.com/Rabidue/wco-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/Rabidue/wco-ai/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

## The problem with format benchmarks

Most token-saving comparisons measure the wrong thing. They compare a compact
format against *pretty-printed* JSON, report the gross difference, and omit the
tokens spent instructing the model how to read the new format. Both choices
inflate the result, sometimes by enough to reverse the conclusion.

WCO measures against **compact JSON**, subtracts the instruction, and verifies
the round trip. The numbers come out lower and they hold up.

## What the measurements actually show

From the suite in this repository, 56 cells (14 datasets × 4 models), every
round trip verified:

| Winner | Cells |
| --- | --- |
| CSV + type sidecar | 28 |
| Compact JSON (unchanged baseline) | 16 |
| TRON | 12 |
| TOON | 0 |

Two findings worth stating plainly:

**Doing nothing wins 16 times out of 56.** On small or irregular payloads the
instruction costs more than the format saves. Any tool that always transforms is
losing money on roughly a third of real payloads.

**TOON won zero cells against a compact-JSON baseline.** On flat tables CSV beats
it; on nested and irregular payloads it goes actively negative. This is a finding
about baselines, not a criticism of the format — TOON's own published comparisons
use a pretty-printed baseline, and against that baseline its numbers are correct.

CSV has a symmetric weakness: on records with disjoint key sets it costs nearly
10,000 extra tokens, and the router correctly refuses it there.

**There is no format that always wins.** That is the thesis, and it is why WCO
routes per payload instead of advocating a format.

## Install

```bash
npm install @wco-ai/core
```

## Use

```ts
import { optimize } from "@wco-ai/core";

const result = await optimize(payload, { model: "openai/gpt-4o" });

if (result.bypassed) {
  // Nothing beat your original. `result.output` is your payload, unchanged.
  console.log(result.reason);
} else {
  console.log(result.selected.id);        // e.g. "csv-schema"
  console.log(result.netTokensSaved);     // net of instruction overhead
  console.log(result.instructionText);    // prepend this to your prompt
  console.log(result.roundTrip?.verified) // true — decoded and compared
}
```

Token counts are exact for models whose vocabulary is published and bundled. For
every other model the count is returned with `exact: false` and a note naming the
substituted vocabulary. A character heuristic is never reported as a token count.

## Reproduce the benchmarks

```bash
pnpm install
pnpm -r build
pnpm bench
```

Results are written to `benchmarks/results/`. CI reruns this on every pull
request and fails if the committed numbers cannot be reproduced.

## Packages

| Package | Purpose |
| --- | --- |
| `@wco-ai/core` | The engine: router, adapters, tokenizer registry |
| `@wco-ai/adapter-sdk` | Types, guards, profiler, and the conformance harness |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and
[docs/authoring-adapters.md](docs/authoring-adapters.md). New adapters are
welcome, including ones that lose — a format that never wins is a publishable
result.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The name "WCO.ai" and the WCO logo are trademarks and are not licensed under
Apache-2.0.

