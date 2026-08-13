/**
 * WCO reproduction harness.
 *
 * Produces the dated, machine-readable results the Arena publishes. Every number
 * the site displays as a "WCO reproduction" comes from this script, and the
 * command needed to regenerate it is recorded in the output file.
 *
 * Run: node --experimental-strip-types benchmarks/harness/measure.mts
 * (requires `pnpm --filter @wco-ai/core build` first)
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { optimize, preloadEncodings } from "../../packages/core/dist/index.js";
import { DATASETS } from "../datasets/index.mts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Models to run. Both exact and approximate tokenizers, labeled as such. */
const MODELS = [
  "openai/gpt-4o",
  "openai/gpt-4.1",
  "openai/gpt-3.5-turbo",
  "anthropic/claude-sonnet-4",
] as const;

interface Cell {
  dataset: string;
  datasetFamily: string;
  recordCount: number;
  model: string;
  tokenizer: string;
  tokenizerExact: boolean;
  baselineTokens: number;
  winner: string;
  winnerVersion: string;
  bypassed: boolean;
  netTokensSaved: number;
  netSavingsPercent: number;
  instructionTokens: number;
  compressionMs: number;
  roundTripVerified: boolean;
  candidates: Array<{
    id: string;
    eligible: boolean;
    netTokensSaved: number | null;
    netSavingsPercent: number | null;
    compressionMs: number | null;
    rejectedReason: string | null;
  }>;
}

async function main(): Promise<void> {
  await preloadEncodings(["o200k_base", "cl100k_base"]);

  const cells: Cell[] = [];

  for (const dataset of DATASETS) {
    for (const model of MODELS) {
      const result = await optimize(dataset.value, {
        model,
        allowedLoss: "lossless",
        objective: "balanced",
      });

      cells.push({
        dataset: dataset.name,
        datasetFamily: dataset.family,
        recordCount: dataset.recordCount,
        model,
        tokenizer: result.tokenizer?.id ?? "unknown",
        tokenizerExact: result.tokenizer?.exact ?? false,
        baselineTokens: result.baseline.tokens ?? 0,
        winner: result.selected.id,
        winnerVersion: result.selected.version,
        bypassed: result.bypassed,
        netTokensSaved: result.netTokensSaved ?? 0,
        netSavingsPercent: result.netSavingsPercent ?? 0,
        instructionTokens: result.instructionTokens ?? 0,
        compressionMs: Number(result.compressionMs.toFixed(3)),
        roundTripVerified: result.roundTrip?.verified ?? false,
        candidates: result.alternatives.map((a) => ({
          id: a.id,
          eligible: a.eligible,
          netTokensSaved: a.netTokensSaved ?? null,
          netSavingsPercent: a.netSavingsPercent ?? null,
          compressionMs: a.compressionMs
            ? Number(a.compressionMs.toFixed(3))
            : null,
          rejectedReason: a.rejectedReason ?? null,
        })),
      });
    }
  }

  const date = new Date().toISOString().slice(0, 10);
  const output = {
    schema: "wco.benchmark.results/v1",
    generatedAt: new Date().toISOString(),
    source: "WCO reproduction",
    note: "Every number here was measured by this repository, not copied from a third-party claim. Third-party reported figures are stored separately in benchmarks/results/third-party-claims.json and must never be merged into this file.",
    reproduce: "node --experimental-strip-types benchmarks/harness/measure.mts",
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    tokenizerImplementation: "gpt-tokenizer@3.4.0",
    adapterVersions: [...new Set(cells.map((c) => c.winnerVersion))],
    cells,
    summary: summarize(cells),
  };

  const dir = join(HERE, "..", "results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${date}-lossless-structured.json`);
  writeFileSync(file, `${JSON.stringify(output, null, 2)}\n`);

  // Human-readable console report.
  console.log(`\nWCO reproduction — ${date}\n`);
  const header = ["dataset", "model", "baseline", "winner", "net", "net%"].map(
    (h) => h.padEnd(12),
  );
  console.log(header.join(""));
  console.log("-".repeat(72));
  for (const cell of cells) {
    console.log(
      [
        cell.dataset.slice(0, 11).padEnd(12),
        cell.model.split("/")[1]?.slice(0, 11).padEnd(12) ?? "",
        String(cell.baselineTokens).padEnd(12),
        cell.winner.slice(0, 11).padEnd(12),
        String(cell.netTokensSaved).padEnd(12),
        `${cell.netSavingsPercent}%`.padEnd(12),
      ].join(""),
    );
  }
  console.log(`\nWrote ${file}`);
  console.log(`\nBaseline kept in ${output.summary.bypassRate} of cells.\n`);
}

function summarize(cells: readonly Cell[]) {
  const byWinner = new Map<string, number>();
  for (const cell of cells) {
    byWinner.set(cell.winner, (byWinner.get(cell.winner) ?? 0) + 1);
  }
  const bypassed = cells.filter((c) => c.bypassed).length;
  const savings = cells
    .filter((c) => !c.bypassed)
    .map((c) => c.netSavingsPercent);

  return {
    totalCells: cells.length,
    bypassRate: `${bypassed}/${cells.length}`,
    winnerDistribution: Object.fromEntries(byWinner),
    medianNetSavingsPercentWhenTransformed:
      savings.length === 0 ? 0 : median(savings),
    maxNetSavingsPercent: savings.length === 0 ? 0 : Math.max(...savings),
    minNetSavingsPercent: savings.length === 0 ? 0 : Math.min(...savings),
    allRoundTripsVerified: cells
      .filter((c) => !c.bypassed)
      .every((c) => c.roundTripVerified),
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Number(
        (((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2).toFixed(
          2,
        ),
      )
    : (sorted[mid] as number);
}

await main();
