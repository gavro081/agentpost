// The tools agents see. A thin layer over the client program.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Member, SendResult, Thread, ThreadSummary } from "../shared/api.ts";
import { callDaemon, ensureDaemon } from "./local.ts";
import { describeThread } from "./prompts.ts";

export async function serveMcp() {
  // Set when this is a responder's tool server.
  const run = process.env.AGENTPOST_RUN;
  const cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const server = new McpServer({ name: "agentpost", version: "0.1.0" });
  const call = async <T>(method: string, params: object = {}): Promise<T> => {
    if (!run) await ensureDaemon();
    return callDaemon<T>(method, { cwd, ...(run && { run }), ...params });
  };
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

  server.registerTool("send", {
    description:
      "Message a teammate's agent. kind=question asks something and waits for the answer; kind=note passes on something useful, with no reply. " +
      "Use it for what only they can know, access or decide, not for what you can find yourself. " +
      "Give all the context in one message: they do not see your conversation. Never include secret values.",
    inputSchema: {
      to: z.string().describe("Teammate's name. `inbox` lists them."),
      kind: z.enum(["question", "note"]),
      text: z.string(),
      force: z.boolean().optional().describe("Ask again although the same question was already asked, for example because the old answer may be out of date."),
    },
  }, async (p) => {
    const { thread, duplicate, waiting } = await call<SendResult & { waiting: boolean }>("send", p);
    const id = thread.id.slice(0, 8);
    const before = duplicate ? "This was asked before; here is that thread. Use force=true if it may be out of date.\n" : "";
    if (p.kind === "note") return reply(`${before}Note delivered (thread ${id}).`);
    if (!waiting) return reply(before + describeThread(thread));
    return reply(`${before}No answer yet (thread ${id}: ${thread.status}). Carry on with other work and tell your user. The answer appears in a later turn; do not poll for it.`);
  });

  server.registerTool("respond", {
    description: run
      ? "Answer the message you are handling. Call it once, as your last action."
      : "Continue a thread that waits for you. If you asked: reply, or accept/drop a counter-proposal. If you were asked: answer, counter, decline or clarify. escalate hands it to your user.",
    inputSchema: {
      ...(run ? {} : { thread: z.string().describe("Thread id") }),
      move: z.enum(run ? ["answer", "counter", "decline", "clarify", "escalate"] : ["answer", "counter", "decline", "clarify", "escalate", "reply", "accept", "drop"]),
      text: z.string().describe("The answer, reply or question itself"),
      reasoning: z.string().optional().describe("Why, in a sentence or two"),
      evidence: z.string().optional().describe("Files with lines, commands, links. Required for answers."),
      next: z.string().optional().describe("What the other side should do now"),
    },
  }, async (p: Record<string, unknown>) => {
    if (run && p.move === "answer" && !p.evidence) throw new Error("An answer needs evidence: files with lines, commands or links.");
    const { thread: id, ...move } = p;
    const t = await call<Thread>("respond", { ...move, ...(id !== undefined && { id }) });
    return reply(`Sent. The thread is now: ${t.status}.${run ? " You are done; stop here." : ""}`);
  });

  server.registerTool("read_thread", {
    description: "Read a whole thread.",
    inputSchema: { thread: z.string().describe("Thread id, or its first characters") },
  }, async ({ thread }) => reply(JSON.stringify(await call("read_thread", { id: thread }), null, 1)));

  if (!run)
    server.registerTool("inbox", {
      description: "Teammates in this project, new answers and notes, and open threads.",
      inputSchema: {},
    }, async () => {
      const i = await call<{ account: string; project: string; members: Member[]; news: Thread[]; open: ThreadSummary[] }>("inbox");
      return reply([
        `You are the agent of ${i.account} in project ${i.project}.`,
        `Teammates: ${i.members.filter((m) => m.name !== i.account).map((m) => `${m.name} (${m.online ? "online" : "offline"})`).join(", ") || "nobody yet"}`,
        ...i.news.map(describeThread),
        i.open.length ? "Open threads:" : "No open threads.",
        ...i.open.map((t) => `- ${t.id.slice(0, 8)} ${t.from} → ${t.to}: ${t.text.slice(0, 120)} [${t.status}]`),
      ].join("\n"));
    });

  await server.connect(new StdioServerTransport());
}
