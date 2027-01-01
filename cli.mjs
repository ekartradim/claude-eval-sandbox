#!/usr/bin/env node
// Live evals of Claude Code skills in a sandbox. See README.md for the layout of a suite.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { reportLines } from "./src/results.mjs";
import { runSuite } from "./src/run.mjs";
import { assertSandboxWorks, runSandboxed, WORKSPACE } from "./src/sandbox.mjs";

const USAGE = `usage:
  claude-eval-sandbox run SUITE [CATEGORY | CATEGORY/CASE | all] (--skills DIR | --plugin DIR)
                          [--repeat N] [--model ID] [--results FILE]
  claude-eval-sandbox report RESULTS_FILE
  claude-eval-sandbox exec -- COMMAND ARGS...     look around in an empty sandbox, no claude, no network

exit codes: 0 every run passed, 1 a run failed or was inconclusive, 2 the tool could not run`;
const EXEC_TIMEOUT_SECONDS = 600;

async function exec(command) {
  assertSandboxWorks();
  const workspace = mkdtempSync(join(tmpdir(), "claude-eval-"));
  try {
    const exitCode = await runSandboxed(command, {
      mounts: [{ from: workspace, to: WORKSPACE, write: true }],
      timeoutSeconds: EXEC_TIMEOUT_SECONDS,
    });
    return exitCode ?? 1;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      skills: { type: "string" },
      plugin: { type: "string" },
      repeat: { type: "string", default: "1" },
      model: { type: "string" },
      results: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  const repeat = Number(values.repeat);
  if (values.help) {
    console.log(USAGE);
  } else if (command === "run" && (rest.length === 1 || rest.length === 2)) {
    if (Boolean(values.skills) === Boolean(values.plugin))
      throw new Error("pass one of --skills DIR and --plugin DIR");
    if (!Number.isInteger(repeat) || repeat < 1)
      throw new Error("--repeat needs a whole number from 1");
    process.exitCode = (await runSuite(rest[0], rest[1] ?? "all", {
      ...values,
      repeat,
    }))
      ? 0
      : 1;
  } else if (command === "report" && rest.length === 1) {
    console.log(reportLines(rest[0]).join("\n"));
  } else if (command === "exec" && rest.length > 0) {
    process.exitCode = await exec(rest);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`claude-eval-sandbox: ${error.message}`);
  process.exitCode = 2;
}
