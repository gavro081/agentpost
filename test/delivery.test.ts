// What happens to an answer when the one who waits for it goes away.
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, expect, it } from "vitest";
import { paths } from "../src/client/config.ts";
import { callDaemon, serveLocal, type Handler } from "../src/client/local.ts";
import { ask, person, read, settled, until, useHub, type Person } from "./support.ts";

useHub();
let local: Server | undefined;
afterEach(() => {
  local?.closeAllConnections();
  local?.close();
  local = undefined;
});

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};
/** Ben answers only once the returned function is called. */
const slow = (ben: Person) => {
  const { opened, open } = gate();
  const answer = ben.script;
  ben.script = async (r, d) => { await opened; return answer(r, d); };
  return open;
};
const turn = (p: Person) => p.daemon.handle("next_turn", { cwd: p.folder, session: "x", prompt: "hi" }) as Promise<string>;
const question = (p: Person, text: string) => ({ cwd: p.folder, to: "ben", kind: "question", text, wait: 10 });
const answers = (p: Person) => p.notices.filter((n) => n.startsWith("ben: answered"));
const sent = (p: Person, text: string) => until(async () => (await p.hub.threads("shop")).find((t) => t.text === text));
const waiting = (p: Person, id: string) => (p.daemon as any).waiters.get(id)?.size ?? 0;
/** A caller that can hang up at any moment. */
const caller = (method: string, params: object): Socket => {
  const body = JSON.stringify({ method, params });
  const socket = connect(paths().socket, () => socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
  return socket.on("error", () => {});
};
/** The whole call is carried out, but its reply reaches nobody. */
const lost = async (p: Person, method: string, params = {}) => {
  const after: ((delivered: boolean) => void)[] = [];
  const result = await (p.daemon.handle as Handler)(method, { cwd: p.folder, ...params }, { gone: new AbortController().signal, after });
  after.forEach((f) => f(false));
  return result;
};

it("a hook that gave up does not use up what it did not show", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  await ask(ana, "ben", "you missed a case", { kind: "note" });
  const { opened, open } = gate();
  const hub = (ben.daemon as any).o.hub;
  const { me } = hub;
  let done = 0;
  hub.me = async () => { await opened; return me(); };
  local = await serveLocal(async (...a) => { try { return await ben.daemon.handle(...a); } finally { done++; } });
  const hook = (ms: number) => callDaemon<string>("next_turn", { cwd: ben.folder, session: "x", prompt: "hi" }, ms);
  await expect(hook(200)).rejects.toThrow(/in time/);
  open();
  await until(() => done === 1);
  expect(await hook(3000)).toContain("you missed a case");
  expect(await hook(3000)).toBe("");
});

it("an answer after the caller of send left is notified and shown in the next turn", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  const answer = slow(ben);
  local = await serveLocal(ana.daemon.handle);
  const call = caller("send", question(ana, "slow?"));
  const { id } = await sent(ana, "slow?");
  await until(() => waiting(ana, id) === 1);
  call.destroy();
  await new Promise((r) => setTimeout(r, 50));
  answer();
  await settled(ana, id, "answered");
  await until(() => answers(ana).length === 1);
  expect(waiting(ana, id)).toBe(0);
  expect(await turn(ana)).toContain("42");
  expect(await turn(ana)).toBe("");
});

it("a caller that leaves just as the answer arrives counts as gone", async () => {
  const [ana] = [await person("ana"), await person("ben")];
  let call: Socket | undefined;
  // Hangs up after the result is known and before it is written, when the server cannot know it yet.
  local = await serveLocal(async (...a) => { const r = await ana.daemon.handle(...a); call!.destroy(); return r; });
  call = caller("send", question(ana, "now?"));
  const { id } = await sent(ana, "now?");
  await until(() => answers(ana).length === 1);
  expect(waiting(ana, id)).toBe(0);
  expect(await turn(ana)).toContain("42");
});

it("of two callers that wait for one answer, the one that stays gets it", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  const answer = slow(ben);
  local = await serveLocal(ana.daemon.handle);
  const left = caller("send", question(ana, "both?"));
  const { id } = await sent(ana, "both?");
  const stays = callDaemon("send", question(ana, "both?"));
  await until(() => waiting(ana, id) === 2);
  left.destroy();
  await until(() => waiting(ana, id) === 1);
  answer();
  expect(await stays).toMatchObject({ waiting: false, duplicate: true, thread: { status: "answered" } });
  await ana.daemon.checkAll();
  expect(answers(ana)).toEqual([]);
  expect(waiting(ana, id)).toBe(0);
  expect(await turn(ana)).toBe("");
});

