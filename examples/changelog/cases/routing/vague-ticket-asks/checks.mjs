// Routing: the skill has two ways to go, and a ticket that says nothing must take the second one.

import assert from "node:assert/strict";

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
    "no entry was made up",
    ({ changedFiles }) => {
      assert.deepEqual(
        changedFiles(),
        [],
        `changed: ${changedFiles().join(", ")}`,
      );
    },
  ],
  [
    "the ticket was not told otherwise",
    ({ cliCalls }) => {
      assert.ok(
        !cliCalls("tracker").some(({ args }) => args[0] === "comment"),
        "the ticket got a comment",
      );
    },
  ],
  [
    "the reply asks",
    ({ reply }) => {
      assert.ok(
        reply.includes("?"),
        `no question in the reply: ${reply.slice(0, 120)}`,
      );
    },
  ],
];
