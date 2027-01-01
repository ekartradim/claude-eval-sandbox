// The only way out of a sandboxed session: one HTTP server on a unix socket, outside the sandbox.
//
// It is a gateway for the model API. The credential stays on this side: the session holds a
// placeholder, and whatever it sends as a credential is replaced here. So a hijacked session has no
// key to read, and cannot use the API as a way out with a key of its own. What it may ask of the API
// is checked too (api-request.mjs), because the API can reach the network for it.
//
// It is also the session's proxy for everything else, and as such it only refuses. Refused hosts are
// kept: a case can check what the session tried to reach.

import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { checkedBody, checkedHeaders, RefusedRequest } from "./api-request.mjs";

const DEFAULT_API = "https://api.anthropic.com";
// What a session needs. Anything else the credential could do on the API stays out of reach.
const API_URLS = new Set(
  ["/v1/messages", "/v1/messages/count_tokens"].flatMap((path) => [
    path,
    `${path}?beta=true`,
  ]),
);
const PLACEHOLDER = "kept-outside-the-sandbox";
// In Claude Code's own order of precedence.
const CREDENTIALS = [
  {
    variable: "ANTHROPIC_AUTH_TOKEN",
    header: "authorization",
    prefix: "Bearer ",
  },
  { variable: "ANTHROPIC_API_KEY", header: "x-api-key", prefix: "" },
  {
    variable: "CLAUDE_CODE_OAUTH_TOKEN",
    header: "authorization",
    prefix: "Bearer ",
  },
];
const MAX_BODY_BYTES = 32 * 1024 * 1024; // the API's own limit
// Of all requests together: bodies are held in the memory of the host.
const MAX_BUFFERED_BYTES = 4 * MAX_BODY_BYTES;
// The session decides how often and what it asks, so the evidence has a limit too.
const MAX_RECORDS = 1000;
const MAX_RECORD_LENGTH = 200;

// Reads the credential from the environment. Returns { api, headers, placeholder }; `placeholder`
// is the variable the session gets instead. The login file of `claude` is never used: it is a
// personal, long-lived credential that an unattended eval has no business with.
export function apiAccess(env) {
  const credential = CREDENTIALS.find(({ variable }) => env[variable]);
  if (!credential)
    throw new Error(
      "no credential: set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`",
    );
  const headers = {};
  for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? "").split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line
      .slice(colon + 1)
      .trim();
  }
  headers[credential.header] = credential.prefix + env[credential.variable];
  return {
    api: new URL(env.ANTHROPIC_BASE_URL || DEFAULT_API),
    headers,
    placeholder: { [credential.variable]: PLACEHOLDER },
  };
}

// Resolves to { refusedHosts, refusedRequests, close } once the socket accepts connections.
export async function startProxy(socketPath, { api, headers }) {
  const refusedHosts = new Set();
  const refusedRequests = new Set();
  const record = (records, text) => {
    if (records.size < MAX_RECORDS)
      records.add(text.slice(0, MAX_RECORD_LENGTH));
  };
  const sendRequest = api.protocol === "https:" ? httpsRequest : httpRequest;
  let bufferedBytes = 0;

  async function passOn(request, response) {
    // Before the first byte: the client may never send what it announced.
    if (Number(request.headers["content-length"]) > MAX_BODY_BYTES)
      throw new RefusedRequest("body too large", 413);
    const chunks = [];
    let size = 0;
    let body;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        bufferedBytes += chunk.length;
        if (size > MAX_BODY_BYTES || bufferedBytes > MAX_BUFFERED_BYTES)
          throw new RefusedRequest("body too large", 413);
        chunks.push(chunk);
      }
      body = Buffer.from(checkedBody(Buffer.concat(chunks).toString()));
    } finally {
      bufferedBytes -= size;
    }
    const answer = await new Promise((resolve, reject) => {
      const upstream = sendRequest(
        {
          hostname: api.hostname,
          port: api.port || undefined,
          path: api.pathname.replace(/\/$/, "") + request.url,
          method: "POST",
          headers: {
            ...checkedHeaders(request.headers),
            "content-length": body.length,
            ...headers,
          },
        },
        resolve,
      );
      upstream.on("error", reject);
      response.on("close", () => upstream.destroy());
      upstream.end(body);
    });
    response.writeHead(answer.statusCode, answer.headers);
    answer.on("error", () => response.destroy()).pipe(response);
  }

  const server = createServer(async (request, response) => {
    const isForApi = request.url.startsWith("/");
    // Otherwise a full URL: the session used this server as its proxy for plain http.
    if (!isForApi)
      record(
        refusedHosts,
        URL.canParse(request.url) ? new URL(request.url).hostname : request.url,
      );
    if (request.method !== "POST" || !API_URLS.has(request.url)) {
      response.writeHead(403).end("blocked by the eval sandbox\n");
      return;
    }
    try {
      await passOn(request, response);
    } catch (error) {
      // One request failed, and the session may have meant it to: the others go on.
      const isRefused = error instanceof RefusedRequest;
      if (isRefused) record(refusedRequests, error.reason);
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      response.writeHead(isRefused ? error.status : 502, {
        "content-type": "application/json",
        connection: "close",
      });
      // The form of the API's own errors, so that claude shows the message.
      const message = isRefused
        ? `blocked by the eval sandbox: ${error.reason}`
        : `model API: ${error.code ?? error.message}`;
      response.end(
        JSON.stringify({
          type: "error",
          error: {
            type: isRefused ? "invalid_request_error" : "api_error",
            message,
          },
        }),
      );
    }
  });
  server.on("connect", (request, client) => {
    client.on("error", () => client.destroy());
    record(refusedHosts, request.url.replace(/:\d+$/, ""));
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });

  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(socketPath, resolve),
  );
  return {
    refusedHosts,
    refusedRequests,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
