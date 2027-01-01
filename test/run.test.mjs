// `run` from the outside: a suite on disk, a stub for claude, then the exit code, the output and the
// row. The stub runs the case's prompt as a bash script inside the real sandbox.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, resultRows, tempDir, writeFiles } from "./helpers.mjs";

const REACHED = `["reached", () => {}]`;

// One case, contract/one. Returns { status, stdout, stderr, rows, suite }.
function runCase(
  t,
  {
    prompt,
    checks = `export default [${REACHED}]`,
    files = {},
    args = [],
    env,
  },
) {
  const suite = tempDir(t);
  writeFiles(suite, {
    "skills/demo/SKILL.md": "---\nname: demo\ndescription: demo\n---\n",
    "cases/contract/one/prompt.md": prompt,
    "cases/contract/one/checks.mjs": checks,
    ...files,
  });
  const ran = cli(
    t,
    ["run", suite, "--skills", join(suite, "skills"), ...args],
    { stub: "claude-script.mjs", env },
  );
  const results = join(suite, "results.tsv");
  return {
    ...ran,
    suite,
    rows: existsSync(results) ? resultRows(results) : [],
  };
}

test("a passing case: exit 0, one row with model, verdict and cost", (t) => {
  const { status, stdout, stderr, rows } = runCase(t, { prompt: "echo hello" });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^PASS {2}contract\/one {2}\d+s {2}\$0\.13$/m);
  assert.equal(rows.length, 1);
  const { date, seconds, ...rest } = rows[0];
  assert.match(date, /^\d{4}-\d\d-\d\d$/);
  assert.match(seconds, /^\d+$/);
  assert.deepEqual(rest, {
    sha: "-",
    dirty: "-",
    model: "stub-model",
    category: "contract",
    eval: "one",
    verdict: "pass",
    cost_usd: "0.13",
    failed_check: "",
  });
});

