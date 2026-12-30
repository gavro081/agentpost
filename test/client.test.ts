// A real hub and two clients, with a scripted agent in place of a model.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Adapter, RunRequest, RunResult } from "../src/client/adapters/adapter.ts";
import { Config, addFolder, loadConfig } from "../src/client/config.ts";
import { Daemon, type GuardAnswer } from "../src/client/daemon.ts";
import { HubClient, checkAddress } from "../src/client/hub.ts";
import { State } from "../src/client/state.ts";
import { Admin } from "../src/hub/admin.ts";
import { buildServer } from "../src/hub/server.ts";
import { Store } from "../src/hub/store.ts";
import type { Thread } from "../src/shared/api.ts";

const usage = { input: 10, cached: 0, output: 5 };
type Script = (r: RunRequest, d: Daemon) => Promise<Partial<RunResult> | void>;

interface Person {
  daemon: Daemon;
  state: State;
  folder: string;
  runs: RunRequest[];
  claims?: number;
  notices: string[];
  config: Config;
  script: Script;
  guardWorks: boolean;
  version: string;
}

let app: FastifyInstance, admin: Admin, url: string, root: string;
const people: Person[] = [];

async function person(name: string, project = "shop", device = "laptop"): Promise<Person> {
  const { token } = admin.login(admin.invite(name), device);
  const folder = join(root, `${name}-${device}`, "shop");
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: folder });
  writeFileSync(join(folder, ".agentpost.toml"), `project = "${project}"\n`);
  const p = { folder, runs: [], notices: [], guardWorks: true, version: "1", state: new State(":memory:") } as unknown as Person;
  p.config = Config.parse({ projects: { [project]: { folders: [folder] } } });
  p.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "answer", text: "42", evidence: "a.ts:1" }));
  let sessions = 0;
  const adapter: Adapter = {
    name: "scripted",
    version: async () => p.version,
    run: async (r) => {
      if (r.system.includes("automatic check")) {
        const g = p.guardWorks ? ((await p.daemon.handle("guard", { run: r.run, call: "t", tool: "Read", input: { file_path: ".env" } })) as GuardAnswer) : undefined;
        return { outcome: g?.decision === "defer" ? "paused" : "done", detail: "", usage };
      }
      p.runs.push(r);
      return { outcome: "done", detail: "", usage, session: r.session ?? `s${++sessions}`, ...(await p.script(r, p.daemon)) };
    },
    runWithBrokenGuard: async () => ({ outcome: "done", detail: "refused", usage }),
  };
  p.daemon = new Daemon({
    hub: new HubClient(url, token), account: name, state: p.state, adapter, config: () => p.config,
    notify: (title, body) => p.notices.push(`${title}: ${body}`), log: () => {},
  });
  void p.daemon.run();
  people.push(p);
  return p;
}
const ask = (p: Person, to: string, text: string, extra = {}) =>
  p.daemon.handle("send", { cwd: p.folder, to, kind: "question", text, wait: 3, ...extra }) as Promise<{ thread: Thread; waiting: boolean; duplicate: boolean }>;
