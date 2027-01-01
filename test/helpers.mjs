// Shared by the tests: run the real CLI with a stub in place of claude, and build suites on disk.

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REPO = dirname(import.meta.dirname);

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "eval-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content, {
      mode: path.includes("bin/") ? 0o755 : 0o644,
    });
  }
}

// TMPDIR points into the test's own dir, so runs that are kept do not pile up in /tmp.
export function cli(t, args, { stub, env = {} } = {}) {
  const tmp = tempDir(t);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(REPO, "cli.mjs"), ...args],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: tmp, // no login file here: a test can never reach the real one
        TMPDIR: tmp,
        ANTHROPIC_API_KEY: "stub-key",
        ...(stub ? { CLAUDE_BIN: join(REPO, "test/stubs", stub) } : {}),
        ...env,
      },
    },
  );
  return { status, stdout, stderr };
}

export function resultRows(file) {
  const [header, ...lines] = readFileSync(file, "utf8")
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.split("\t"));
  return lines.map((cells) =>
    Object.fromEntries(header.map((column, index) => [column, cells[index]])),
  );
}
