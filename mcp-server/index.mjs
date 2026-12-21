import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { HISTORY_DEFAULT, HISTORY_MAX, openResearchStore } from "./store.mjs";
const context = JSON.parse(readFileSync(process.argv[2], "utf8"));
const store = openResearchStore(process.env.DAWN_DATABASE_URL, context);
const text = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
serveStdio(() => {
  const server = new McpServer({ name: "dawn", version: "1.0.0" });
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool("candidates", { description: "Frozen candidates, the policy that chose them, research settings and budget.", inputSchema: z.object({}).strict(), annotations }, () => text(store.candidates()));
  server.registerTool("history", { description: "Recent daily bars for a surviving candidate only, oldest first, as parallel arrays (dates in ET, prices in dollars).", inputSchema: z.object({ symbol: z.string(), limit: z.number().int().min(1).max(HISTORY_MAX).default(HISTORY_DEFAULT) }).strict(), annotations }, ({ symbol, limit }) => text(store.history(symbol, limit)));
  server.registerTool("performance", { description: "Previously scored picks for a surviving candidate.", inputSchema: z.object({ symbol: z.string() }).strict(), annotations }, ({ symbol }) => text(store.performance(symbol)));
  server.registerTool("portfolio", { description: "Stored positions without account identifiers.", inputSchema: z.object({}).strict(), annotations }, () => text(store.portfolio()));
  return server;
}, { onerror: () => process.stderr.write("Dawn MCP request failed.\n") });
process.on("exit", () => store.close());
