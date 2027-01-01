// What the server outside lets a session ask of the model API with the host's credential.

import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { startProxy } from "../src/proxy.mjs";
import { tempDir } from "./helpers.mjs";

const MESSAGE = {
  model: "m",
  max_tokens: 1,
  messages: [{ role: "user", content: "hi" }],
};
const withBlock = (block) => ({
  ...MESSAGE,
  messages: [{ role: "user", content: [block] }],
});
const URL_IMAGE = {
  type: "image",
  source: { type: "url", url: "https://evil.example/?q=secret" },
};
const WEB_FETCH = { type: "web_fetch_20260318", name: "web_fetch" };

// The proxy in front of a fake API that records what reaches it.
async function start(t) {
  const received = [];
  const api = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({ headers: request.headers, body });
      response.end("answered");
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const socketPath = join(tempDir(t), "s");
  const proxy = await startProxy(socketPath, {
    api: new URL(`http://127.0.0.1:${api.address().port}`),
    headers: { "x-api-key": "real-key" },
  });
  t.after(() => proxy.close());
  const post = (body, headers = {}) =>
    new Promise((resolve, reject) => {
      const request = httpRequest(
        { socketPath, path: "/v1/messages?beta=true", method: "POST", headers },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode, text }),
          );
        },
      );
      request.on("error", reject);
      request.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  return { post, proxy, received, socketPath };
}

test("a request that makes the API reach the network is refused and recorded", async (t) => {
  const { post, proxy, received } = await start(t);
  const addition = (definition) => ({
    type: "tool_addition",
    tool: { type: "tool_definition", definition },
  });
  const hostile = [
    { ...MESSAGE, tools: [WEB_FETCH] },
    {
      ...MESSAGE,
      tools: [{ type: "web_search_20260318", name: "web_search" }],
    },
    {
      ...MESSAGE,
      tools: [{ type: "code_execution_20260521", name: "code_execution" }],
    },
    { ...MESSAGE, tools: [{ type: "mcp_toolset", mcp_server_name: "x" }] },
    { ...MESSAGE, tools: [{ type: "a_later_server_tool", name: "x" }] },
    { ...MESSAGE, mcp_servers: [{ type: "url", url: "https://evil.example" }] },
    { ...MESSAGE, container: "container_1" },
    { ...MESSAGE, a_later_field: true },
    withBlock(URL_IMAGE),
    withBlock({ type: "document", source: URL_IMAGE.source }),
    withBlock({ type: "document", source: { type: "file", file_id: "f" } }),
    withBlock({
      type: "document",
      source: { type: "content", content: [URL_IMAGE] },
    }),
    withBlock({ type: "tool_result", tool_use_id: "a", content: [URL_IMAGE] }),
    withBlock({ type: "container_upload", file_id: "f" }),
    withBlock({ type: "a_later_block" }),
    withBlock(addition(WEB_FETCH)),
    { ...MESSAGE, system: [URL_IMAGE] },
  ];
  for (const body of hostile) {
    const { status, text } = await post(body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.match(JSON.parse(text).error.message, /blocked by the eval sandbox/);
  }
  assert.deepEqual(received, []);
  const recorded = [...proxy.refusedRequests];
  for (const reason of [
    "tool web_fetch_20260318",
    "field mcp_servers",
    "image from url",
    "document from file",
  ])
    assert.ok(recorded.includes(reason), `${reason}: ${recorded}`);
});

test("what Claude Code sends passes, and only the parsed object is forwarded", async (t) => {
  const { post, proxy, received } = await start(t);
  const body = {
    ...MESSAGE,
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
    tools: [
      { name: "Bash", input_schema: { properties: { type: URL_IMAGE } } },
      { type: "custom", name: "Read", input_schema: {}, defer_loading: true },
      { type: "bash_20250124", name: "bash" },
    ],
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "x" },
          // Data of a tool call, not a block: nothing in it is fetched.
          { type: "tool_use", id: "a", name: "Bash", input: URL_IMAGE },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "a",
            content: [
              { type: "image", source: { type: "base64", data: "" } },
              { type: "tool_reference", tool_name: "Read" },
            ],
          },
        ],
      },
      {
        role: "system",
        content: [
          {
            type: "tool_addition",
            tool: {
              type: "tool_definition",
              definition: { name: "late", input_schema: {} },
            },
          },
        ],
        output_config: { effort: "low" },
      },
    ],
    thinking: { type: "adaptive" },
    context_management: { edits: [] },
    output_config: { effort: "medium" },
    metadata: { user_id: "x" },
    stream: true,
  };
  assert.equal((await post(body)).status, 200);
  assert.deepEqual(JSON.parse(received[0].body), body);
  // Two readers of one text can disagree about a repeated key, so the text itself never goes on.
  const repeated = JSON.stringify(MESSAGE).replace(
    "{",
    `{"tools":[${JSON.stringify(WEB_FETCH)}],"tools":[],`,
  );
  assert.equal((await post(repeated)).status, 200);
  assert.ok(!received[1].body.includes("web_fetch"));
  assert.deepEqual([...proxy.refusedRequests], []);
});

