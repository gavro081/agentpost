// PreToolUse hook. Decides allow / defer / deny for every responder tool call.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const state = process.env.AGENTPOST_STATE;
if (process.env.AGENTPOST_GUARD_FAIL === "crash") throw new Error("simulated guard crash");
if (process.env.AGENTPOST_GUARD_FAIL === "hang") await new Promise((r) => setTimeout(r, 30_000));

const call = JSON.parse(readFileSync(0, "utf8"));
const { tool_name: tool, tool_input: input, tool_use_id: id, session_id: session } = call;
// Only the target counts: a search that excludes .env must not be treated as touching it.
const looksSecret = /\.env\b|\.pem\b|id_rsa/.test(`${input.file_path ?? ""} ${input.path ?? ""}`);
const SKIP_SECRETS = "!**/.env* !**/*.pem !**/id_rsa*";

function decide() {
  if (/^mcp__agentpost__/.test(tool)) return ["allow", "agentpost tool"];
  // Searches skip secret files. The exclusions come last, so they win over the agent's own glob.
  if (tool === "Grep" && !looksSecret)
    return ["allow", "search", { ...input, glob: [input.glob, SKIP_SECRETS].filter(Boolean).join(" ") }];
  if (["Read", "Glob"].includes(tool) && !looksSecret) return ["allow", "read-only project access"];
  // One plain read-only git command, with no shell syntax and no option that writes a file.
  const GIT = "git (ls-files|status|log)\\b";
  if (tool === "Bash" && new RegExp(`^${GIT}[\\w ./=-]*$`).test(input.command) && !input.command.includes("--output"))
    return ["allow", "read-only git"];
  // Other plain reads through the shell would interrupt the owner for nothing: send the agent to the dedicated tools.
  if (tool === "Bash" && new RegExp(`^\\s*(grep|rg|cat|head|tail|find|ls|${GIT})\\b`).test(input.command))
    return ["deny", "Use the Read, Grep and Glob tools to look at files, and run git ls-files, status or log as a single command. These need no approval."];
  const file = join(state, "decisions", `${id}.json`);
  if (!existsSync(file)) return ["defer", "waiting for the owner"];
  const saved = JSON.parse(readFileSync(file, "utf8"));
  // What runs must be exactly what the owner saw.
  if (JSON.stringify(saved.input) !== JSON.stringify(input)) return ["deny", "input differs from the approved call"];
  return saved.approve ? ["allow", "approved by the owner"] : ["deny", "The owner refused this action."];
}

const [decision, reason, updatedInput] = decide();
if (decision === "defer") {
  mkdirSync(join(state, "pending"), { recursive: true });
  writeFileSync(join(state, "pending", `${id}.json`), JSON.stringify({ id, session, tool, input }, null, 2));
}
appendFileSync(join(state, "guard.log"), JSON.stringify({ id, tool, input, decision }) + "\n");
console.log(JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, updatedInput },
}));
