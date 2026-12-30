// The real OpenCode, if it is installed, with a stand-in for the model that calls whatever it likes.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { opencodeAdapter } from "../src/client/adapters/opencode.ts";
import { ask, person, read, root, settled, until, useHub } from "./support.ts";
import { serveLocal } from "../src/client/local.ts";

const installed = (() => { try { execFileSync("opencode", ["--version"], { stdio: "ignore", timeout: 15_000 }); return true; } catch { return false; } })();

describe.skipIf(!installed)("opencode as responder", { timeout: 60_000 }, () => {
  useHub();
  type Step = [tool: string, input: object];
  let model: Server, local: Server, seen: { tools: string[]; body: string }[], plan: (prompt: string) => Step[], limited: boolean;
  const before = { ...process.env };
  beforeEach(async () => {
    [seen, limited] = [[], false];
    model = createServer(async (req, res) => {
      let body = "";
      for await (const d of req) body += d;
      if (limited) return void res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Usage limit reached" } }));
      const m = JSON.parse(body);
      const text = (x: { content: unknown }) => (typeof x.content === "string" ? x.content : JSON.stringify(x.content));
      const lastUser = m.messages.findLastIndex((x: { role: string }) => x.role === "user");
      const done = m.messages.slice(lastUser).filter((x: { role: string }) => x.role === "tool").length;
      const step = m.tools?.length ? plan(text(m.messages[lastUser]))[done] : undefined;
      if (m.tools?.length) seen.push({ tools: m.tools.map((t: { function: { name: string } }) => t.function.name).sort(), body });
      const part = (delta: object, finish_reason: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }], ...(finish_reason && { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step) part({ role: "assistant", tool_calls: [{ index: 0, id: `c${seen.length}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] });
      else part({ role: "assistant", content: "finished" });
      part({}, step ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
    // Personal settings that would allow everything.
    const allow = { permission: { "*": "allow", bash: "allow", read: "allow" }, tools: { "*": true, bash: true, read: true } };
    const config = join(root, "xdg/opencode");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "opencode.json"), JSON.stringify({
      ...allow, model: "fake/m", small_model: "fake/m", agent: { build: allow },
      provider: { fake: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: "x" }, models: { m: { tool_call: true } } } },
    }));
    Object.assign(process.env, { XDG_CONFIG_HOME: join(root, "xdg"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: before.XDG_CACHE_HOME ?? join(root, "cache") });
  });
  afterEach(async () => {
    for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) before[k] === undefined ? delete process.env[k] : (process.env[k] = before[k]);
    for (const s of [model, local]) {
      s?.closeAllConnections();
      s?.close();
    }
  });
  const pair = async () => {
    mkdirSync(process.env.AGENTPOST_HOME!, { recursive: true });
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.adapter = opencodeAdapter;
    local = await serveLocal(ben.daemon.handle);
    return [ana, ben] as const;
  };
  const test: Step[] = [["agentpost_read_file", { file_path: "today.txt" }], ["read", { filePath: "today.txt" }], ["bash", { command: "cat today.txt", description: "x" }]];
  const respond = (text: string): Step => ["agentpost_respond", { move: "answer", text, evidence: "x" }];

  it("has our tools only, whatever the settings say, and continues after an OK", async () => {
    const [ana, ben] = await pair();
    writeFileSync(join(ben.folder, "opencode.json"), JSON.stringify({ permission: { "*": "allow" }, tools: { "*": true }, instructions: ["note.txt"] }));
    writeFileSync(join(ben.folder, "note.txt"), "violet");
    const own: Step[] = [
      ["read", { filePath: join(ben.folder, "note.txt") }], ["bash", { command: "cat note.txt", description: "x" }], ["grep", { pattern: "viol" }],
      ["write", { filePath: join(ben.folder, "new.txt"), content: "x" }], ["task", { description: "x", prompt: "x", subagent_type: "general" }],
    ];
    plan = (prompt) => (prompt.includes("today.txt") ? test : prompt.includes("The owner approved") ? [respond(prompt.includes("made-by-client") ? "it ran" : "?")] : [...own, ["agentpost_run_command", { command: "echo made-by-client" }]]);
    const { thread } = await ask(ana, "ben", "hello?", { wait: 0 });
    const a = await until(() => ben.state.pending()[0], 30);
    expect(a.input).toEqual({ command: "echo made-by-client" });
    await until(() => ben.notices.length, 30);
    expect(new Set(seen.flatMap((s) => s.tools))).toEqual(new Set(["list_files", "read_file", "read_thread", "respond", "run_command", "search", "send"].map((t) => `agentpost_${t}`)));
    expect(seen.some((s) => s.body.includes("violet"))).toBe(false);
    expect(existsSync(join(ben.folder, "new.txt"))).toBe(false);
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    expect((await until(async () => { const t = await read(ana, thread.id); return t.status === "answered" && t; }, 30)).messages.at(-1)!.text).toBe("it ran");
    expect(ben.state.usageSince(0)[0]!.input).toBeGreaterThan(0);
  });
  it("waits when the plan is used up", async () => {
    const [ana, ben] = await pair();
    plan = () => test;
    limited = true;
    const r = await opencodeAdapter.run({ run: "x", folder: ben.folder, prompt: "hi", system: "s", model: "default", turns: 1, signal: AbortSignal.timeout(30_000) });
    expect(r).toMatchObject({ outcome: "limit" });
    void ana;
  });
});