const read = (p: Person, id: string) => p.daemon.handle("read_thread", { id }) as Promise<Thread>;
const until = async <T>(f: () => T | Promise<T>): Promise<NonNullable<T>> => {
  for (let i = 0; i < 150; i++) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out: ${f}`);
};
const settled = (p: Person, id: string, status: string) =>
  until(async () => { const t = await read(p, id); return t.status === status ? t : undefined; });
/** An agent that wants to run one command and then answers with what the guard said. */
const wants = (command: string): Script => async (r, d) => {
  const g = (await d.handle("guard", { run: r.run, call: "call-1", tool: "Bash", input: { command } })) as GuardAnswer;
  if (g.decision === "defer") return { outcome: "paused", pausedAt: "call-1" };
  await d.handle("respond", { run: r.run, move: g.decision === "allow" ? "answer" : "decline", text: g.reason, evidence: "x" });
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "agentpost-client-"));
  process.env.AGENTPOST_HOME = join(root, "home");
  const store = new Store(":memory:");
  admin = new Admin(store);
  app = buildServer(store);
  url = await app.listen({ port: 0, host: "127.0.0.1" });
  admin.createProject("shop");
  for (const n of ["ana", "ben"]) {
    admin.createAccount(n);
    admin.addMember("shop", n);
  }
});
afterEach(async () => {
  await Promise.all(people.splice(0).map((p) => p.daemon.stop()));
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe("asking", () => {
  it("the answer comes back inside send", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const r = await ask(ana, "ben", "what is it?");
    expect(r).toMatchObject({ waiting: false, thread: { status: "answered" } });
    expect(ben.runs[0]).toMatchObject({ folder: ben.folder, model: "haiku" });
    expect(ben.runs[0]!.prompt).toContain('<message from="ana" type="question">\nwhat is it?');
    await until(() => ben.state.runsSince(0) === 1);
    expect(await ask(ana, "ben", "What is it")).toMatchObject({ duplicate: true, waiting: false });
  });
  it("a slow answer appears once, in the next turn in the same folder", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const answer = ben.script;
    ben.script = async (r, d) => { await gate; return answer(r, d); };
    const { thread, waiting } = await ask(ana, "ben", "slow?", { wait: 0.1 });
    expect(waiting).toBe(true);
    const turn = (cwd = ana.folder) => ana.daemon.handle("next_turn", { cwd, session: "x", prompt: "hello" });
    expect(await turn()).toBe("");
    release();
    await until(async () => (await read(ana, thread.id)).status === "answered");
    expect(await turn("/tmp")).toBe("");
    expect(await turn()).toContain("42");
    expect(await turn()).toBe("");
    expect(ana.notices.some((n) => n.startsWith("ben: answered"))).toBe(true);
  });
  it("a message sent while the other is offline is answered when they return", async () => {
    const ana = await person("ana");
    const { thread } = await ask(ana, "ben", "later?", { wait: 0 });
    expect(thread.status).toBe("queued, ben is offline");
    await person("ben");
    await until(async () => (await read(ana, thread.id)).status === "answered");
  });
  it("clarify goes back to the sender and the same conversation continues", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const answer = ben.script;
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "clarify", text: "which one?" }));
    const { thread, waiting } = await ask(ana, "ben", "is it on?");
    expect([waiting, thread.messages.at(-1)!.text]).toEqual([false, "which one?"]);
    ben.script = answer;
    await ana.daemon.handle("respond", { id: thread.id, move: "reply", text: "the blue one" });
    await until(async () => (await read(ana, thread.id)).status === "answered");
    expect(ben.runs[1]).toMatchObject({ session: "s1" });
    expect(ben.runs[1]!.prompt).toContain("the blue one");
  });
  it("notes start nobody and are shown once", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ask(ana, "ben", "you missed a case", { kind: "note" });
    const turn = () => ben.daemon.handle("next_turn", { cwd: ben.folder, session: "x", prompt: "hi" });
    expect(await turn()).toContain("you missed a case");
    expect(await turn()).toBe("");
    expect(ben.runs).toHaveLength(0);
  });
  it("secrets do not leave the machine", async () => {
    const [ana] = [await person("ana"), await person("ben")];
    await expect(ask(ana, "ben", "use DB_PASSWORD=hunter2hunter2")).rejects.toThrow(/seems to contain a password/);
  });
});

describe("approvals", () => {
  it("an unlisted command waits for the owner, then runs exactly as approved", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = wants("kubectl get pods");
    const { thread } = await ask(ana, "ben", "is it up?", { wait: 0 });
    const [a] = await until(() => { const p = ben.state.pending(); return p.length ? p : undefined; });
    expect(a).toMatchObject({ sender: "ana", asked: "is it up?", input: { command: "kubectl get pods" } });
    await until(async () => (await read(ana, thread.id)).status === "waiting for ben's approval");
    expect(ben.notices.some((n) => n.includes("kubectl get pods"))).toBe(true);
    await ben.daemon.checkAll();
    expect(ben.runs).toHaveLength(1);
    await ben.daemon.handle("approve", { id: a!.id, approve: true });
    const done = await settled(ana, thread.id, "answered");
    expect(done.messages.at(-1)!.text).toBe("approved by the owner");
    expect(ben.runs[1]!.prompt).toBeUndefined();
    expect(ben.runs[1]!.session).toBe("s1");
  });
  it("refused, expired and changed calls do not run", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const pendingOne = () => until(() => ben.state.pending()[0]);
    ben.script = wants("kubectl delete x");
    const one = await ask(ana, "ben", "one", { wait: 0 });
    await ben.daemon.handle("approve", { id: (await pendingOne()).id, approve: false });
    expect((await settled(ana, one.thread.id, "declined")).messages.at(-1)!.text).toBe("The owner refused this action.");

    const two = await ask(ana, "ben", "two", { wait: 0 });
    await pendingOne();
    ben.config.approval_hours = 1e-9;
    await new Promise((r) => setTimeout(r, 5));
    await ben.daemon.checkAll();
    expect((await settled(ana, two.thread.id, "declined")).messages.at(-1)!.text).toBe("The owner did not answer in time.");
    ben.config.approval_hours = 8;

    const three = await ask(ana, "ben", "three", { wait: 0 });
    const { id } = await pendingOne();
    ben.script = wants("kubectl delete everything");
    await ben.daemon.handle("approve", { id, approve: true });
    expect((await settled(ana, three.thread.id, "declined")).messages.at(-1)!.text).toContain("differs");
  });
  it("always means no question next time", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = wants("kubectl logs web -n staging");
    await ask(ana, "ben", "one", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await ben.daemon.handle("approve", { id: a.id, approve: true, always: "kubectl logs * -n staging" });
    ben.script = wants("kubectl logs worker -n staging");
    expect((await ask(ana, "ben", "two")).thread.status).toBe("answered");
    expect(ben.state.pending()).toHaveLength(0);
  });
  it("closing the thread withdraws the approval", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = wants("kubectl get pods");
    const { thread } = await ask(ana, "ben", "x", { wait: 0 });
    await until(() => ben.state.pending()[0]);
    await ana.daemon.handle("close", { id: thread.id });
    await until(() => ben.state.pending().length === 0);
  });
  it("without a working guard no responder runs", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.guardWorks = false;
    const { thread } = await ask(ana, "ben", "x", { wait: 0.3 });
    await until(() => ben.notices.find((n) => n.startsWith("Responders are switched off")));
    expect(ben.runs).toHaveLength(0);
    expect((await read(ana, thread.id)).status).toBe("queued");
  });
  it("an unknown run gets nothing", async () => {
    const ben = await person("ben");
    expect(await ben.daemon.handle("guard", { run: "guess", call: "1", tool: "Read", input: {} })).toMatchObject({ decision: "deny" });
    await expect(ben.daemon.handle("respond", { run: "guess", move: "answer", text: "x" })).rejects.toThrow(/not known/);
  });
});

describe("review findings", () => {
  it("a device that loses the claim does not keep asking", async () => {
    const [ana, ben, ben2] = [await person("ana"), await person("ben"), await person("ben", "shop", "desktop")];
    for (const p of [ben, ben2]) {
      p.claims = 0;
      const hub = (p.daemon as any).o.hub;
      const claim = hub.claim;
      hub.claim = (id: string) => { p.claims!++; return claim(id); };
      p.script = wants("kubectl get pods");
    }
    await ask(ana, "ben", "x", { wait: 0.6 });
    expect(ben.claims! + ben2.claims!).toBeLessThan(8);
  });
  it("only the call the run is paused at needs a decision", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const guard = (r: RunRequest, d: Daemon, call: string) => d.handle("guard", { run: r.run, call, tool: "Bash", input: { command: `kubectl ${call}` } });
    ben.script = async (r, d) => { await guard(r, d, "one"); await guard(r, d, "two"); return { outcome: "paused", pausedAt: "one" }; };
    const { thread } = await ask(ana, "ben", "x", { wait: 0 });
    await until(() => ben.notices.length > 0);
    expect(ben.state.pending().map((a) => a.call)).toEqual(["one"]);
    // It ends with a question instead, so nothing is left to approve and the reply starts a run.
    ben.script = async (r, d) => { await guard(r, d, "three"); await d.handle("respond", { run: r.run, move: "clarify", text: "which?" }); };
    await ben.daemon.handle("approve", { id: ben.state.pending()[0]!.id, approve: true });
    await until(async () => (await read(ana, thread.id)).messages.length === 2 && ben.state.pending().length === 0);
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "answer", text: "ok", evidence: "x" }));
    await ana.daemon.handle("respond", { id: thread.id, move: "reply", text: "that one" });
    await settled(ana, thread.id, "answered");
  });
  it("the daily limit and hold also apply to what is already queued", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.runs_per_day = 1;
    await Promise.all(["a", "b", "c"].map((q) => ask(ana, "ben", q, { wait: 0.4 })));
    expect(ben.runs).toHaveLength(1);
  });
  it("a continued conversation gets everything it missed", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "escalate", text: "you decide" }));
    const { thread } = await ask(ana, "ben", "restart it");
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "answer", text: "done", evidence: "x" }));
    await ben.daemon.handle("respond", { id: thread.id, move: "counter", text: "worker 7 instead", by: "human" });
    await ana.daemon.handle("respond", { id: thread.id, move: "accept", text: "ok" });
    await settled(ana, thread.id, "answered");
    expect(ben.runs[1]!.prompt).toMatch(/worker 7 instead[^]*ok[^]*They accepted/);
  });
  it("the guard is proven again after the agent was updated", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ask(ana, "ben", "one");
    ben.version = "2";
    ben.guardWorks = false;
    await ask(ana, "ben", "two", { wait: 0.3 });
    expect(ben.runs).toHaveLength(1);
  });
  it("a responder sees nothing from other projects or threads", async () => {
    admin.createProject("private");
    admin.addMember("private", "ben");
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.projects.private = { folders: ["/private"] };
    await ben.daemon.handle("next_turn", { cwd: "/private", session: "p", prompt: "hidden plan" });
    await ben.daemon.handle("next_turn", { cwd: ben.folder, session: "s", prompt: "visible work" });
    const other = await ask(ben, "ana", "unrelated", { wait: 0 });
    let result: unknown;
    ben.script = async (r, d) => {
      result = await d.handle("read_thread", { run: r.run, id: other.thread.id }).catch((e) => e.message);
      await d.handle("respond", { run: r.run, move: "answer", text: "ok", evidence: "x" });
    };
    await ask(ana, "ben", "x");
    expect(result).toMatch(/only read the thread/);
    expect(ben.runs[0]!.prompt).toContain("visible work");
    expect(ben.runs[0]!.prompt).not.toContain("hidden plan");
  });
});

describe("limits", () => {
  it("a responder that opens threads forever is stopped", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    let n = 0;
    const chatty: Script = async (r, d) => {
      for (const name of ["ana", "ben"])
        for (let i = 0; i < 4; i++) await d.handle("send", { run: r.run, to: name, kind: "question", text: `more ${++n}` }).catch(() => {});
      await d.handle("respond", { run: r.run, move: "counter", text: "how about this" }).catch(() => {});
    };
    ana.script = ben.script = chatty;
    await ask(ana, "ben", "start", { wait: 0 });
    await until(async () => {
      const s = (await ana.daemon.handle("status", {})) as { threads: Thread[] };
      return s.threads.length > 0 && s.threads.every((t) => t.state.status === "open" && t.state.waiting.on !== "agent");
    });
    expect(ana.runs.length + ben.runs.length).toBeLessThanOrEqual(6);
  });
  it("a responder that ends without answering hands over to the owner, once", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = async () => {};
    const r = await ask(ana, "ben", "x");
    expect(r.thread.status).toBe("waiting for ben to decide");
    await ben.daemon.checkAll();
    expect(ben.runs).toHaveLength(1);
    await ben.daemon.handle("respond", { id: r.thread.id, move: "answer", text: "I looked", by: "human" });
    expect((await read(ana, r.thread.id)).messages.at(-1)).toMatchObject({ by: "human", text: "I looked" });
  });
  it("past the daily limit messages wait", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.runs_per_day = 1;
    await ask(ana, "ben", "one");
    const { thread } = await ask(ana, "ben", "two", { wait: 0.3 });
    expect(thread.status).toBe("queued");
    expect(ben.runs).toHaveLength(1);
    ben.config.runs_per_day = 2;
    await ben.daemon.checkAll();
    await until(async () => (await read(ana, thread.id)).status === "answered");
  });
  it("a used-up plan keeps the message waiting instead of failing it", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = async () => ({ outcome: "limit", retryAt: Date.now() + 60_000 });
    const { thread } = await ask(ana, "ben", "x", { wait: 0.3 });
    await ben.daemon.checkAll();
    expect([ben.runs.length, (await read(ana, thread.id)).status]).toEqual([1, "queued"]);
  });
  it("one responder at a time per folder, and one device per thread", async () => {
    const ana = await person("ana");
    const ben = await person("ben");
    const ben2 = await person("ben", "shop", "desktop");
    let now = 0, most = 0;
    for (const p of [ben, ben2]) {
      const answer = p.script;
      p.script = async (r, d) => {
        if (p === ben) most = Math.max(most, ++now);
        await new Promise((x) => setTimeout(x, 30));
        if (p === ben) now--;
        return answer(r, d);
      };
    }
    const all = await Promise.all(["a", "b", "c", "d"].map((q) => ask(ana, "ben", q)));
    expect(all.every((r) => r.thread.status === "answered")).toBe(true);
    expect(most).toBeLessThanOrEqual(1);
    expect(ben.runs.length + ben2.runs.length).toBe(4);
  });
  it("on hold nobody answers, until available again", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ben.daemon.handle("availability", { availability: "hold" });
    const { thread } = await ask(ana, "ben", "x", { wait: 0.2 });
    expect(thread.status).toBe("queued, ben answers personally");
    await ben.daemon.handle("availability", { availability: "available" });
    await until(async () => (await read(ana, thread.id)).status === "answered");
  });
});

describe("settings", () => {
  it("adds folders without touching the rest of the file", () => {
    const file = join(process.env.AGENTPOST_HOME!, "config.toml");
    mkdirSync(process.env.AGENTPOST_HOME!);
    writeFileSync(file, "# mine\nruns_per_day = 5 # few\n");
    for (const d of ["one", "two"]) mkdirSync(join(root, d));
    addFolder("shop", join(root, "one"));
    addFolder("my app", join(root, "one"));
    addFolder("shop", join(root, "two"));
    addFolder("shop", join(root, "two"));
    expect(readFileSync(file, "utf8")).toContain("# mine\nruns_per_day = 5 # few\n");
    expect(loadConfig().projects.shop!.folders).toHaveLength(2);
    expect(loadConfig().projects["my app"]!.folders).toHaveLength(1);
  });
  it("only sends tokens over https, or to this machine", () => {
    expect(() => checkAddress("http://hub.example.com")).toThrow(/https/);
    expect(checkAddress("http://localhost:8787/")).toBe("http://localhost:8787");
  });
});
