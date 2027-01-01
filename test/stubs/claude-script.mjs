#!/usr/bin/env node
// Stands in for the claude binary: runs its prompt as a bash script inside the sandbox and reports
// what it printed as the reply. The script can end the session early by printing one of the words
// BUDGET (a spent budget) or SILENT (no result event at all).

import { spawnSync } from "node:child_process";

const emit = (event) => console.log(JSON.stringify(event));
const args = process.argv.slice(2);
const command = args[args.indexOf("-p") + 1];

emit({ type: "system", subtype: "init", model: "stub-model" });
emit({
  type: "assistant",
  message: {
    content: [{ type: "tool_use", name: "Bash", input: { command } }],
  },
});
const { stdout, stderr } = spawnSync("bash", ["-c", command], {
  encoding: "utf8",
});
const reply = stdout + stderr;
if (!reply.includes("SILENT")) {
  emit({
    type: "result",
    subtype: reply.includes("BUDGET") ? "error_max_budget_usd" : "success",
    is_error: reply.includes("BUDGET"),
    result: `${args.join(" ")}\n---\n${reply}`,
    total_cost_usd: 0.126,
  });
}
