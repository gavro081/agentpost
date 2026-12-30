// The tools agents see. A thin layer over the client program.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Features, Member, SendResult, SharedName, Thread, ThreadSummary, WorkItem } from "../shared/api.ts";
import { callDaemon, ensureDaemon } from "./local.ts";
import type { FetchResult } from "./exchange.ts";
import { ON_ARRIVAL, ON_OVERLAP, describeSimilar, describeThread, describeWork } from "./prompts.ts";

export async function serveMcp() {
  // Set when this is a responder's tool server.
  const run = process.env.AGENTPOST_RUN;
  const cwd = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const server = new McpServer({ name: "agentpost", version: "0.1.0" });
  const call = async <T>(method: string, params: object = {}): Promise<T> => {
    if (!run) await ensureDaemon();
    return callDaemon<T>(method, { cwd, ...(run && { run }), ...params });
  };
  // Tools of features that are off are not loaded, which also saves tokens. If the project cannot be
  // reached now, everything loads and the hub refuses what is off.
  const features = run ? undefined : await call<Features | undefined>("features").catch(() => undefined);
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

  const files = z.array(z.string()).max(10).optional().describe("Paths of files to send along. For files that are not in git.");

  server.registerTool("send", {
    description:
      "Message a teammate's agent. kind=question asks something and waits for the answer; kind=request asks them to do something, which may need their approval; kind=note passes on something useful, with no reply. " +
      "Use it for what only they can know, access or decide, not for what you can find yourself. " +
      "Give all the context in one message: they do not see your conversation. Never include secret values.",
    inputSchema: {
      to: z.string().optional().describe("Teammate's name, or something they offer to help with, such as 'staging infra'. `inbox` lists both."),
      kind: z.enum(["question", "request", "note"]),
      work: z.number().optional().describe("Number of a work item this is about. Goes to its owner, so `to` is not needed."),
      text: z.string(),
      action: z.object({ name: z.string(), params: z.record(z.string(), z.string()).optional() }).optional()
        .describe("With kind=request: run one of the teammate's named actions, listed by `inbox`. Fast, and needs no approval."),
      files,
      force: z.boolean().optional().describe("Ask again although the same question was already asked, for example because the old answer may be out of date."),
    },
  }, async (p) => {
    const result = await call<(SendResult & { waiting: boolean }) | { similar: Thread[] }>("send", p);
    if ("similar" in result) return reply(describeSimilar(result.similar, Date.now()));
    const { thread, duplicate, waiting } = result;
    const id = thread.id.slice(0, 8);
    const before = duplicate ? "This was asked before; here is that thread. Use force=true if it may be out of date.\n" : "";
    if (p.kind === "note") return reply(duplicate ? `Not sent again: this person already got the same note (thread ${id}).` : `Note delivered (thread ${id}).`);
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
      files,
    },
  }, async (p: Record<string, unknown>) => {
    if (run && p.move === "answer" && !p.evidence) throw new Error("An answer needs evidence: files with lines, commands or links.");
    const { thread: id, ...move } = p;
    const t = await call<Thread>("respond", { ...move, ...(id !== undefined && { id }) });
    return reply(`Sent. The thread is now: ${t.status}.${run ? " You are done; stop here." : ""}`);
  });

  server.registerTool("read_thread", {
    description: run ? "Read a whole thread." : "Read a whole thread, or search what was answered before in this project.",
    inputSchema: {
      thread: z.string().optional().describe("Thread id, or its first characters"),
      ...(run ? {} : { search: z.string().optional().describe("Words to look for in answered threads") }),
    },
  }, async (p: { thread?: string; search?: string }) => {
    if (!p.search || run) return reply(JSON.stringify(await call("read_thread", { id: p.thread }), null, 1));
    const found = await call<Thread[]>("search", { text: p.search });
    return reply(found.length ? found.map(describeThread).join("\n\n") : "Nothing found.");
  });

  if (!run && features?.files !== false)
    server.registerTool("get_file", {
      description:
        "Get a file that is not in git, such as a local config, from a teammate's machine. Without `path` it lists the files teammates share. " +
        "If you only know roughly what you need, send a question instead.",
      inputSchema: {
        from: z.string().optional().describe("Teammate's name"),
        path: z.string().optional().describe("Path as listed"),
        search: z.string().optional().describe("Words to look for in the list"),
        reason: z.string().optional().describe("Why you need it. Shown if the owner has to approve."),
      },
    }, async (p) => {
      const r = await call<{ names: SharedName[] } | FetchResult>("get_file", p);
      if ("names" in r) {
        const lines = r.names.slice(0, 200).map((n) => `${n.owner}: ${n.path} (${n.size} bytes${n.ask ? ", needs their OK" : ""})`);
        return reply(lines.length ? `${lines.join("\n")}${r.names.length > 200 ? `\n${r.names.length - 200} more; narrow it down with search` : ""}` : "No shared files found.");
      }
      if (r.local) return reply(`Saved at ${r.local}. ${ON_ARRIVAL}`);
      if (r.state === "refused" || r.state === "expired") return reply(`Not sent: ${r.reason || r.state}`);
      return reply(`${r.state === "asking" ? `${p.from} has to approve this first.` : `Waiting for ${p.from}'s machine.`} Carry on; you are told in a later turn when it arrives.`);
    });

  if (!run && features?.board !== false) {
    const describe = {
      approach: z.string().optional().describe("How, in a sentence or two"),
      areas: z.array(z.string()).optional().describe("Parts of the code you expect to touch"),
    };
    server.registerTool("start_work", {
      description: "Call this before you start changing code for a new task. Puts it on the team's work board and shows what teammates already have in progress in this repo.",
      inputSchema: { goal: z.string().describe("One line: what will be different when it is done"), ...describe, branch: z.string().optional().describe("If it differs from the current branch") },
    }, async (p) => {
      const { item, others } = await call<{ item: WorkItem; others: WorkItem[] }>("start_work", p);
      return reply(`On the board as #${item.id}, branch ${item.branch}. Set status to done with update_work when it is merged or dropped.\n${
        others.length ? `\nIn progress by teammates in this repo:\n${others.map(describeWork).join("\n")}\n\n${ON_OVERLAP}` : "Nobody else has work in progress in this repo."}`);
    });
    server.registerTool("update_work", {
      description: "Change your work item: for example when the goal changed, a merge request was opened, or it is done.",
      inputSchema: {
        id: z.number().optional().describe("Leave out for the current branch"),
        goal: z.string().optional(), ...describe, status: z.enum(["active", "done"]).optional(), link: z.string().optional().describe("Merge request address"),
      },
    }, async (p) => reply(`Updated.\n${describeWork(await call<WorkItem>("update_work", p))}`));
    server.registerTool("list_work", {
      description: "What everyone in this project has in progress.",
      inputSchema: {},
    }, async () => {
      const items = await call<WorkItem[]>("list_work");
      return reply(items.length ? items.map(describeWork).join("\n") : "Nothing is in progress.");
    });
  }

  if (!run)
    server.registerTool("inbox", {
      description: "Teammates in this project, new answers and notes, and open threads.",
      inputSchema: {},
    }, async () => {
      const i = await call<{ account: string; project: string; members: Member[]; news: Thread[]; open: ThreadSummary[]; files: string[] }>("inbox");
      return reply([
        `You are the agent of ${i.account} in project ${i.project}.`,
        "Teammates:",
        ...i.members.filter((m) => m.name !== i.account).flatMap((m) => [
          `- ${m.name} (${m.online ? "online" : "offline"})${m.helps.length ? `, can help with: ${m.helps.join(", ")}` : ""}`,
          ...m.actions.map((a) => `    action ${a.name}(${Object.entries(a.parameters).map(([k, v]) => `${k}: ${v}`).join("; ")}) ${a.description}`),
        ]),
        ...i.news.map(describeThread), ...i.files,
        i.open.length ? "Open threads:" : "No open threads.",
        ...i.open.map((t) => `- ${t.id.slice(0, 8)} ${t.from} → ${t.to}: ${t.text.slice(0, 120)} [${t.status}]`),
      ].join("\n"));
    });

  await server.connect(new StdioServerTransport());
}
