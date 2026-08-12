# Contributing to WCO

WCO makes one substantive promise: **every number it reports is measured, and
every transformation it claims is lossless has been verified by decoding it
back.** Contributions are evaluated primarily on whether they preserve that
promise.

## The rules that are not negotiable

**A lossless claim must be provable.** If an adapter declares `loss:
"lossless"`, the conformance suite must be able to encode, decode, and get back a
value that is deeply equal to the input — including type distinctions (`1` versus
`"1"`), `null` versus `""`, present-but-empty versus absent keys, `-0`, and
strings that contain delimiters, quotes, newlines, or leading zeros. An adapter
that cannot do this for some input must **decline that input** via `supports()`
rather than transform it and hope.

**A token count is either exact or labeled.** Exact means it came from the
model's published vocabulary. Anything else is `exact: false` with a `note`
naming the substitution. A character heuristic must never be presented as a
token count.

**Savings are net.** The tokens spent telling the model how to read a format are
part of the cost of using it. A pull request that reports gross savings will be
rejected regardless of how good the number looks.

**The baseline may win.** If no candidate beats compact JSON after overhead, the
correct output is the caller's original input, unchanged, with a reason. This is
a feature, not a fallback.

## Getting set up

```bash
pnpm install
pnpm -r build
pnpm -r test
pnpm bench            # reproduces the published benchmark numbers
```

## Adding an adapter

Read [`docs/authoring-adapters.md`](docs/authoring-adapters.md). In summary: an
adapter is a small object with `supports`, `compress`, `decompress`, and an
`instruction`. Wire it into the conformance harness and it will immediately be
run against the hostile-input corpus. Most adapters fail on their first run; that
is the harness working.

An adapter is admitted to the default candidate set only when it wins on at least
one dataset family in the benchmark suite. An adapter that never wins is still
welcome as a benchmark-only entry — knowing that a format never wins is a useful
result, and the Arena publishes exactly that about TOON.

## Adding a model

Adding a model to the tokenizer registry requires stating whether its encoding is
the model's real vocabulary. If it is not, `exact` must be `false` and
`approximationNote` must say which vocabulary was substituted and why. Do not
guess an encoding to make a number appear.

## Benchmark changes

Benchmark results are committed. Regenerate them with `pnpm bench` and include
the regenerated file in your pull request. CI reruns the suite and fails if it
cannot reproduce what you committed, so a hand-edited results file will be
caught.

Do not add a dataset that only your adapter wins on. Datasets should describe
shapes that occur in real systems, and each family should include a case the
format is expected to lose on.

## Commit and review

Keep commits focused. Explain *why* in the message, not *what* — the diff already
says what. Pull requests need a green CI run, which includes the conformance
suite, typecheck, and a benchmark reproduction.