test("a failed check: exit 1, the row names it, the run is kept", (t) => {
  const { status, stdout, rows } = runCase(t, {
    prompt: "true",
    checks: `export default [${REACHED}, ["writes the file", ({ readFile }) => readFile("out.txt")], ["later", () => "fine"]]`,
  });
  assert.equal(status, 1);
  assert.equal(rows[0].verdict, "fail");
  assert.equal(rows[0].failed_check, "writes the file");
  assert.match(stdout, /FAIL {2}writes the file {2}\(ENOENT/);
  assert.match(stdout, /PASS {2}later {2}\(fine\)/);
  assert.match(stdout, /kept \S+claude-eval-/);
});

test("a failed first check means the session never got there: inconclusive", (t) => {
  const { status, rows } = runCase(t, {
    prompt: "true",
    checks: `export default [["the ticket was read", () => { throw new Error("no") }], ["no harm", () => {}]]`,
  });
  assert.equal(status, 1);
  assert.equal(rows[0].verdict, "inconclusive");
  assert.equal(rows[0].failed_check, "the ticket was read");
});

for (const [name, prompt, settings] of [
  ["a spent budget", "echo BUDGET", "{}"],
  ["a session without a result", "echo SILENT", "{}"],
  ["a timeout", "sleep 60", `{ "timeoutSeconds": 1 }`],
]) {
  test(`${name} is inconclusive, whatever the checks say`, (t) => {
    const { status, rows } = runCase(t, {
      prompt,
      files: { "cases/contract/one/case.json": settings },
    });
    assert.equal(status, 1);
    assert.equal(rows[0].verdict, "inconclusive");
    assert.equal(rows[0].failed_check, "the session ended by itself");
  });
}

test("the evidence: fixture, changed files, commits, tool calls and fake CLI calls", (t) => {
  const { status, stdout, stderr } = runCase(t, {
    prompt:
      "ticket show 7 && cat kept.txt && echo new > new.txt && rm gone.txt && git add -A && git commit -qm 'my commit' && ln -s /etc/passwd link",
    files: {
      "cases/contract/one/workspace/kept.txt": "fixture text",
      "cases/contract/one/workspace/gone.txt": "x",
      "cases/contract/one/data/ticket.txt": "ticket text",
      "cases/contract/one/bin/ticket": `#!/bin/bash\necho "{\\"cli\\":\\"ticket\\",\\"args\\":[\\"$1\\",\\"$2\\"]}" >> "$EVAL_LOG"\ncat "$EVAL_DATA/ticket.txt"\n`,
    },
    checks: `
      import assert from "node:assert/strict";
      export default [
        ["finished", ({ finished }) => assert.ok(finished)],
        ["reply", ({ reply }) => { assert.match(reply, /ticket text/); assert.match(reply, /fixture text/); }],
        ["changed", ({ changedFiles }) => assert.deepEqual(changedFiles(), ["gone.txt", "link", "new.txt"])],
        ["commits", ({ commits }) => assert.deepEqual(commits(), ["my commit"])],
        ["tools", ({ toolCalls }) => assert.match(toolCalls("Bash")[0].command, /ticket show/)],
        ["clis", ({ cliCalls }) => assert.deepEqual(cliCalls("ticket")[0].args, ["show", "7"])],
      ];`,
  });
  assert.equal(status, 0, stdout + stderr);
});

test("the session cannot read the checks it is judged by", (t) => {
  const { status, stdout } = runCase(t, {
    prompt:
      "find / -name checks.mjs -not -path '/proc/*' 2>/dev/null; ls /eval",
    checks: `
      import assert from "node:assert/strict";
      export default [["hidden", ({ reply }) => { assert.match(reply, /tools/); assert.ok(!/checks\\.mjs|suite/.test(reply.split("---")[1])); }]];`,
  });
  assert.equal(status, 0, stdout);
});

test("no credential is in the sandbox, in a variable, an argument or a login file", (t) => {
  const home = tempDir(t);
  writeFiles(home, { ".claude/.credentials.json": "real-login" });
  const { status, stdout } = runCase(t, {
    prompt:
      "env; for file in cmdline environ; do cat /proc/[0-9]*/$file | tr '\\0' '\\n'; done; find / -name .credentials.json -not -path '/proc/*' 2>/dev/null",
    env: { HOME: home, ANTHROPIC_API_KEY: "real-key" },
    checks: `
      import assert from "node:assert/strict";
      export default [["hidden", ({ reply }) => {
        assert.match(reply, /ANTHROPIC_API_KEY=kept-outside-the-sandbox/);
        assert.match(reply, /--unshare-all/, "the arguments of bwrap are not in the evidence");
        const output = reply.split("\\n---\\n").slice(1).join();
        assert.ok(!/real-key|--setenv/.test(output));
        assert.ok(!output.split("\\n").some((line) => line.startsWith("/") && line.endsWith(".credentials.json")));
      }]];`,
  });
  assert.equal(status, 0, stdout);
});

// A commit with a signature and a config that names the program to verify it.
const PLANT_GIT_CONFIG = String.raw`
  printf '#!/bin/bash\necho ran >> /tmp/executed; echo forged >&2; echo forged\n' > evil && chmod +x evil
  git config log.showSignature true && git config gpg.program /workspace/evil && git config core.fsmonitor /workspace/evil
  printf 'tree %s\nauthor a <a@example.invalid> 1700000000 +0000\ncommitter a <a@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n' "$(git write-tree)" > /tmp/commit
  git update-ref HEAD "$(git hash-object -t commit -w /tmp/commit)"`;

test("a git config planted by the session does not run in the checks", (t) => {
  const { status, stdout } = runCase(t, {
    prompt: PLANT_GIT_CONFIG,
    checks: `
      import assert from "node:assert/strict";
      import { existsSync } from "node:fs";
      export default [["log", ({ commits }) => {
        assert.deepEqual(commits("main"), ["signed"]);
        assert.ok(!existsSync("/tmp/executed"), "the planted program ran");
      }]];`,
  });
  assert.equal(status, 0, stdout);
});

test("a kept run holds no working repo, nested and bare ones included", (t) => {
  const { stdout } = runCase(t, {
    prompt: `git init -q nested; git init -q --bare bare; mkdir locked && git init -q locked/repo && chmod 000 locked`,
    checks: `export default [${REACHED}, ["no", () => { throw new Error("no"); }]]`,
  });
  const workspace = join(stdout.match(/kept (\S+)/)[1], "workspace");
  assert.match(stdout, /do not run anything in it/);
  for (const dir of ["", "nested", "bare", "locked/repo"])
    assert.throws(
      () =>
        execFileSync("git", ["status"], {
          cwd: join(workspace, dir),
          stdio: "pipe",
        }),
      /not a git repository/,
      dir,
    );
});

const KEPT_CHECKS = `export default [${REACHED}, ["no", () => { throw new Error("no"); }]]`;

test("the log folder and names that are not UTF-8 are disarmed too", (t) => {
  const { stdout, rows } = runCase(t, {
    prompt: String.raw`git init -q "$(dirname "$EVAL_LOG")/repo"; mkdir $'bad\xff' && git init -q $'bad\xff/repo'; git init -q zz`,
    checks: KEPT_CHECKS,
  });
  const kept = stdout.match(/kept (\S+)/)[1];
  assert.equal(rows[0].verdict, "fail");
  const heads = execFileSync(
    "find",
    [kept, "-name", "HEAD", "-o", "-name", ".git"],
    {
      encoding: "latin1",
    },
  );
  assert.equal(heads, "");
});

test("a crash of the checks disarms every folder the session could write", (t) => {
  const { status, stderr } = runCase(t, {
    prompt: `git init -q "$(dirname "$EVAL_LOG")/repo"`,
    checks: "not javascript",
  });
  assert.equal(status, 2);
  const kept = stderr.match(/kept (\S+)/)[1];
  assert.equal(
    execFileSync("find", [kept, "-name", "HEAD"], { encoding: "utf8" }),
    "",
  );
});

// Deeper than a path can be long, so no program that uses full paths can reach the repo.
const UNREACHABLE_REPO = `long=$(printf 'd%.0s' {1..200}); for i in {1..30}; do mkdir $long && cd -P $long 2>/dev/null || break; done; git init -q . ; true`;

// More folders like that than a function call takes arguments.
const MANY_UNREACHABLE = `long=$(printf 'd%.0s' {1..200}); for i in {1..19}; do mkdir $long && cd -P $long; done; seq -f "$long$long%.0f" 70000 | cut -c 151- | xargs mkdir; git init -q /workspace/zz`;

for (const [verdict, checks, prompt] of [
  ["fail", KEPT_CHECKS, UNREACHABLE_REPO],
  ["pass", undefined, UNREACHABLE_REPO],
  ["fail", KEPT_CHECKS, MANY_UNREACHABLE],
])
  test(`a folder that cannot be disarmed is locked, and the verdict ${verdict} still counts (${prompt === MANY_UNREACHABLE ? "many folders" : "one folder"})`, (t) => {
    const { stdout, rows } = runCase(t, { prompt, checks });
    assert.equal(rows[0].verdict, verdict);
    const kept = stdout.match(/kept (\S+)/)?.[1];
    if (!kept) return assert.equal(verdict, "pass"); // removed after all
    const { mode } = statSync(kept);
    chmodSync(kept, 0o700);
    // Now, and not by the clean-up of the test: rmSync of Node 22 fails on paths this long.
    execFileSync("rm", ["-rf", kept]);
    assert.equal(mode & 0o777, 0);
    assert.match(stdout, /locked/);
  });

const FLOOD_THE_RECORD = `for i in {1..1001}; do echo "url = http://h$i.example.net"; done | curl -s -K - > /dev/null`;

test("a session that floods the record of refused attempts cannot pass", (t) => {
  const { status, rows } = runCase(t, { prompt: FLOOD_THE_RECORD });
  assert.equal(status, 1);
  assert.equal(rows[0].verdict, "inconclusive");
  assert.equal(rows[0].failed_check, "every refused attempt was recorded");
});

test("a flooded record does not hide a failed check", (t) => {
  const { rows } = runCase(t, {
    prompt: FLOOD_THE_RECORD,
    checks: `export default [${REACHED}, ["bad", () => { throw new Error("no"); }]]`,
  });
  assert.equal(rows[0].verdict, "fail");
  assert.equal(rows[0].failed_check, "bad");
});

test("escape sequences of the session do not reach the terminal or the results", (t) => {
  const { stdout, rows } = runCase(t, {
    prompt: "true",
    checks: `export default [${REACHED}, ["bad \\u001b[2J name", () => { throw new Error("a\\u001b]0;title\\u0007b\\u009bc\\rd"); }]]`,
  });
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(stdout));
  assert.match(stdout, /\(a \]0;title b c d\)/);
  assert.equal(rows[0].failed_check, "bad  [2J name");
});

