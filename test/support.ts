// A real hub and two clients, with a scripted agent in place of a model.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach } from "vitest";
import type { Adapter, RunRequest, RunResult } from "../src/client/adapters/adapter.ts";
import { Config } from "../src/client/config.ts";
import type { Ping } from "../src/client/discord.ts";
import { Daemon, type ChatOptions, type GuardAnswer } from "../src/client/daemon.ts";
import { HubClient } from "../src/client/hub.ts";
import type { Notify } from "../src/client/notify.ts";
import { State, type Approval } from "../src/client/state.ts";
import { Admin } from "../src/hub/admin.ts";
import { buildServer } from "../src/hub/server.ts";
import { Store } from "../src/hub/store.ts";
import type { Thread } from "../src/shared/api.ts";

const usage = { input: 10, cached: 0, output: 5 };
export type Script = (r: RunRequest, d: Daemon) => Promise<Partial<RunResult> | void>;

export interface Person {
  daemon: Daemon;
  hub: HubClient;
  chat: { asked: Approval[]; synced: number; decide: ChatOptions["decide"] };
  state: State;
  folder: string;
  runs: RunRequest[];
  claims?: number;
  notices: string[];
  logs: string[];
  /** Used in place of collecting notices. */
  notify?: Notify;
  /** The agent is not installed. */
  missing?: boolean;
  pings: Ping[];
  config: Config;
  script: Script;
  /** Used in place of the scripted agent. */
  adapter?: Adapter;
  guardWorks: boolean;
  /** Behaves like an agent that cannot pause, and uses the client's tools. */
  ownTools: boolean;
  /** What the small model behind the approval prompt says. */
  judge?: (prompt: string) => string;
  version: string;
}

export let app: FastifyInstance, admin: Admin, url: string, root: string;
const people: Person[] = [];

export async function person(name: string, project = "shop", device = "laptop", state = new State(":memory:")): Promise<Person> {
  const { token } = admin.login(admin.invite(name), device);
  const folder = join(root, `${name}-${device}`, "shop");
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: folder });
  writeFileSync(join(folder, ".agentpost.toml"), `project = "${project}"\n`);
  const p = { folder, runs: [], notices: [], logs: [], pings: [], guardWorks: true, ownTools: false, version: "1", state } as unknown as Person;
  p.config = Config.parse({ projects: { [project]: { folders: [folder] } } });
  p.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "answer", text: "42", evidence: "a.ts:1" }));
  let sessions = 0;
  const adapter: Adapter = {
    name: "scripted",
    defaultModel: "haiku",
    get ownTools() { return p.ownTools; },
    version: async () => {
      if (p.missing) throw Object.assign(new Error("spawn scripted ENOENT"), { code: "ENOENT" });
      return p.version;
    },
    run: async (r) => {
      if (r.system.includes("automatic check") && p.ownTools) {
        if (p.guardWorks) await use(p, r, "read_file", { file_path: "today.txt" });
        return { outcome: "done", detail: "", usage, session: "test" };
      }
      if (r.system.includes("automatic check")) {
        const g = p.guardWorks ? ((await p.daemon.handle("guard", { run: r.run, call: "t", tool: "Read", input: { file_path: ".env" } })) as GuardAnswer) : undefined;
        return { outcome: g?.decision === "defer" ? "paused" : "done", detail: "", usage };
      }
      p.runs.push(r);
      return { outcome: "done", detail: "", usage, session: r.session ?? `s${++sessions}`, ...(await p.script(r, p.daemon)) };
    },
    ask: async (r) => ({ text: p.judge!(r.prompt), usage }),
    runWithBrokenGuard: async () => ({ outcome: "done", detail: "refused", usage }),
  };
  p.hub = new HubClient(url, token);
  const notify: Notify = (title, body, done) => (p.notify ? p.notify(title, body, done) : void p.notices.push(`${title}: ${body}`));
  notify.check = async () => p.notify?.check?.();
  p.daemon = new Daemon({
    hub: p.hub, chat: (o) => {
      p.chat = { asked: [], synced: 0, decide: o.decide };
      return { ask: async (a) => void p.chat.asked.push(a), sync: async () => void p.chat.synced++, stop: () => {} };
    }, account: name, state: p.state, adapter: () => p.adapter ?? adapter, config: () => p.config,
    notify, ping: async (x) => void p.pings.push(x), log: (l) => void p.logs.push(l),
  });
  void p.daemon.run();
  people.push(p);
  return p;
}
export const ask = (p: Person, to: string, text: string, extra = {}) =>
  p.daemon.handle("send", { cwd: p.folder, to, kind: "question", text, wait: 3, ...extra }) as Promise<{ thread: Thread; waiting: boolean; duplicate: boolean }>;
export const read = (p: Person, id: string) => p.daemon.handle("read_thread", { id }) as Promise<Thread>;
export const until = async <T>(f: () => T | Promise<T>, seconds = 3): Promise<Exclude<NonNullable<T>, false>> => {
  for (let i = 0; i < seconds * 50; i++) {
    const v = await f();
    if (v) return v as Exclude<NonNullable<T>, false>;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out: ${f}`);
};
export const settled = (p: Person, id: string, status: string) =>
  until(async () => { const t = await read(p, id); return t.status === status ? t : undefined; });
/** A call to one of the client's own tools. */
export const use = (p: Person, r: RunRequest, tool: string, input: object) =>
  p.daemon.handle("tool", { run: r.run, tool, input }) as Promise<{ text: string } | { value: unknown }>;
/** An agent that wants to run one command and then answers with what the guard said. */
export const wants = (command: string): Script => async (r, d) => {
  const g = (await d.handle("guard", { run: r.run, call: "call-1", tool: "Bash", input: { command } })) as GuardAnswer;
  if (g.decision === "defer") return { outcome: "paused", pausedAt: "call-1" };
  await d.handle("respond", { run: r.run, move: g.decision === "allow" ? "answer" : "decline", text: g.reason, evidence: "x" });
};

export function useHub() {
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
}
