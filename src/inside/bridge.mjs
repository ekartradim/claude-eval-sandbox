// Runs inside the sandbox, in front of claude. HTTPS_PROXY needs a TCP address and the sandbox only
// has its own loopback, so this joins a loopback port to the host proxy's unix socket.
//
//   node bridge.mjs SOCKET COMMAND ARGS...

import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

const CANNOT_RUN_EXIT_CODE = 126;
const [socketPath, command, ...args] = process.argv.slice(2);

const server = createServer((client) => {
  const proxy = connect(socketPath);
  client.pipe(proxy).pipe(client);
  client.on("error", () => proxy.destroy());
  proxy.on("error", () => client.destroy());
});

server.listen(0, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      HTTPS_PROXY: address,
      HTTP_PROXY: address,
      https_proxy: address,
      http_proxy: address,
    },
  });
  child.on("error", (error) => {
    console.error(`cannot start ${command}: ${error.message}`);
    process.exit(CANNOT_RUN_EXIT_CODE);
  });
  child.on("exit", (code) => process.exit(code ?? CANNOT_RUN_EXIT_CODE));
});
