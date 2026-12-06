#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { failureResult, MacuseSession } from "../lib/macuse-session.mjs";
import { tools } from "../lib/tools.mjs";
import { VERSION } from "./macuse-utils.mjs";

// Keep small clipboard reads inline for clients that only consume content.
const INLINE_CLIPBOARD_BYTES = 1024 * 1024;

/** @param {import("../lib/macuse-session.mjs").MacuseResult} result */
function mcpContent({ content, structuredContent }) {
  if (structuredContent.clipboardData === undefined) {
    return content;
  }
  return content.map((part) => {
    // The session puts clipboard data in a dedicated JSON block, outside the evidence footer.
    if (
      part.type === "text" &&
      part.text.startsWith('{"clipboardData":') &&
      Buffer.byteLength(part.text) > INLINE_CLIPBOARD_BYTES
    ) {
      return {
        type: "text",
        text: "Clipboard data is available in structuredContent.clipboardData.",
      };
    }
    return part;
  });
}

const session = new MacuseSession({ cwd: process.env.MACUSE_CWD ?? process.cwd() });
// The low-level Server publishes the shared JSON Schemas, including action unions.
// oxlint-disable-next-line typescript/no-deprecated -- QX-002: SDK reserves Server for low-level operations.
const server = new Server({ name: "macuse", version: VERSION }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(({ exposure: _exposure, ...spec }) => spec),
}));
server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
  const { name, arguments: args } = request.params;
  const result = await session
    .callTool(name, args, { signal })
    .catch((/** @type {unknown} */ error) =>
      failureResult(
        name,
        `macuse failed: ${
          error instanceof Error ? error.message : String(error)
        }. Inspect application state; do not automatically replay an action.`,
        "unknown",
      ),
    );
  const { isError, details, structuredContent } = result;
  // The screenshot bytes travel once in content so the reply can fit the SDK's stdio buffer.
  return { content: mcpContent(result), isError, structuredContent, _meta: details };
});
const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
/** @type {Promise<void> | undefined} */
let stopping;

async function stop() {
  try {
    await server.close();
  } finally {
    try {
      await session.stop();
    } finally {
      process.stdin.off("end", shutdown);
      process.stdin.off("close", shutdown);
      for (const signal of signals) {
        process.off(signal, shutdown);
      }
    }
  }
}

function shutdown() {
  // Assign the shared promise before server.close() can call onclose again.
  stopping ??= Promise.resolve()
    .then(stop)
    .catch((/** @type {unknown} */ error) => {
      process.stderr.write(`macuse shutdown failed: ${String(error)}\n`);
      process.exitCode = 1;
    });
}

// oxlint-disable-next-line unicorn/prefer-add-event-listener -- QX-003: SDK Protocol exposes a callback property.
server.onclose = () => {
  shutdown();
};
for (const signal of signals) {
  process.on(signal, shutdown);
}
// StdioServerTransport does not turn stdin EOF into a transport close.
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
try {
  await server.connect(new StdioServerTransport());
} catch (error) {
  shutdown();
  await stopping;
  throw error;
}
