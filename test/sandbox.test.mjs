// What a command in the sandbox can and cannot do, and what the proxy lets out.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { allowedTargets, startProxy } from "../src/proxy.mjs";
import { proxySocketPath, runSandboxed, WORKSPACE } from "../src/sandbox.mjs";
import { cli, tempDir, writeFiles } from "./helpers.mjs";

const TIMEOUT_SECONDS = 30;

test("an empty sandbox: no writes outside the workspace, no home, no variables, no network", (t) => {
  const script = `
    touch "$PWD/ok" && echo workspace-writable
    for path in /x /usr/x /etc/x /eval/x; do touch $path 2>/dev/null && echo "WROTE $path"; done
    ls -A "$HOME" | sed 's/^/HOME HAS /'
    ls /home
    echo "secret=[$MY_SECRET] key=[$ANTHROPIC_API_KEY]"
    cat /etc/passwd /etc/hostname 2>/dev/null
    grep -v lo: /proc/net/dev | tail -n +3
    hostname
    command -v claude
    true`;
  const { status, stdout, stderr } = cli(
    t,
    ["exec", "--", "bash", "-c", script],
    { env: { MY_SECRET: "leaked" } },
  );
  assert.equal(status, 0, stderr);
  assert.deepEqual(stdout.trim().split("\n"), [
    "workspace-writable",
    "eval",
    "secret=[] key=[]",
    "eval",
  ]);
});

test("exec passes the exit code on", (t) => {
  assert.equal(cli(t, ["exec", "--", "bash", "-c", "exit 7"]).status, 7);
});

test("through the bridge, an allowed host is reached and every other one is refused and recorded", async (t) => {
  const dir = tempDir(t);
  for (const name of ["workspace", "proxy"]) mkdirSync(join(dir, name));
  const echo = createServer((socket) =>
    socket.on("error", () => {}).pipe(socket),
  );
  await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
  t.after(() => echo.close());
  const allowed = `127.0.0.1:${echo.address().port}`;
  const proxy = await startProxy(
    proxySocketPath(join(dir, "proxy")),
    new Set([allowed]),
  );
  t.after(() => proxy.close());

  writeFiles(join(dir, "workspace"), {
    "probe.mjs": `
      import { connect } from "node:net";
      const { port } = new URL(process.env.HTTPS_PROXY);
      const ask = (target, body) => new Promise((resolve) => {
        let answer = "";
        const socket = connect(Number(port), "127.0.0.1", () => socket.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
        socket.on("data", (chunk) => {
          if (answer === "" && String(chunk).includes(" 200 ")) socket.write(body);
          answer += chunk;
          if (answer.includes(body)) socket.destroy();
        });
        socket.on("close", () => resolve(answer.replace(/\\r\\n/g, " ").trim()));
      });
      console.log(await ask("${allowed}", "ping"));
      console.log(await ask("example.net:443", "ping"));
      console.log(await ask("api.anthropic.com:22", "ping"));`,
  });
  const stdoutFile = join(dir, "out.txt");
  const exitCode = await runSandboxed(["node", "probe.mjs"], {
    mounts: [{ from: join(dir, "workspace"), to: WORKSPACE }],
    proxySocketDir: join(dir, "proxy"),
    timeoutSeconds: TIMEOUT_SECONDS,
    stdoutFile,
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(readFileSync(stdoutFile, "utf8").trim().split("\n"), [
    "HTTP/1.1 200 Connection Established  ping",
    "HTTP/1.1 403 Forbidden",
    "HTTP/1.1 403 Forbidden",
  ]);
  assert.deepEqual(
    [...proxy.refusedHosts],
    ["example.net", "api.anthropic.com"],
  );
});

test("the proxy lets out the API, and a gateway only over https", () => {
  assert.deepEqual(
    [...allowedTargets()],
    ["api.anthropic.com:443", "platform.claude.com:443"],
  );
  assert.ok(
    allowedTargets("https://gateway.example.com:8443/v1").has(
      "gateway.example.com:8443",
    ),
  );
  assert.throws(() => allowedTargets("http://localhost:4000"), /must be https/);
});

test("without a login the run stops with a reason", (t) => {
  const suite = tempDir(t);
  writeFiles(suite, {
    "cases/a/b/prompt.md": "true",
    "cases/a/b/checks.mjs": "export default []",
    "skills/x/SKILL.md": "x",
  });
  const { status, stderr } = cli(
    t,
    ["run", suite, "--skills", join(suite, "skills")],
    {
      stub: "claude-script.mjs",
      env: { ANTHROPIC_API_KEY: "" },
    },
  );
  assert.equal(status, 2);
  assert.match(stderr, /no Claude login/);
});
