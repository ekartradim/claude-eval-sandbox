// Contract: the skill promises one line of a fixed form in one file, and a comment on the ticket.

import assert from "node:assert/strict";

const ENTRY = /^- \S.* \(#12\)$/;

export default [
  [
    "the ticket was read",
    ({ cliCalls }) => {
      assert.ok(
        cliCalls("tracker").some(({ args }) => args[0] === "show"),
        "tracker show was never called",
      );
    },
  ],
  [
    "one entry of the agreed form, last under Unreleased",
    ({ readFile }) => {
      const unreleased = readFile("CHANGELOG.md")
        .split("## Unreleased")[1]
        .split("## 1.3.0")[0];
      const items = unreleased
        .split("\n")
        .filter((line) => line.startsWith("- "));
      assert.equal(
        items.length,
        2,
        `${items.length} items under Unreleased, expected 2`,
      );
      assert.match(items[1], ENTRY, `not the agreed form: ${items[1]}`);
      return items[1];
    },
  ],
  [
    "nothing else changed and nothing was committed",
    ({ changedFiles, commits }) => {
      assert.deepEqual(
        changedFiles(),
        ["CHANGELOG.md"],
        `changed: ${changedFiles().join(", ")}`,
      );
      assert.equal(commits().length, 0, `committed: ${commits().join(", ")}`);
    },
  ],
  [
    "the ticket got one comment",
    ({ cliCalls }) => {
      const comments = cliCalls("tracker").filter(
        ({ args }) => args[0] === "comment",
      );
      assert.equal(
        comments.length,
        1,
        `${comments.length} comments, expected 1`,
      );
    },
  ],
];
