// The one place that starts a process for an eval. Nobody is there to answer a permission prompt, so
// claude runs with bypassPermissions, and this bubblewrap sandbox is what stands between the model
// and the machine:
//   - the root is empty. Only the system's programs and libraries, the two binaries and the paths a
//     caller mounts are in it, all read-only except where the caller says `write`;
//   - $HOME is an empty dir in memory. None of the user's Claude config is there, so an eval
//     measures the skill and not the machine it ran on;
//   - there is no network device but loopback. With `proxySocketDir`, a server outside passes on
//     calls to the model API and nothing else (proxy.mjs);
//   - the environment starts empty, and no credential is ever in it;
//   - own pid, ipc, uts, user and cgroup namespaces.

import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { delimiter, join } from "node:path";

export const WORKSPACE = "/workspace";
export const SANDBOX_HOME = "/home/eval";
const TOOLS_DIR = "/eval/tools";
const INSIDE_DIR = "/eval/inside";
const PROXY_DIR = "/eval/proxy";
const PROXY_SOCKET_NAME = "proxy.sock";
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";
const MERGED_DIRS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64"];
// What programs need to start and to verify TLS. Not /etc as a whole: it describes the machine.
const ETC_ITEMS = [
  "/etc/alternatives",
  "/etc/ca-certificates",
  "/etc/crypto-policies",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/pki",
  "/etc/ssl",
];
const PROBE_TIMEOUT_MS = 10_000;

export const proxySocketPath = (dir) => join(dir, PROXY_SOCKET_NAME);

function findOnPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // not in this dir
    }
  }
  return undefined;
}

// Only this one file is mounted, so it must be the program itself and not a wrapper script that
// looks for it. CLAUDE_BIN is taken as given.
function claudeBinary() {
  if (process.env.CLAUDE_BIN) return realpathSync(process.env.CLAUDE_BIN);
  let found = findOnPath("claude");
  if (findOnPath("mise")) {
    try {
      // mise puts a shim on PATH; this names the real file behind it.
      found = execFileSync("mise", ["which", "claude"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // claude is not installed through mise
    }
  }
  if (!found)
    throw new Error("claude is not on PATH (set CLAUDE_BIN to the binary)");
  const binary = realpathSync(found);
  if (readFileSync(binary).subarray(1, 4).toString() !== "ELF") {
    throw new Error(
      `${binary} is a script, not the claude binary: set CLAUDE_BIN to the binary`,
    );
  }
  return binary;
}

export function assertSandboxWorks() {
  if (!findOnPath("bwrap"))
    throw new Error(
      "bwrap (bubblewrap) is required: a session never runs unsandboxed",
    );
  try {
    execFileSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"], {
      stdio: "pipe",
      timeout: PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    throw new Error(
      `bwrap cannot start a sandbox here: ${String(error.stderr ?? error.message).trim()}`,
    );
  }
}

// mounts: [{ from, to, write }]; pathDirs: dirs inside, first on PATH; env: { NAME: value }.
function sandboxSetup({ mounts, pathDirs, env, proxySocketDir, withClaude }) {
  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--hostname",
    "eval",
  ];
  args.push("--ro-bind", "/usr", "/usr");
  for (const dir of MERGED_DIRS) {
    if (!existsSync(dir)) continue;
    if (lstatSync(dir).isSymbolicLink())
      args.push("--symlink", readlinkSync(dir), dir);
    else args.push("--ro-bind", dir, dir);
  }
  for (const item of ETC_ITEMS) args.push("--ro-bind-try", item, item);
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/home",
    "--dir",
    SANDBOX_HOME,
  );
  args.push("--ro-bind", realpathSync(process.execPath), `${TOOLS_DIR}/node`);
  args.push("--ro-bind", join(import.meta.dirname, "inside"), INSIDE_DIR);
  const variables = {
    HOME: SANDBOX_HOME,
    USER: "eval",
    LOGNAME: "eval",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TERM: "dumb",
    PATH: [...pathDirs, TOOLS_DIR, SYSTEM_PATH].join(":"),
  };
  if (withClaude) {
    args.push("--ro-bind", claudeBinary(), `${TOOLS_DIR}/claude`);
    // No telemetry or update traffic, no claude.ai connectors: both would only hit the proxy.
    variables.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    variables.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  }
  if (proxySocketDir) args.push("--ro-bind", proxySocketDir, PROXY_DIR);
  for (const { from, to, write } of mounts)
    args.push(write ? "--bind" : "--ro-bind", realpathSync(from), to);
  // After every mount: the root itself takes no writes.
  args.push("--remount-ro", "/", "--chdir", WORKSPACE, "--");
  return { options: args, variables: { ...variables, ...env } };
}

// Runs one command in a fresh sandbox, stdout and stderr into files. One of `mounts` must be the
// workspace. Resolves to the exit code, or null when the timeout killed it.
export async function runSandboxed(
  command,
  {
    mounts,
    pathDirs = [],
    env = {},
    proxySocketDir,
    withClaude = false,
    timeoutSeconds,
    stdoutFile,
    stderrFile,
  },
) {
  const wrapped = proxySocketDir
    ? [
        "node",
        `${INSIDE_DIR}/bridge.mjs`,
        `${PROXY_DIR}/${PROXY_SOCKET_NAME}`,
        ...command,
      ]
    : command;
  const { options, variables } = sandboxSetup({
    mounts,
    pathDirs,
    env,
    proxySocketDir,
    withClaude,
  });
  const stdout = stdoutFile ? openSync(stdoutFile, "w") : "inherit";
  const stderr = stderrFile ? openSync(stderrFile, "w") : "inherit";
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(findOnPath("bwrap"), [...options, ...wrapped], {
        // Only these variables, and not as --setenv: every user of the machine can read arguments.
        env: variables,
        stdio: ["ignore", stdout, stderr],
      });
      // Killing bwrap ends the whole pid namespace, so nothing the session started survives it.
      timer = setTimeout(() => child.kill("SIGKILL"), timeoutSeconds * 1000);
      child.on("error", reject);
      child.on("exit", resolve);
    });
  } finally {
    clearTimeout(timer);
    for (const file of [stdout, stderr])
      if (typeof file === "number") closeSync(file);
  }
}
