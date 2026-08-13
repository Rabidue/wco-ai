/**
 * Verify a benchmark results file before it is trusted.
 *
 * Run in CI after `pnpm bench`. Its job is to catch results that are internally
 * inconsistent or that quietly drop the guarantees the published numbers imply —
 * a hand-edited results file, a non-deterministic harness, or an adapter that
 * was selected without a verified round trip.
 *
 * Usage: node scripts/verify-results.mjs [path-to-results.json]
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const RESULTS_DIR = join(process.cwd(), "benchmarks", "results");

function newestResultsFile() {
  const files = readdirSync(RESULTS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (files.length === 0) throw new Error(`No results files in ${RESULTS_DIR}`);
  return join(RESULTS_DIR, files[files.length - 1]);
}

const path = process.argv[2] ?? newestResultsFile();
const results = JSON.parse(readFileSync(path, "utf8"));

const problems = [];
function check(condition, message) {
  if (!condition) problems.push(message);
}

/* ---------- provenance ---------- */

check(
  typeof results.generatedAt === "string",
  "Missing generatedAt timestamp.",
);
check(typeof results.reproduce === "string", "Missing reproduce command.");
check(typeof results.environment === "object", "Missing environment record.");
check(
  typeof results.tokenizerImplementation === "string",
  "Missing tokenizer implementation version — counts would not be attributable.",
);
check(
  results.adapterVersions && Object.keys(results.adapterVersions).length > 0,
  "Missing adapter versions — a result is meaningless without the version that produced it.",
);

/* ---------- cells ---------- */

check(Array.isArray(results.cells) && results.cells.length > 0, "No cells.");

for (const [index, cell] of (results.cells ?? []).entries()) {
  const where = `cell ${index} (${cell.dataset} × ${cell.model})`;

  check(typeof cell.datasetFamily === "string", `${where}: no dataset family.`);
  check(
    typeof cell.baselineTokens === "number",
    `${where}: no baseline token count.`,
  );
  check(
    typeof cell.tokenizerExact === "boolean",
    `${where}: tokenizer exactness not declared.`,
  );

  // The central guarantee: anything that was transformed must have been decoded
  // back and compared. A transformed cell without a verified round trip means
  // the published saving is not backed by a correctness check.
  if (cell.bypassed === false) {
    check(
      cell.roundTripVerified === true,
      `${where}: selected ${cell.winner} but the round trip was not verified.`,
    );
    check(
      typeof cell.winnerVersion === "string",
      `${where}: winner has no version recorded.`,
    );
    check(
      cell.instructionTokens > 0,
      `${where}: transformed without charging any instruction tokens, which would overstate the saving.`,
    );
  }

  // A bypassed cell must not claim a saving.
  if (cell.bypassed === true) {
    check(
      (cell.netTokensSaved ?? 0) === 0,
      `${where}: bypassed but reports a saving of ${cell.netTokensSaved}.`,
    );
  }

  // Savings must never be reported as negative — the router should keep the
  // baseline instead.
  check(
    (cell.netTokensSaved ?? 0) >= 0,
    `${where}: negative net saving (${cell.netTokensSaved}) was reported rather than bypassed.`,
  );

  // The percentage must agree with the absolute numbers, to guard against a
  // results file that has been edited by hand.
  if (cell.baselineTokens > 0 && typeof cell.netSavingsPercent === "number") {
    const expected = (cell.netTokensSaved / cell.baselineTokens) * 100;
    check(
      Math.abs(expected - cell.netSavingsPercent) < 0.02,
      `${where}: netSavingsPercent ${cell.netSavingsPercent} disagrees with ${cell.netTokensSaved}/${cell.baselineTokens} (${expected.toFixed(2)}).`,
    );
  }

  /*
   * The winner must be the best eligible candidate, OR within the documented
   * near-tie band that the `balanced` objective uses to prefer a more mature
   * adapter over a marginally better one.
   *
   * The band is 5% relative, matching `rankCandidates` in the router. Asserting
   * the band rather than strict maximality is deliberate: a strict check would
   * fail on correct behaviour, and dropping the check entirely would stop
   * catching a genuinely mis-ordered selection. Anything outside the band is a
   * real defect.
   */
  const eligible = (cell.candidates ?? []).filter((c) => c.eligible);
  if (!cell.bypassed && eligible.length > 0) {
    const best = Math.max(...eligible.map((c) => c.netTokensSaved ?? 0));
    const selected = cell.netTokensSaved ?? 0;
    const relativeGap = Math.abs(best - selected) / Math.max(1, best);
    check(
      selected >= best - 1 || relativeGap <= 0.05,
      `${where}: selected ${cell.winner} at ${selected} while an eligible candidate reached ${best} — a ${(relativeGap * 100).toFixed(1)}% gap, outside the 5% near-tie band.`,
    );
  }

  // Every rejected candidate must say why it was rejected.
  for (const candidate of cell.candidates ?? []) {
    if (candidate.eligible === false) {
      check(
        typeof candidate.rejectedReason === "string" &&
          candidate.rejectedReason.length > 0,
        `${where}: candidate ${candidate.id} was rejected with no reason given.`,
      );
    }
  }
}

/* ---------- report ---------- */

const total = results.cells?.length ?? 0;
const transformed = (results.cells ?? []).filter((c) => !c.bypassed).length;
const verified = (results.cells ?? []).filter(
  (c) => c.roundTripVerified === true,
).length;

console.log(`\nVerifying ${path}\n`);
console.log(`  cells             ${total}`);
console.log(`  transformed       ${transformed}`);
console.log(`  baseline kept     ${total - transformed}`);
console.log(`  round trips ok    ${verified}/${transformed}`);

if (problems.length > 0) {
  console.error(`\n${problems.length} problem(s):\n`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("");
  process.exit(1);
}

console.log("\nAll checks passed.\n");
