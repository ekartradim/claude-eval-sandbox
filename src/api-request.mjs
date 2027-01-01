// What a session may ask of the model API. The request goes out with the host's credential, and the
// API can reach the network itself: server-side tools search and fetch, MCP servers are called, and
// an image or document can be given as a URL. Each of these would carry data out of the sandbox.
//
// So everything here is a list of what is known to stay inside the request, and anything else is
// refused. A newer Claude Code may send something harmless that is missing here; the refusal names
// it, and it belongs in one of these lists once its documentation shows that nothing is fetched.
// https://platform.claude.com/docs/en/api/messages/create
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference

const BODY_FIELDS = new Set([
  "cache_control",
  "context_management",
  "diagnostics",
  "inference_geo",
  "max_tokens",
  "messages",
  "metadata",
  "model",
  "output_config",
  "service_tier",
  "speed",
  "stop_sequences",
  "stream",
  "system",
  "temperature",
  "thinking",
  "tool_choice",
  "tools",
  "top_k",
  "top_p",
]);
const MESSAGE_FIELDS = new Set(["role", "content", "output_config"]);
// Run by the client, so inside the sandbox. A tool without a type is a custom one.
const CLIENT_TOOLS = new Set([
  undefined,
  "custom",
  "bash_20250124",
  "browser_toolset_20260801",
  "computer_20250124",
  "computer_20251124",
  "computer_toolset_20260801",
  "memory_20250818",
  "text_editor_20250124",
  "text_editor_20250429",
  "text_editor_20250728",
  "wait_20261101",
]);
const PLAIN_BLOCKS = new Set([
  "redacted_thinking",
  "text",
  "thinking",
  "tool_reference",
  "tool_use", // its input is data for the client, whatever it looks like
]);
const INLINE_SOURCES = new Set(["base64", "content", "text"]);
const FORWARDED_HEADERS = [
  "accept",
  "anthropic-version",
  "user-agent",
  "x-app",
];
const BETAS = new Set([
  "advanced-tool-use-2025-11-20",
  "claude-code-20250219",
  "context-1m-2025-08-07",
  "context-management-2025-06-27",
  "effort-2025-11-24",
  "extended-cache-ttl-2025-04-11",
  "fine-grained-tool-streaming-2025-05-14",
  "inline-tools-2026-09-15",
  "interleaved-thinking-2025-05-14",
  "mid-conversation-system-2026-04-07",
  "mid-conversation-tool-changes-2026-07-01",
  "oauth-2025-04-20",
  "per-turn-control-2026-07-01",
  "prompt-caching-scope-2026-01-05",
  "redact-thinking-2026-02-12",
  "structured-outputs-2025-12-15",
  "task-budgets-2026-03-13",
  "thinking-display-updates-2026-08-18",
  "thinking-token-count-2026-05-13",
  "token-counting-2024-11-01",
]);

const MAX_REASON_LENGTH = 200;

// The start of a text the session chose, as a copy: a slice would keep all of it in memory.
export const shortCopy = (text) =>
  Buffer.from(text.slice(0, MAX_REASON_LENGTH)).toString();

// `reason` names what was refused, for the client and for the evidence of the run.
export class RefusedRequest extends Error {
  constructor(reason, status = 400) {
    super(shortCopy(reason));
    this.status = status;
  }
}

function checkTool(tool) {
  if (!CLIENT_TOOLS.has(tool.type))
    throw new RefusedRequest(`tool ${tool.type}`);
}

function checkContent(content) {
  if (typeof content === "string") return;
  if (!Array.isArray(content))
    throw new RefusedRequest("content of no known form");
  for (const block of content) {
    const { type } = block;
    if (PLAIN_BLOCKS.has(type)) continue;
    if (type === "image" || type === "document") {
      const { source } = block;
      if (!INLINE_SOURCES.has(source.type))
        throw new RefusedRequest(`${type} from ${source.type}`);
      if (source.type === "content") checkContent(source.content);
    } else if (type === "tool_result" || type === "search_result") {
      if (block.content !== undefined) checkContent(block.content);
    } else if (type === "tool_addition" || type === "tool_removal") {
      if (block.tool.type === "tool_definition")
        checkTool(block.tool.definition);
      else if (block.tool.type !== "tool_reference")
        throw new RefusedRequest(`${type} of ${block.tool.type}`);
    } else throw new RefusedRequest(`block ${type}`);
  }
}

// Takes the body as the session sent it and returns the one to forward: written anew from what was
// checked, because the API might read a repeated key or broken text differently than this parser.
export function checkedBody(text) {
  try {
    const body = JSON.parse(text);
    if (!Array.isArray(body.messages)) throw new RefusedRequest("no messages");
    for (const field of Object.keys(body))
      if (!BODY_FIELDS.has(field)) throw new RefusedRequest(`field ${field}`);
    for (const message of body.messages) {
      for (const field of Object.keys(message))
        if (!MESSAGE_FIELDS.has(field))
          throw new RefusedRequest(`message field ${field}`);
      checkContent(message.content);
    }
    if (body.system !== undefined) checkContent(body.system);
    for (const tool of body.tools ?? []) checkTool(tool);
    return JSON.stringify(body);
  } catch (error) {
    if (error instanceof RefusedRequest) throw error;
    throw new RefusedRequest("malformed body"); // no JSON, a null for an object, nested too deep
  }
}

// The headers to forward, without a credential. Unknown beta values are left out and not refused:
// what they would switch on also needs a field or a type, and that is refused.
export function checkedHeaders(headers) {
  const checked = { "content-type": "application/json" };
  for (const name of FORWARDED_HEADERS)
    if (headers[name] !== undefined) checked[name] = headers[name];
  const betas = (headers["anthropic-beta"] ?? "")
    .split(",")
    .map((beta) => beta.trim())
    .filter((beta) => BETAS.has(beta));
  if (betas.length > 0) checked["anthropic-beta"] = betas.join(",");
  return checked;
}
