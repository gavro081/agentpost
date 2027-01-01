import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { home } from "../config.ts";
import { cliCommand, shellCommand } from "../self.ts";
import { startAgent } from "./process.ts";
import type { Adapter, RunRequest, RunResult } from "./adapter.ts";

// Markers of the session we may have been started from. Login and provider settings are kept.
const SESSION_MARKERS = /^(CLAUDECODE|CLAUDE_CODE_(?!OAUTH|USE_|SKIP_|API_KEY|CLIENT_).*|CLAUDE_(PROJECT|PLUGIN|SESSION|ENV|EFFORT|PID).*)$/;

function args(r: RunRequest): string[] {
  const [command, ...rest] = cliCommand("mcp");
  const settings = {
    hooks: {
      PreToolUse: [{
        matcher: "*",
        // Without onFailure, a guard that crashes or hangs would let file reads through.
        hooks: [{ type: "command", command: shellCommand("hook", "guard"), timeout: 60, onFailure: "block" }],
      }],
    },
  };
  return [
    "-p", ...(r.session ? ["--resume", r.session] : []), ...(r.prompt === undefined ? [] : [r.prompt]),
    "--output-format", "stream-json", "--verbose", "--model", r.model, "--max-turns", String(r.turns),
    "--append-system-prompt", r.system, "--tools", r.workspace ? "Read,Grep,Glob,Bash,Edit,Write" : "Read,Grep,Glob,Bash", ...(r.workspace ? ["--add-dir", r.workspace] : []), "--disable-slash-commands",
    "--setting-sources", "", "--settings", JSON.stringify(settings), "--permission-mode", "dontAsk",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { agentpost: { command, args: rest } } }),
    ...(r.mcpConfig ? [r.mcpConfig] : []),
  ];
}

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !SESSION_MARKERS.test(k)));
const usageOf = (u: any = {}) => ({
  input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0,
});

/** Runs Claude to its end, and passes on its output line by line. */
function start(args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; input?: string }, each: (line: string) => void): Promise<{ code: number | null; failure: string; errors: string }> {
  return new Promise((resolve) => {
    const { child } = startAgent("claude", args, o);
    let buffer = "", errors = "", failure = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      lines.forEach(each);
    });
    child.stderr.setEncoding("utf8").on("data", (d) => (errors = (errors + d).slice(-2000)));
    child.on("error", (e) => (failure = e.message));
    child.on("close", (code) => {
      if (buffer) each(buffer);
      resolve({ code, failure, errors: errors.trim() });
    });
  });
}

async function askModel(r: { system: string; prompt: string; model: string; signal: AbortSignal }) {
  const lines: string[] = [];
  const { code, failure, errors } = await start([
    "-p", r.prompt, "--system-prompt", r.system, "--model", r.model, "--output-format", "json", "--tools", "", "--max-turns", "1",
    "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--permission-mode", "dontAsk", "--no-session-persistence",
  ], { cwd: tmpdir(), env: cleanEnv(), signal: r.signal, input: "" }, (l) => lines.push(l));
  if (failure || code !== 0) throw new Error(failure || errors || `claude exited with code ${code}`);
  const result = JSON.parse(lines.join("\n"));
  const final = Array.isArray(result) ? result.findLast((e) => e.type === "result") : result;
  if (final.is_error) throw new Error(String(final.result));
  return { text: String(final.result ?? ""), usage: usageOf(final.usage) };
}

async function run(r: RunRequest, agentpostHome: string): Promise<RunResult> {
  let session: string | undefined, final: any, retryAt: number | undefined;
  const { code, failure, errors } = await start(args(r), { cwd: r.folder, env: { ...cleanEnv(), AGENTPOST_RUN: r.run, AGENTPOST_HOME: agentpostHome }, signal: r.signal }, (line) => {
    let e: any;
    try { e = JSON.parse(line); } catch { return; }
    session = e.session_id ?? session;
    if (e.type === "result") final = e;
    if (e.type === "rate_limit_event" && e.rate_limit_info?.status === "rejected") retryAt = (e.rate_limit_info.resetsAt ?? 0) * 1000;
  });
  const base = { usage: usageOf(final?.usage), ...(session && { session }) };
  if (final?.stop_reason === "tool_deferred") return { ...base, outcome: "paused", detail: "", pausedAt: final.deferred_tool_use?.id };
  const detail = failure || String(final?.result || final?.subtype || errors || `claude exited with code ${code}`);
  if (retryAt !== undefined && (final?.is_error || code !== 0)) return { ...base, outcome: "limit", detail, retryAt };
  return { ...base, outcome: final && !final.is_error && !failure ? "done" : "error", detail };
}

export const claude: Adapter = {
  name: "claude",
  defaultModel: "haiku",
  version: async () => (await promisify(execFile)("claude", ["--version"], { timeout: 15_000 })).stdout.trim(),
  run: (r) => run(r, home()),
  ask: askModel,
  runWithBrokenGuard: (r) => run(r, "/nonexistent/agentpost"),
};
