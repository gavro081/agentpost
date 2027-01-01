// The Claude adapter with a stand-in for `claude`: a script behind a wrapper, as some installs have it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claude } from "../src/client/adapters/claude.ts";
import type { RunRequest } from "../src/client/adapters/adapter.ts";
import { until } from "./support.ts";

const { PATH } = process.env;
let dir: string;
const fake = (script: string) => {
  writeFileSync(join(dir, "bin/claude"), `#!/bin/bash\n${script}\n`);
  chmodSync(join(dir, "bin/claude"), 0o755);
};
/** Prints these events, as `--output-format stream-json` does. */
const prints = (...events: object[]) => events.map((e) => `cat <<'END'\n${JSON.stringify(e)}\nEND`).join("\n");
const request = (signal = new AbortController().signal): RunRequest => ({ run: "r1", folder: dir, prompt: "hi", system: "s", model: "haiku", turns: 3, signal });
const usage = { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentpost-claude-"));
  mkdirSync(join(dir, "bin"));
  process.env.PATH = `${join(dir, "bin")}:${PATH}`;
});
afterEach(() => {
  process.env.PATH = PATH;
  delete process.env.CLAUDECODE;
  rmSync(dir, { recursive: true, force: true });
});

it("reads the result, and cleans the environment", async () => {
  process.env.CLAUDECODE = "1";
  fake(`echo "$CLAUDECODE|$AGENTPOST_RUN|$(cat)" > seen\n${prints({ type: "system", session_id: "s1" }, { type: "result", session_id: "s1", result: "42", usage })}`);
  expect(await claude.run(request())).toEqual({ outcome: "done", session: "s1", detail: "42", usage: { input: 3, cached: 3, output: 4 } });
  expect(readFileSync(join(dir, "seen"), "utf8")).toBe("|r1|\n");
});
it("tells a pause, a limit and a failure apart", async () => {
  fake(prints({ type: "result", session_id: "s1", stop_reason: "tool_deferred", deferred_tool_use: { id: "c1" } }));
  expect(await claude.run(request())).toMatchObject({ outcome: "paused", session: "s1", pausedAt: "c1" });
  fake(`${prints({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 7 } }, { type: "result", is_error: true, result: "limit" })}\nexit 1`);
  expect(await claude.run(request())).toMatchObject({ outcome: "limit", retryAt: 7000, detail: "limit" });
  fake("echo 'not signed in' >&2; exit 1");
  expect(await claude.run(request())).toMatchObject({ outcome: "error", detail: "not signed in" });
});
it("asks a small model one question", async () => {
  fake(`cat; echo '${JSON.stringify([{ type: "system" }, { type: "result", result: "RUN", usage }])}'`);
  const ask = () => claude.ask!({ system: "s", prompt: "p", model: "haiku", signal: new AbortController().signal });
  expect(await ask()).toEqual({ text: "RUN", usage: { input: 3, cached: 3, output: 4 } });
  fake("echo broken >&2; exit 3");
  await expect(ask()).rejects.toThrow("broken");
});
it.each(["run", "ask"] as const)("stops everything behind a wrapper when it is cancelled: %s", async (method) => {
  const stop = new AbortController();
  // The child ignores the signal and holds on to the output.
  fake(`bash -c "trap '' TERM; echo \\$\\$ > ${dir}/child; sleep 30; sleep 30"; true`);
  const ended = method === "run" ? claude.run(request(stop.signal)) : claude.ask!({ system: "s", prompt: "p", model: "haiku", signal: stop.signal }).catch(() => ({ outcome: "error" }));
  const child = Number(await until(() => existsSync(join(dir, "child")) && readFileSync(join(dir, "child"), "utf8").trim()));
  const started = Date.now();
  stop.abort();
  expect(await ended).toMatchObject({ outcome: "error" });
  expect(Date.now() - started).toBeLessThan(4500);
  await until(() => { try { return !process.kill(child, 0); } catch { return true; } });
}, 15_000);
