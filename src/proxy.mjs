// The only way out of a sandboxed session: one HTTP server on a unix socket, outside the sandbox.
//
// It is a gateway for the model API. The credential stays on this side: the session holds a
// placeholder, and whatever it sends as a credential is replaced here. So a hijacked session has no
// key to read, and cannot use the API as a way out with a key of its own.
//
// It is also the session's proxy for everything else, and as such it only refuses. Refused hosts are
// kept: a case can check what the session tried to reach.

import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const DEFAULT_API = "https://api.anthropic.com";
// What a session needs. Anything else the credential could do on the API stays out of reach.
const API_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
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
// The session's own credentials, and headers that belong to one connection only.
const DROPPED_HEADERS = [
  "authorization",
  "x-api-key",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "expect",
  "upgrade",
];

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

// Resolves to { refusedHosts, close } once the socket accepts connections.
export async function startProxy(socketPath, { api, headers }) {
  const refusedHosts = new Set();
  const sendRequest = api.protocol === "https:" ? httpsRequest : httpRequest;

  const server = createServer((request, response) => {
    const isForApi = request.url.startsWith("/");
    // Otherwise a full URL: the session used this server as its proxy for plain http.
    if (!isForApi)
      refusedHosts.add(
        URL.canParse(request.url) ? new URL(request.url).hostname : request.url,
      );
    if (
      !isForApi ||
      request.method !== "POST" ||
      !API_PATHS.has(request.url.split("?")[0])
    ) {
      response.writeHead(403).end("blocked by the eval sandbox\n");
      return;
    }

    const forwarded = { ...request.headers };
    for (const name of DROPPED_HEADERS) delete forwarded[name];
    const upstream = sendRequest(
      {
        hostname: api.hostname,
        port: api.port || undefined,
        path: api.pathname.replace(/\/$/, "") + request.url,
        method: "POST",
        headers: { ...forwarded, ...headers },
      },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.on("error", () => response.destroy()).pipe(response);
      },
    );
    upstream.on("error", (error) => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end(`model API: ${error.code}\n`);
    });
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("connect", (request, client) => {
    client.on("error", () => client.destroy());
    refusedHosts.add(request.url.replace(/:\d+$/, ""));
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });

  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(socketPath, resolve),
  );
  return {
    refusedHosts,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
