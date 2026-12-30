import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { home } from "../config.ts";
import { cliCommand } from "../self.ts";
import type { Adapter, RunRequest, RunResult } from "./adapter.ts";

/** Whatever model the owner has set up in OpenCode. */
const DEFAULT = "default";
const NAME = "agentpost-responder";
const LIMIT = /usage limit|rate.?limit|quota|too many requests|insufficient (credit|balance)/i;
/** OpenCode tries again without end, for example when a plan is used up. */
const MAX_ERRORS = 5;

function config(system: string, mcp?: object): string {
  // The agent's own rules win over anything in the owner's settings, which are loaded for the login and the model.
  const only = { tools: { "*": false, ...(mcp && { "agentpost_*": true }) }, permission: { "*": "deny", ...(mcp && { "agentpost_*": "allow" }) } };
  return JSON.stringify({
    ...only, share: "disabled", autoupdate: false, snapshot: false, lsp: false, formatter: false, instructions: [],
    agent: { [NAME]: { mode: "primary", description: "Answers teammates", prompt: system, ...only } },
    ...(mcp && { mcp: { agentpost: mcp } }),
  });
}

/** The first start of a version sets up its database, and fails if two do that at the same time. */
let ready: { version: string; done: Promise<unknown> } | undefined;
async function version(): Promise<string> {
  const exec = promisify(execFile);
  const v = (await exec("opencode", ["--version"], { timeout: 15_000 })).stdout.trim();
  if (ready?.version !== v)
    ready = { version: v, done: exec("opencode", ["session", "list", "--pure"], { cwd: tmpdir(), timeout: 60_000, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: "1" } }) };
  try {
    await ready.done;
  } catch (e) {
    ready = undefined;
    throw e;
  }
  return v;
}

interface Output {
  session?: string;
  text: string[];
  problem: string;
  limit: boolean;
  usage: RunResult["usage"];
}
function opencode(r: { model: string; session?: string; prompt: string; cwd: string; config: string; signal: AbortSignal }): Promise<Output> {
  return new Promise((resolve) => {
    const args = ["run", "--pure", "--print-logs", "--log-level", "ERROR", "--format", "json", "--agent", NAME, ...(r.model === DEFAULT ? [] : ["--model", r.model]), ...(r.session ? ["--session", r.session] : [])];
    const child = spawn("opencode", args, {
      cwd: r.cwd, stdio: ["pipe", "pipe", "pipe"], signal: r.signal, killSignal: "SIGTERM",
      // The settings in a repo can put any file into the prompt.
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: r.config, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_PERMISSION: '{"*":"deny","agentpost_*":"allow"}' },
    });
    const out: Output = { text: [], problem: "", limit: false, usage: { input: 0, cached: 0, output: 0 } };
    let failed = 0, last = "";
    child.stdin.on("error", () => {}).end(r.prompt);
    lines(child.stdout, (line) => {
      let e: any;
      try { e = JSON.parse(line); } catch { return; }
      out.session = e.sessionID ?? out.session;
      if (e.type === "text") out.text.push(String(e.part?.text ?? ""));
      if (e.type === "error") out.problem = String(e.error?.data?.message ?? e.error?.name ?? "failed");
      if (e.type === "step_finish") {
        const t = e.part?.tokens ?? {};
        out.usage.input += t.input ?? 0;
        out.usage.cached += t.cache?.read ?? 0;
        out.usage.output += (t.output ?? 0) + (t.reasoning ?? 0);
      }
    });
    lines(child.stderr, (line) => {
      if (!line.trim()) return;
      last = line.slice(0, 1000);
      if (!line.includes("stream error")) return;
      out.limit ||= LIMIT.test(line);
      if (!out.limit && ++failed < MAX_ERRORS) return;
      out.problem = /error(?:\.error)?="([^"]*)/.exec(line)?.[1] ?? last;
      child.kill("SIGTERM");
    });
    child.on("error", (e) => (out.problem ||= e.message));
    child.on("close", (code) => {
      if (code !== 0 || out.problem) out.problem ||= last || `opencode exited with code ${code}`;
      resolve(out);
    });
  });
}
function lines(stream: NodeJS.ReadableStream, each: (line: string) => void) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop()!;
    parts.forEach(each);
  });
}

async function run(r: RunRequest, agentpostHome: string): Promise<RunResult> {
  const mcp = {
    type: "local", command: cliCommand("mcp"), enabled: true, timeout: 300_000,
    environment: { AGENTPOST_RUN: r.run, AGENTPOST_HOME: agentpostHome, AGENTPOST_TOOLS: r.workspace ? "write" : "read" },
  };
  const out = await opencode({
    model: r.model, prompt: r.prompt ?? "Continue.", cwd: r.folder, config: config(r.system, mcp), signal: r.signal, ...(r.session && { session: r.session }),
  });
  return {
    outcome: out.limit ? "limit" : out.problem ? "error" : "done", detail: out.problem || out.text.join("\n"), usage: out.usage,
    ...(out.session && { session: out.session }),
  };
}

export const opencodeAdapter: Adapter = {
  name: "opencode",
  defaultModel: DEFAULT,
  ownTools: true,
  version,
  run: (r) => run(r, home()),
  runWithBrokenGuard: (r) => run(r, "/nonexistent/agentpost"),
  ask: async (r) => {
    const out = await opencode({ model: r.model, prompt: r.prompt, cwd: tmpdir(), config: config(r.system), signal: r.signal });
    if (out.problem) throw new Error(out.problem);
    return { text: out.text.at(-1) ?? "", usage: out.usage };
  },
};
