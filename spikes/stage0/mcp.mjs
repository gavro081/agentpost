// Minimal stdio MCP server. ROLE=sender exposes `send`, ROLE=responder exposes `respond`.
import { createInterface } from "node:readline";

const { ROLE, HUB, THREAD, WAIT_MS = "60000" } = process.env;
const str = { type: "string" };
const tools = {
  sender: {
    name: "send",
    description: "Ask a teammate's agent a question or request. Waits for the answer for a while.",
    inputSchema: { type: "object", properties: { to: str, text: str }, required: ["to", "text"] },
    path: "/send",
  },
  responder: {
    name: "respond",
    description: "Send the final answer for the thread you are handling. Call exactly once, last.",
    inputSchema: {
      type: "object",
      properties: { move: { enum: ["answer", "decline", "escalate"] }, text: str, evidence: str },
      required: ["move", "text", "evidence"],
    },
    path: "/respond",
  },
};
const tool = tools[ROLE];

async function handle({ method, params }) {
  if (method === "initialize")
    return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "agentpost", version: "0" } };
  if (method === "tools/list") return { tools: [{ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }] };
  if (method === "tools/call") {
    const res = await fetch(HUB + tool.path, {
      method: "POST",
      body: JSON.stringify({ ...params.arguments, thread: THREAD, waitMs: Number(WAIT_MS) }),
    });
    return { content: [{ type: "text", text: await res.text() }] };
  }
  return {};
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const out = { jsonrpc: "2.0", id: msg.id };
  try { out.result = await handle(msg); } catch (e) { out.error = { code: -32000, message: String(e) }; }
  process.stdout.write(JSON.stringify(out) + "\n");
});
