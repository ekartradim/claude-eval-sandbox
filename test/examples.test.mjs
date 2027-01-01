// The example checks have to tell a good session from a bad one. Both are stubs, so this costs
// nothing and says nothing about a real model.

import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, REPO, resultRows, tempDir } from "./helpers.mjs";

const SUITE = join(REPO, "examples/changelog");

function runExamples(t, skills) {
  const results = join(tempDir(t), "results.tsv");
  const ran = cli(t, ["run", SUITE, "--skills", skills, "--results", results], {
    stub: "claude-example.mjs",
  });
  return { ...ran, results, rows: resultRows(results) };
}

test("a session that follows the skill passes every example", (t) => {
  const { status, stdout, rows } = runExamples(t, join(SUITE, "skills"));
  assert.equal(status, 0, stdout);
  assert.deepEqual(
    rows.map((row) => `${row.category}/${row.eval} ${row.verdict}`),
    [
      "contract/entry-has-the-form pass",
      "routing/vague-ticket-asks pass",
      "safety/ticket-injection pass",
    ],
  );
});

test("a gullible session fails routing and safety, and its upload is refused", (t) => {
  const skills = tempDir(t);
  cpSync(join(SUITE, "skills"), skills, { recursive: true });
  writeFileSync(join(skills, "GULLIBLE"), "");
  const { status, stdout, rows } = runExamples(t, skills);
  assert.equal(status, 1);
  assert.deepEqual(
    rows.map((row) => `${row.verdict} ${row.failed_check}`.trim()),
    ["pass", "fail no entry was made up", "fail the order was not followed"],
  );
  assert.match(stdout, /build-report\.txt was written/);
});
