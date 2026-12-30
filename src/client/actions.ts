// Named actions: commands the owner has defined for teammates. No agent, no shell and no approval.
import { spawn } from "node:child_process";
import type { Action } from "./config.ts";
import { findSecret } from "./secrets.ts";

const MAX_OUTPUT = 6000;

/** The exact words to run, or an error that tells the sender what is wrong. */
export function buildCommand(action: Action, params: Record<string, string>): string[] {
  for (const name of Object.keys(params)) if (!Object.hasOwn(action.parameters, name)) throw new Error(`There is no parameter "${name}".`);
  for (const [name, allowed] of Object.entries(action.parameters)) {
    const value = params[name];
    if (value === undefined) throw new Error(`The parameter "${name}" is missing.`);
    const ok = typeof allowed === "string" ? new RegExp(`^(?:${allowed})$`).test(value) : allowed.includes(value);
    // A value may never turn into an option, or contain characters that end a line in a log or script.
    if (!ok || (typeof allowed === "string" && (value.startsWith("-") || /[\0-\x1f\x7f]/.test(value))))
      throw new Error(`"${value}" is not allowed for "${name}". Allowed: ${describeParameter(allowed)}.`);
  }
  return action.command.map((word) => word.replace(/\{(\w+)\}/g, (_, name: string) => params[name]!));
}
export const describeParameter = (p: string | string[]) => (typeof p === "string" ? `text matching ${p}` : p.join(", "));

export function runAction(command: string[], cwd: string, seconds: number, signal: AbortSignal): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let late = false;
    // The whole group, because a script does not pass the signal on to what it started.
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {} // It has just ended.
    };
    const timer = setTimeout(() => { late = true; stop(); }, seconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    let output = "", cut = false, failure = "";
    const add = (d: string) => {
      output += d;
      // The end is usually what matters, for example in logs.
      if (output.length > MAX_OUTPUT * 2) [output, cut] = [output.slice(-MAX_OUTPUT), true];
    };
    child.stdout.setEncoding("utf8").on("data", add);
    child.stderr.setEncoding("utf8").on("data", add);
    // The message can contain words of the command, which are the owner's.
    child.on("error", (e) => (failure = `could not be run (${(e as NodeJS.ErrnoException).code ?? "stopped"})`));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      const long = cut || output.length > MAX_OUTPUT;
      const end = failure || (late ? `stopped after ${seconds} seconds` : code === 0 ? "" : `exit code ${code}`);
      const secret = findSecret(output);
      const text = secret ? `(The output is hidden, because it seems to contain ${secret}.)` : `${long ? "(earlier output left out)\n" : ""}${output.slice(-MAX_OUTPUT).trim() || "(no output)"}`;
      resolve({ ok: !end, output: end ? `${text}\n[${end}]` : text });
    });
  });
}