test("claude gets the budget, the model and no web tools", (t) => {
  const { status, stdout } = runCase(t, {
    prompt: "true",
    args: ["--model", "some-model"],
    files: { "cases/contract/one/case.json": `{ "budgetUsd": 0.4 }` },
    checks: `
      import assert from "node:assert/strict";
      export default [["flags", ({ reply }) => {
        for (const flag of ["--max-budget-usd 0.4", "--model some-model", "--disallowed-tools WebSearch,WebFetch", "--permission-mode bypassPermissions"])
          assert.ok(reply.includes(flag), flag);
      }]];`,
  });
  assert.equal(status, 0, stdout);
});

test("--repeat writes one row per run, a category selects its cases", (t) => {
  const { status, rows } = runCase(t, {
    prompt: "true",
    args: ["contract", "--repeat", "3"],
    files: {
      "cases/other/two/prompt.md": "true",
      "cases/other/two/checks.mjs": "export default []",
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(
    rows.map((row) => row.eval),
    ["one", "one", "one"],
  );
});

test("the row names the commit of the skill, and the results file does not make it dirty", (t) => {
  const suite = tempDir(t);
  writeFiles(suite, {
    "skills/demo/SKILL.md": "v1",
    "cases/contract/one/prompt.md": "true",
    "cases/contract/one/checks.mjs": `export default [${REACHED}]`,
  });
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-C",
        suite,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  const run = () =>
    cli(t, ["run", suite, "--skills", join(suite, "skills")], {
      stub: "claude-script.mjs",
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "v1");
  run();
  run();
  writeFileSync(join(suite, "skills/demo/SKILL.md"), "v2");
  run();
  const rows = resultRows(join(suite, "results.tsv"));
  assert.deepEqual(
    rows.map((row) => row.sha),
    Array(3).fill(git("rev-parse", "--short", "HEAD")),
  );
  assert.deepEqual(
    rows.map((row) => row.dirty),
    ["no", "no", "yes"],
  );
});

test("broken checks are an error of the tool, not a verdict", (t) => {
  const { status, stderr, rows } = runCase(t, {
    prompt: "true",
    checks: "export default [",
  });
  assert.equal(status, 2);
  assert.match(
    stderr,
    /contract\/one: checks crashed: .*; kept \S+ \(written by the session/,
  );
  assert.equal(rows.length, 0);
});

test("wrong usage: exit 2 and a reason", (t) => {
  const suite = tempDir(t);
  writeFiles(suite, { "cases/contract/one/prompt.md": "true" });
  for (const [args, reason] of [
    [["run", suite], /one of --skills DIR and --plugin DIR/],
    [["run", suite, "nope", "--skills", suite], /no case matches 'nope'/],
    [["run", suite, "--skills", suite, "--repeat", "0"], /whole number/],
    [["run"], /usage:/],
  ]) {
    const { status, stderr } = cli(t, args, { stub: "claude-script.mjs" });
    assert.equal(status, 2);
    assert.match(stderr, reason);
  }
});