it("a file that arrives after the caller left is notified and shown", async () => {
  const ana = await person("ana");
  local = await serveLocal(ana.daemon.handle);
  const call = caller("get_file", { cwd: ana.folder, from: "ben", path: "app.json", wait: 10 });
  const waiters = (ana.daemon as any).files.waiters as Map<string, unknown>;
  await until(() => waiters.size === 1);
  call.destroy();
  await until(() => waiters.size === 0);
  const ben = await person("ben");
  writeFileSync(join(ben.folder, ".gitignore"), "app.json\n");
  writeFileSync(join(ben.folder, "app.json"), "{}");
  // The request may be handled before the file above exists; then the owner is asked about a missing file.
  const a = await until(() => ben.state.pending()[0] ?? ana.notices.some((n) => n.startsWith("File from ben")));
  if (typeof a === "object") await ben.daemon.handle("approve", { id: a.id, approve: true });
  await until(() => ana.notices.some((n) => n.startsWith("File from ben")));
  expect(await turn(ana)).toContain("app.json");
});

it("inbox, a fetched file and a repeated question also stay new until they were delivered", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  await ask(ben, "ana", "you missed a case", { kind: "note" });
  writeFileSync(join(ben.folder, ".gitignore"), "app.json\n");
  writeFileSync(join(ben.folder, "app.json"), "{}");
  expect(await lost(ana, "send", question(ana, "what is it?"))).toMatchObject({ waiting: false });
  expect(answers(ana)).toHaveLength(1);
  expect(await lost(ana, "get_file", { from: "ben", path: "app.json", wait: 3 })).toMatchObject({ state: "collected" });
  expect(ana.notices.filter((n) => n.startsWith("File from ben"))).toHaveLength(1);
  // Your own note is no news to you.
  await lost(ana, "send", { to: "ben", kind: "note", text: "by the way" });
  expect(ana.notices.filter((n) => n.includes("by the way"))).toEqual([]);
  for (const call of [lost, async (p: Person, method: string) => p.daemon.handle(method, { cwd: p.folder })]) {
    const i = (await call(ana, "inbox")) as { news: { text: string }[]; files: string[] };
    expect(i.news.map((t) => t.text).sort()).toEqual(["what is it?", "you missed a case"]);
    expect(i.files).toHaveLength(1);
  }
  expect(await turn(ana)).toBe("");
});

it("the hook does not wait for attachments", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  writeFileSync(join(ana.folder, ".gitignore"), "log.txt\n");
  writeFileSync(join(ana.folder, "log.txt"), "boom");
  ana.config.projects.shop!.files.share = ["log.txt"];
  const { opened, open } = gate();
  const hub = (ben.daemon as any).o.hub;
  const { content } = hub;
  hub.content = async (id: string) => { await opened; return content(id); };
  const { thread } = await ask(ana, "ben", "see the log", { kind: "note", files: ["log.txt"] });
  expect(await turn(ben)).toMatch(/see the log[^]*log\.txt \(still on its way/);
  open();
  expect((await read(ben, thread.id)).messages[0]!.files![0]!.local).toMatch(/log\.txt$/);
});

it("interrupting the tool call hangs up, although the tool server stays", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  const answer = slow(ben);
  ana.config.wait_seconds = 20;
  local = await serveLocal(ana.daemon.handle);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(import.meta.dirname, "../src/client/cli.ts"), "mcp"], cwd: ana.folder,
    env: { PATH: process.env.PATH!, HOME: process.env.AGENTPOST_HOME!, AGENTPOST_HOME: process.env.AGENTPOST_HOME!, CLAUDE_PROJECT_DIR: ana.folder },
  }));
  try {
    const stop = new AbortController();
    const call = client.callTool({ name: "send", arguments: { to: "ben", kind: "question", text: "slow?" } }, undefined, { signal: stop.signal });
    call.catch(() => {});
    const { id } = await sent(ana, "slow?");
    await until(() => waiting(ana, id) === 1);
    stop.abort();
    await until(() => waiting(ana, id) === 0);
    answer();
    await until(() => answers(ana).length === 1);
  } finally {
    await client.close();
  }
}, 20_000);
