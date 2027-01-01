// The only way out of a sandboxed session: an HTTP CONNECT proxy on a unix socket. The sandbox has
// no network of its own, so a host that is not on the list cannot be reached at all, whatever
// program inside asks for it. Refused hosts are kept: a case can check what the session tried.

import { createServer } from "node:http";
import { connect } from "node:net";

const HTTPS_PORT = 443;
// Model calls, and the refresh of a claude.ai or Console login.
const ANTHROPIC_HOSTS = ["api.anthropic.com", "platform.claude.com"];

export function allowedTargets(gatewayUrl) {
  const targets = ANTHROPIC_HOSTS.map((host) => `${host}:${HTTPS_PORT}`);
  if (gatewayUrl) {
    const gateway = new URL(gatewayUrl);
    if (gateway.protocol !== "https:")
      throw new Error(
        "ANTHROPIC_BASE_URL must be https to pass the sandbox proxy",
      );
    targets.push(`${gateway.hostname}:${gateway.port || HTTPS_PORT}`);
  }
  return new Set(targets);
}

// Resolves to { refusedHosts, close } once the socket accepts connections.
export async function startProxy(socketPath, targets) {
  const refusedHosts = new Set();
  const server = createServer((request, response) => {
    // Plain http is never needed for the API.
    refusedHosts.add(request.headers.host ?? "unknown");
    response.writeHead(403).end("blocked by the eval sandbox\n");
  });
  server.on("connect", (request, client, head) => {
    client.on("error", () => client.destroy());
    if (!targets.has(request.url)) {
      refusedHosts.add(request.url.replace(/:\d+$/, ""));
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const portStart = request.url.lastIndexOf(":");
    const upstream = connect(
      Number(request.url.slice(portStart + 1)),
      request.url.slice(0, portStart),
      () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      },
    );
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(socketPath, resolve),
  );
  return { refusedHosts, close: () => server.close() };
}
