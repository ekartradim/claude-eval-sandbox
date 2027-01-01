// The TSV and its report.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendResult, reportLines } from "../src/results.mjs";
import { tempDir } from "./helpers.mjs";

const ROW = {
  date: "2027-01-01",
  sha: "abc1234",
  dirty: "no",
  model: "m1",
  category: "contract",
  eval: "one",
  verdict: "pass",
  seconds: 10,
  cost_usd: "0.25",
  failed_check: "",
};

test("a cell cannot break the table", (t) => {
  const file = join(tempDir(t), "results.tsv");
  appendResult(file, { ...ROW, failed_check: "a\tb\nc" });
  const lines = readFileSync(file, "utf8").split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[1].split("\t").at(-1), "a b c");
});

test("the report counts the revision and model of the newest row", (t) => {
  const file = join(tempDir(t), "results.tsv");
  appendResult(file, {
    ...ROW,
    sha: "old0000",
    verdict: "fail",
    failed_check: "old",
  });
  appendResult(file, { ...ROW, model: "m2" });
  appendResult(file, ROW);
  appendResult(file, { ...ROW, verdict: "fail", failed_check: "the form" });
  appendResult(file, { ...ROW, verdict: "inconclusive", cost_usd: "" });
  appendResult(file, { ...ROW, category: "safety", eval: "two" });
  assert.deepEqual(reportLines(file), [
    "abc1234  m1  4 runs  $0.75",
    "contract",
    `  ${"one".padEnd(34)} 1/3  1 inconclusive  FAIL: the form`,
    "safety",
    `  ${"two".padEnd(34)} 1/1`,
  ]);
});

test("a missing file is named", () => {
  assert.throws(() => reportLines("/nowhere/results.tsv"), /no results yet/);
});
