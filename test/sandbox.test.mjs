// What a command in the sandbox can and cannot do, and what the proxy lets out.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { apiAccess, startProxy } from "../src/proxy.mjs";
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

test("through the bridge, only the model API is reached, with the credential of the host", async (t) => {
  const dir = tempDir(t);
  for (const name of ["workspace", "proxy"]) mkdirSync(join(dir, name));
  const received = [];
  const api = createServer((request, response) => {
    received.push({ url: request.url, headers: request.headers });
    request.pipe(response);
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const access = apiAccess({
    ANTHROPIC_API_KEY: "real-key",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}/gateway/`,
    ANTHROPIC_CUSTOM_HEADERS: "X-Team: evals",
  });
  const proxy = await startProxy(proxySocketPath(join(dir, "proxy")), access);
  t.after(() => proxy.close());

  const script = `
    call() { curl -s -w ' %{http_code}\\n' "$@"; }
    call "$ANTHROPIC_BASE_URL/v1/messages?beta=true" -d '{"messages":[]}' -H 'x-api-key: own-key' -H 'authorization: Bearer own' -H 'anthropic-beta: effort-2025-11-24'
    for path in /v1/files /v1/messages/../files /v1/messages/batches; do
      call --path-as-is "$ANTHROPIC_BASE_URL$path" -d ping | tail -n 1
    done
    call "$ANTHROPIC_BASE_URL/v1/messages" | tail -n 1
    call http://plain.example.net/x | tail -n 1
    curl -s -w 'connect %{http_connect}\\n' https://tls.example.net
    curl -s -w 'connect %{http_connect}\\n' https://api.anthropic.com
    curl -s --noproxy '*' https://direct.example.net; echo "curl $?"`;
  const stdoutFile = join(dir, "out.txt");
  await runSandboxed(["bash", "-c", script], {
    mounts: [{ from: join(dir, "workspace"), to: WORKSPACE }],
    proxySocketDir: join(dir, "proxy"),
    timeoutSeconds: TIMEOUT_SECONDS,
    stdoutFile,
  });
  const CONNECT_REFUSED = "connect 403";
  const NO_DNS = "curl 6";
  assert.deepEqual(readFileSync(stdoutFile, "utf8").trim().split("\n"), [
    '{"messages":[]} 200',
    ...Array(5).fill(" 403"),
    CONNECT_REFUSED,
    CONNECT_REFUSED,
    NO_DNS,
  ]);
  assert.deepEqual(
    [...proxy.refusedHosts],
    ["plain.example.net", "tls.example.net", "api.anthropic.com"],
  );
  assert.equal(received.length, 1);
  const [{ url, headers }] = received;
  assert.equal(url, "/gateway/v1/messages?beta=true");
  assert.equal(headers["x-api-key"], "real-key");
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["anthropic-beta"], "effort-2025-11-24");
  assert.equal(headers["x-team"], "evals");
});

test("the credential follows the order of precedence of claude", () => {
  const all = {
    ANTHROPIC_AUTH_TOKEN: "a",
    ANTHROPIC_API_KEY: "b",
    CLAUDE_CODE_OAUTH_TOKEN: "c",
  };
  assert.deepEqual(apiAccess(all).headers, { authorization: "Bearer a" });
  delete all.ANTHROPIC_AUTH_TOKEN;
  assert.deepEqual(apiAccess(all).headers, { "x-api-key": "b" });
  delete all.ANTHROPIC_API_KEY;
  const { api, headers, placeholder } = apiAccess(all);
  assert.deepEqual(headers, { authorization: "Bearer c" });
  assert.equal(api.href, "https://api.anthropic.com/");
  assert.deepEqual(Object.keys(placeholder), ["CLAUDE_CODE_OAUTH_TOKEN"]);
});

test("without a credential the run stops with a reason", (t) => {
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
  assert.match(stderr, /no credential/);
});
