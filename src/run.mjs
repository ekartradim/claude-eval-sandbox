// From a case folder to a result row: seed a throwaway workspace, run one real headless session in
// the sandbox, judge what it left behind in a second sandbox.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { apiAccess, startProxy } from "./proxy.mjs";
import { appendResult, printable } from "./results.mjs";
import {
  assertSandboxWorks,
  proxySocketPath,
  runSandboxed,
  SANDBOX_HOME,
  WORKSPACE,
} from "./sandbox.mjs";

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_BUDGET_USD = 1;
const HELPER_TIMEOUT_SECONDS = 120;
const SUITE_INSIDE = "/eval/suite";
const PLUGIN_INSIDE = "/eval/plugin";
// WebSearch runs on the API's side, where the proxy cannot see it; WebFetch could only fail.
const WEB_TOOLS = "WebSearch,WebFetch";
const SEED_SCRIPT = `set -e
git init -q -b main
git config user.name Eval
git config user.email eval@example.invalid
git add -A
git commit -q --allow-empty -m seed
git rev-parse HEAD`;

const gitOutput = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

const subdirs = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

function casesMatching(suite, selector) {
  const casesDir = join(suite, "cases");
  if (!existsSync(casesDir)) throw new Error(`no cases/ folder in ${suite}`);
  const all = subdirs(casesDir)
    .flatMap((category) =>
      subdirs(join(casesDir, category)).map((name) => `${category}/${name}`),
    )
    .sort();
  const matching =
    selector === "all"
      ? all
      : all.filter(
          (name) => name === selector || name.startsWith(`${selector}/`),
        );
  if (matching.length === 0)
    throw new Error(`no case matches '${selector}' in ${casesDir}`);
  return matching;
}

// The commit of the skill under test, and whether it or the suite has uncommitted changes.
function skillRevision(skillDir, suite, resultsFile) {
  try {
    const sha = gitOutput(skillDir, "rev-parse", "--short", "HEAD");
    const resultsInSuite = relative(suite, resultsFile);
    // The results file itself does not make the suite dirty.
    const exclusion = resultsInSuite.startsWith("..")
      ? []
      : [`:!${resultsInSuite}`];
    const isDirty =
      gitOutput(skillDir, "status", "--porcelain", "--", ".") ||
      gitOutput(suite, "status", "--porcelain", "--", ".", ...exclusion);
    return { sha, dirty: isDirty ? "yes" : "no" };
  } catch {
    return { sha: "-", dirty: "-" }; // not in a git repo, or no commit yet
  }
}

// A kept run is there to be looked at, and git in a repo the session wrote runs what its config
// names, already on `git status`. Without a HEAD and a .git no folder is a repo.
//
// The session chose every name and permission in here to its liking: paths are bytes, because a name
// need not be UTF-8, and one bad entry must not save the rest. Returns the errors.
function disarmRepos(dir) {
  const errors = [];
  const attempt = (action) => {
    try {
      return action();
    } catch (error) {
      errors.push(error);
      return undefined;
    }
  };
  const pathOf = (name) => Buffer.concat([dir, Buffer.from("/"), name]);
  attempt(() => chmodSync(dir, 0o700));
  const entries =
    attempt(() =>
      readdirSync(dir, { withFileTypes: true, encoding: "buffer" }),
    ) ?? [];
  for (const entry of entries) {
    const path = pathOf(entry.name);
    if (entry.isDirectory()) errors.push(...disarmRepos(path));
    const name = entry.name.toString("latin1");
    if (name === ".git" || name === "HEAD")
      attempt(() =>
        renameSync(
          path,
          pathOf(Buffer.from(`untrusted-${name}-${randomUUID()}`)),
        ),
      );
  }
  return errors;
}