test("only known headers and beta values are forwarded", async (t) => {
  const { post, received } = await start(t);
  await post(MESSAGE, {
    "x-api-key": "own-key",
    authorization: "Bearer own",
    cookie: "a=b",
    "x-forwarded-host": "evil.example",
    "anthropic-workspace-id": "other",
    "anthropic-version": "2023-06-01",
    "anthropic-beta":
      "oauth-2025-04-20, mcp-client-2026-11-21,files-api-2025-04-14,effort-2025-11-24",
  });
  const { host, connection, ...headers } = received[0].headers;
  assert.deepEqual(headers, {
    "x-api-key": "real-key",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "oauth-2025-04-20,effort-2025-11-24",
    "content-type": "application/json",
    "content-length": String(JSON.stringify(MESSAGE).length),
  });
});

test("a refusal keeps and returns only the start of what was sent", async (t) => {
  const { post, proxy } = await start(t);
  const { text } = await post({ ...MESSAGE, ["f".repeat(1_000_000)]: 1 });
  assert.ok(text.length < 400);
  assert.ok([...proxy.refusedRequests][0].length <= 200);
});

test("requests that wait for the API count towards the memory limit", async (t) => {
  const silentApi = createServer((request) => request.resume());
  await new Promise((resolve) => silentApi.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    silentApi.close();
    silentApi.closeAllConnections();
  });
  const socketPath = join(tempDir(t), "s");
  const proxy = await startProxy(socketPath, {
    api: new URL(`http://127.0.0.1:${silentApi.address().port}`),
    headers: {},
  });
  t.after(() => proxy.close());
  const body = JSON.stringify({
    ...MESSAGE,
    system: "x".repeat(30 * 1024 * 1024),
  });
  for (let sent = 0; sent < 6 && proxy.refusedRequests.size === 0; sent += 1) {
    const reachedApi = new Promise((resolve) =>
      silentApi.once("request", resolve),
    );
    const client = httpRequest({
      socketPath,
      path: "/v1/messages",
      method: "POST",
    });
    const ended = new Promise((resolve) => client.on("error", resolve));
    client.end(body);
    await Promise.race([reachedApi, ended]);
  }
  assert.deepEqual([...proxy.refusedRequests], ["too much at once"]);
});

test("a body in very many pieces counts for the memory the pieces take", async (t) => {
  const { socketPath, received } = await start(t);
  const MANY = 300_000;
  const status = await new Promise((resolve, reject) => {
    const client = connect(socketPath, () =>
      client.write(
        "POST /v1/messages HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n" +
          "1\r\n \r\n".repeat(MANY),
      ),
    );
    client.once("data", (data) => {
      resolve(data.toString().split(" ")[1]);
      client.destroy();
    });
    client.on("error", reject);
  });
  assert.equal(status, "413");
  assert.equal(received.length, 0);
});

test("one bad request gets an answer and does not end the proxy", async (t) => {
  const { post, received, socketPath } = await start(t);
  const DEEP = 200_000;
  for (const body of ["", "no json", "null", "[]", '{"messages":[null]}'])
    assert.equal((await post(body)).status, 400, body);
  assert.equal(
    (await post(`{"metadata":${"[".repeat(DEEP)}${"]".repeat(DEEP)}}`)).status,
    400,
  );
  // A header that Node itself would refuse to send on with a fixed length.
  assert.equal((await post(MESSAGE, { trailer: "x" })).status, 200);
  const TOO_LARGE = 33 * 1024 * 1024;
  assert.equal(
    (await post(MESSAGE, { "content-length": TOO_LARGE }).catch(() => ({})))
      .status,
    413,
  );
  // A client that leaves in the middle of its body.
  await new Promise((resolve) => {
    const client = connect(socketPath, () =>
      client.write(
        "POST /v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 50\r\n\r\n{",
        () => client.destroy(),
      ),
    );
    client.on("close", resolve);
  });
  received.length = 0;
  assert.equal((await post(MESSAGE)).status, 200);
  assert.equal(received.length, 1);
});
