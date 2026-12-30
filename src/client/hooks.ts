import type { GuardAnswer } from "./daemon.ts";
import { callDaemon } from "./local.ts";

async function stdin(): Promise<any> {
  let text = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  return JSON.parse(text);
}

export async function runHook(name: string | undefined) {
  if (name === "guard") {
    // Any failure here must end in a refusal: exit code 2 blocks the call.
    try {
      const h = await stdin();
      const a = await callDaemon<GuardAnswer>(
        "guard", { run: process.env.AGENTPOST_RUN, call: h.tool_use_id, tool: h.tool_name, input: h.tool_input, transcript: h.transcript_path }, 50_000);
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse", permissionDecision: a.decision, permissionDecisionReason: a.reason,
          ...(a.updatedInput && { updatedInput: a.updatedInput }),
        },
      }));
    } catch (e) {
      console.error(`agentpost guard: ${(e as Error).message}`);
      process.exitCode = 2;
    }
    return;
  }
  if (name === "prompt") {
    // The owner's own session must never be held up or broken by agentpost.
    try {
      const h = await stdin();
      const context = await callDaemon<string>("next_turn", { cwd: h.cwd, session: h.session_id, prompt: String(h.prompt ?? "") }, 3000);
      if (context) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } }));
    } catch {}
    return;
  }
  if (name === "edit") {
    try {
      const h = await stdin();
      const r = await callDaemon<{ hold: boolean; text: string } | undefined>("editing", { cwd: h.cwd }, 3000);
      // Without a decision the normal permission rules of the session apply.
      if (r) console.log(JSON.stringify({ hookSpecificOutput: {
        hookEventName: "PreToolUse", ...(r.hold ? { permissionDecision: "deny", permissionDecisionReason: r.text } : { additionalContext: r.text }) } }));
    } catch {}
    return;
  }
  console.error("Unknown hook.");
  process.exitCode = 2;
}