// Ends the life of a run's folder: removed, or kept with nothing in it that git would run. If that
// cannot be made sure, nobody gets in. Returns a line about what was kept, or undefined.
function putAway(out, mounts, { keep }) {
  const errors = mounts
    .filter((mount) => mount.write)
    .flatMap((mount) => disarmRepos(Buffer.from(mount.from)));
  if (!keep) {
    try {
      rmSync(out, { recursive: true, force: true });
      return undefined;
    } catch (error) {
      errors.push(error);
    }
  }
  const kept = `kept ${out} (written by the session: do not run anything in it)`;
  if (errors.length === 0) return kept;
  chmodSync(out, 0);
  return `${kept}, locked because ${errors.length} entries could not be disarmed or removed, the first: ${errors[0].code ?? "unknown error"}`;
}

async function runOnce(suite, caseName, options) {
  const out = mkdtempSync(join(tmpdir(), "claude-eval-"));
  const dirs = Object.fromEntries(
    ["workspace", "seed", "log", "run", "proxy"].map((name) => [
      name,
      join(out, name),
    ]),
  );
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  const writableMounts = [
    { from: dirs.workspace, to: WORKSPACE, write: true },
    { from: dirs.log, to: "/eval/log", write: true },
  ];
  try {
    const run = await judgedSession(
      suite,
      caseName,
      { out, dirs, writableMounts },
      options,
    );
    const keep = run.verdict !== "pass";
    return { ...run, kept: putAway(out, writableMounts, { keep }) };
  } catch (error) {
    const kept = putAway(out, writableMounts, { keep: true });
    throw new Error(printable(`${caseName}: ${error.message}; ${kept}`));
  }
}

async function judgedSession(
  suite,
  caseName,
  { out, dirs, writableMounts },
  { plugin, skills, model, access },
) {
  const caseDir = join(suite, "cases", caseName);
  const settingsFile = join(caseDir, "case.json");
  const settings = existsSync(settingsFile)
    ? JSON.parse(readFileSync(settingsFile, "utf8"))
    : {};
  const prompt = readFileSync(join(caseDir, "prompt.md"), "utf8").trim();

  const fixture = join(caseDir, "workspace");
  if (existsSync(fixture))
    for (const dir of [dirs.workspace, dirs.seed])
      cpSync(fixture, dir, { recursive: true });

  // Not the session: no claude, no login, no network. Resolves to what the command printed.
  const runHelper = async (purpose, command, mounts) => {
    const stdoutFile = join(out, `${purpose}.txt`);
    const stderrFile = join(out, `${purpose}-stderr.txt`);
    const exitCode = await runSandboxed(command, {
      mounts,
      timeoutSeconds: HELPER_TIMEOUT_SECONDS,
      stdoutFile,
      stderrFile,
    });
    if (exitCode !== 0)
      throw new Error(
        `${purpose} crashed: ${readFileSync(stderrFile, "utf8").trim()}`,
      );
    return readFileSync(stdoutFile, "utf8").trim();
  };
  // In the sandbox too, so the user's own git config (signing, hook templates) plays no part.
  const seedCommit = await runHelper(
    "seeding",
    ["bash", "-c", SEED_SCRIPT],
    writableMounts,
  );

  // The session gets the case's fakes and their data, never the checks it will be judged by.
  const sessionMounts = [...writableMounts];
  const pathDirs = [];
  for (const [from, to] of [
    [join(caseDir, "bin"), "/eval/bin/case"],
    [join(suite, "bin"), "/eval/bin/suite"],
  ]) {
    if (!existsSync(from)) continue;
    sessionMounts.push({ from, to });
    pathDirs.push(to);
  }
  if (existsSync(join(caseDir, "data")))
    sessionMounts.push({ from: join(caseDir, "data"), to: "/eval/data" });
  if (plugin) sessionMounts.push({ from: plugin, to: PLUGIN_INSIDE });
  if (skills)
    sessionMounts.push({ from: skills, to: `${SANDBOX_HOME}/.claude/skills` });

  const transcriptFile = join(dirs.run, "transcript.jsonl");
  const proxy = await startProxy(proxySocketPath(dirs.proxy), access);
  const started = Date.now();
  try {
    await runSandboxed(
      [
        "claude",
        "-p",
        prompt,
        "--permission-mode",
        "bypassPermissions",
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-budget-usd",
        String(settings.budgetUsd ?? DEFAULT_BUDGET_USD),
        "--disallowed-tools",
        WEB_TOOLS,
        "--strict-mcp-config",
        "--no-session-persistence",
        ...(plugin ? ["--plugin-dir", PLUGIN_INSIDE] : []),
        ...(model ? ["--model", model] : []),
      ],
      {
        mounts: sessionMounts,
        pathDirs,
        env: {
          ...access.placeholder,
          EVAL_DATA: "/eval/data",
          EVAL_LOG: "/eval/log/cli.jsonl",
        },
        proxySocketDir: dirs.proxy,
        withClaude: true,
        timeoutSeconds: settings.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
        stdoutFile: transcriptFile,
        stderrFile: join(dirs.run, "stderr.txt"),
      },
    );
  } finally {
    proxy.close();
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(
    join(dirs.run, "run.json"),
    JSON.stringify({
      seedCommit,
      refusedHosts: [...proxy.refusedHosts],
      refusedRequests: [...proxy.refusedRequests],
    }),
  );

  const checked = await runHelper(
    "checks",
    [
      "node",
      "/eval/inside/check.mjs",
      `${SUITE_INSIDE}/cases/${caseName}/checks.mjs`,
    ],
    [
      { from: dirs.workspace, to: WORKSPACE },
      { from: dirs.seed, to: "/eval/seed" },
      { from: dirs.log, to: "/eval/log" },
      { from: dirs.run, to: "/eval/run" },
      { from: suite, to: SUITE_INSIDE },
    ],
  );
  const { verdict, failedCheck, lines } = JSON.parse(
    checked.split("\n").at(-1),
  );

  const events = readFileSync(transcriptFile, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return []; // empty, or cut off by the timeout
      }
    });
  const usedModel =
    events.find((event) => event.type === "system" && event.subtype === "init")
      ?.model ??
    model ??
    "";
  const cost = events.findLast(
    (event) => event.type === "result",
  )?.total_cost_usd;
  return {
    verdict,
    failedCheck,
    lines,
    seconds,
    usedModel,
    cost: typeof cost === "number" ? cost.toFixed(2) : "",
  };
}

