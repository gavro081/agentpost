import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { home } from "../config.ts";
import { cliCommand } from "../self.ts";
import { startAgent } from "./process.ts";
import type { Adapter, RunRequest, RunResult } from "./adapter.ts";

const MODEL = "gpt-6-luna";
/** Runs the model's calls to our tools. It has no access to files or the network itself. */
const KEEP = new Set(["code_mode_host"]);

const version = async () => (await promisify(execFile)("codex", ["--version"], { timeout: 15_000 })).stdout.trim();

/** Everything Codex can do by itself, also what later versions add, is switched off. */
let known: { version: string; off: string[] } | undefined;
async function switchedOff(): Promise<string[]> {
  const v = await version();
  if (known?.version === v) return known.off;
  const { stdout } = await promisify(execFile)("codex", ["features", "list"], { timeout: 15_000 });
  const rows = stdout.trim().split("\n").map((l) => l.trim().split(/\s{2,}/));
  // Without this list we would not know what is on.
  if (!rows.some(([name, , on]) => name === "shell_tool" && (on === "true" || on === "false"))) throw new Error("Could not read the list of features of codex.");
  // All of them: the list follows the owner's settings, and a run does not.
  const off = rows.map(([name]) => name!).filter((name) => !KEEP.has(name));
  known = { version: v, off };
  return off;
}

const set = (key: string, value: unknown) => ["-c", `${key}=${JSON.stringify(value)}`];
async function common(model: string, system: string): Promise<string[]> {
  return [
    "--json", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "--model", model,
    ...set("approval_policy", "never"), ...set("web_search", "disabled"), ...set("agents.enabled", false), ...set("project_doc_max_bytes", 0),
    ...set("developer_instructions", system), ...(await switchedOff()).flatMap((f) => ["--disable", f]),
  ];
}

// Markers of a session we may have been started from. Login settings are kept.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CODEX_(?!HOME$|API_KEY$|ACCESS_TOKEN$|CA_)/.test(k)));

interface Output {
  session?: string;
  text: string[];
  problem: string;
  usage: RunResult["usage"];
}
function codex(args: string[], prompt: string, cwd: string, signal: AbortSignal): Promise<Output> {
  return new Promise((resolve) => {
    const { child } = startAgent("codex", args, { cwd, env: cleanEnv(), signal, input: prompt });
    const out: Output = { text: [], problem: "", usage: { input: 0, cached: 0, output: 0 } };
    let buffer = "", errors = "", finished = false;
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        let e: any;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "thread.started") out.session = e.thread_id;
        if (e.type === "item.completed" && e.item?.type === "agent_message") out.text.push(String(e.item.text));
        if (e.type === "error") out.problem = String(e.message);
        if (e.type === "turn.failed") out.problem = String(e.error?.message ?? "the turn failed");
        if (e.type === "turn.completed") {
          finished = true;
          const cached = e.usage?.cached_input_tokens ?? 0;
          out.usage = { input: (e.usage?.input_tokens ?? 0) - cached, cached, output: e.usage?.output_tokens ?? 0 };
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (d) => (errors = (errors + d).slice(-2000)));
    child.on("error", (e) => (out.problem = e.message));
    child.on("close", (code) => {
      // Passing problems, such as a retried connection, are reported as errors too.
      if (finished) out.problem = "";
      else out.problem ||= errors.trim() || `codex exited with code ${code}`;
      resolve(out);
    });
  });
}

async function run(r: RunRequest, agentpostHome: string): Promise<RunResult> {
  const [command, ...args] = cliCommand("mcp");
  const out = await codex([
    "exec", ...(await common(r.model, r.system)),
    ...set("mcp_servers.agentpost.command", command), ...set("mcp_servers.agentpost.args", args), ...set("mcp_servers.agentpost.required", true),
    ...set("mcp_servers.agentpost.default_tools_approval_mode", "approve"), ...set("mcp_servers.agentpost.tool_timeout_sec", 300),
    ...set("mcp_servers.agentpost.env.AGENTPOST_RUN", r.run), ...set("mcp_servers.agentpost.env.AGENTPOST_HOME", agentpostHome),
    ...set("mcp_servers.agentpost.env.AGENTPOST_TOOLS", r.workspace ? "write" : "read"),
    ...(r.session ? ["resume", r.session, "-"] : ["-"]),
  ], r.prompt ?? "Continue.", r.folder, r.signal);
  const limit = /usage limit|rate limit|quota/i.test(out.problem);
  return {
    outcome: !out.problem ? "done" : limit ? "limit" : "error", detail: out.problem || out.text.join("\n"), usage: out.usage,
    ...(out.session && { session: out.session }),
  };
}

export const codexAdapter: Adapter = {
  name: "codex",
  defaultModel: MODEL,
  ownTools: true,
  version,
  run: (r) => run(r, home()),
  runWithBrokenGuard: (r) => run(r, "/nonexistent/agentpost"),
  ask: async (r) => {
    const out = await codex(["exec", ...(await common(r.model, r.system)), "--ephemeral", "-"], r.prompt, tmpdir(), r.signal);
    if (out.problem) throw new Error(out.problem);
    return { text: out.text.at(-1) ?? "", usage: out.usage };
  },
};
