import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Starts an agent so that everything it started is stopped with it, also behind a wrapper script. Without `input` it gets no stdin at all. */
export function startAgent(command: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; input?: string }): { child: ChildProcessWithoutNullStreams; stop: () => void } {
  const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: true }) as ChildProcessWithoutNullStreams;
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {} // It has just ended.
  };
  let timers: NodeJS.Timeout[] = [];
  const stop = () => {
    if (timers.length) return;
    kill("SIGTERM");
    // The run ends even if something still holds on to the output.
    timers = [setTimeout(() => kill("SIGKILL"), 2000), setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 4000)];
  };
  o.signal.addEventListener("abort", stop, { once: true });
  if (o.signal.aborted) stop();
  child.on("close", () => {
    o.signal.removeEventListener("abort", stop);
    timers.forEach(clearTimeout);
  });
  if (o.input !== undefined) child.stdin.on("error", () => {}).end(o.input);
  return { child, stop };
}