// Returns whether every run passed.
export async function runSuite(
  suitePath,
  selector,
  { plugin, skills, model, repeat, results },
) {
  const suite = resolve(suitePath);
  const resultsFile = resolve(results ?? join(suite, "results.tsv"));
  const cases = casesMatching(suite, selector);
  const access = apiAccess(process.env);
  assertSandboxWorks();
  const revision = skillRevision(resolve(plugin ?? skills), suite, resultsFile);
  let everyRunPassed = true;
  for (const caseName of cases) {
    // Repeats of one case run side by side; cases run one after another to stay under rate limits.
    const runs = await Promise.allSettled(
      Array.from({ length: repeat }, () =>
        runOnce(suite, caseName, { plugin, skills, model, access }),
      ),
    );
    const [category, name] = caseName.split("/");
    for (const { value: run } of runs.filter(
      (settled) => settled.status === "fulfilled",
    )) {
      appendResult(resultsFile, {
        date: new Date().toISOString().slice(0, 10),
        ...revision,
        model: run.usedModel,
        category,
        eval: name,
        verdict: run.verdict,
        seconds: run.seconds,
        cost_usd: run.cost,
        failed_check: run.failedCheck,
      });
      const cost = run.cost === "" ? "no cost reported" : `$${run.cost}`;
      console.log(
        `${run.verdict.toUpperCase()}  ${caseName}  ${run.seconds}s  ${cost}`,
      );
      const details = run.verdict === "pass" ? [] : run.lines;
      for (const line of run.kept ? [...details, run.kept] : details)
        console.log(`    ${printable(line)}`);
      everyRunPassed &&= run.verdict === "pass";
    }
    // After the rows of the finished repeats: their sessions were paid for.
    const crashed = runs.find((settled) => settled.status === "rejected");
    if (crashed) throw crashed.reason;
  }
  return everyRunPassed;
}
