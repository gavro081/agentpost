// Doing things exactly once, losing nothing, and people with two devices.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Config } from "../src/client/config.ts";
import type { GuardAnswer } from "../src/client/daemon.ts";
import type { FetchResult } from "../src/client/exchange.ts";
import { closeWorkspace, openWorkspace } from "../src/client/workspace.ts";
import { admin, ask, person, read, root, settled, until, useHub, wants, type Person, type Script } from "./support.ts";

useHub();

const git = (p: Person, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: p.folder, encoding: "utf8" }).trim();
const put = (p: Person, file: string, text: string) => {
  mkdirSync(dirname(join(p.folder, file)), { recursive: true });
  writeFileSync(join(p.folder, file), text);
};
const configure = (p: Person, project: object, rest: object = {}) =>
  (p.config = Config.parse({ ...rest, projects: { shop: { folders: [p.folder], ...project } } }));
const failOnce = <K extends "move" | "updateFile" | "sendFile">(p: Person, method: K) => {
  const real = p.hub[method];
  let failed = 0;
  p.hub[method] = (async () => { failed++; p.hub[method] = real; throw new Error("no connection"); }) as never;
  return () => failed;
};
const retryNow = async (p: Person) => {
  (p.daemon as unknown as { retryAt: Map<string, number> }).retryAt.clear();
  await p.daemon.checkAll();
};
const fetchFile = (p: Person, path: string, wait = 1) => p.daemon.handle("get_file", { cwd: p.folder, from: "ben", path, wait }) as Promise<FetchResult>;
const ignoring = async (name: string, device?: string) => {
  const p = await person(name, "shop", device);
  put(p, ".gitignore", "local/\n.env\n");
  return p;
};
const counter = () => ({ restart: { command: ["sh", "-c", `echo x >> ${root}/count; echo done`] } });
const count = () => (existsSync(join(root, "count")) ? readFileSync(join(root, "count"), "utf8").trim().split("\n").length : 0);
const restart = (p: Person, wait = 0) => ask(p, "ben", "restart it", { kind: "request", action: { name: "restart", params: {} }, wait });

describe("named actions", () => {
  it("run once, also when the answer cannot be sent at first", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    configure(ben, { actions: counter() });
    await ben.daemon.checkAll();
    const failed = failOnce(ben, "move");
    const { thread } = await restart(ana);
    await until(() => failed() === 1);
    await until(async () => { await retryNow(ben); return (await read(ana, thread.id)).status === "answered"; });
    expect(count()).toBe(1);
  });
  it("are not started again after the client stopped in the middle", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    configure(ben, { actions: counter() });
    ben.config.projects.shop!.actions.restart!.command[2] += "; sleep 5";
    const { thread } = await restart(ana);
    await until(() => count() === 1);
    await ben.daemon.stop();
    const again = await person("ben", "shop", "laptop2");
    again.state.set(`action:${thread.id}`, ben.state.get(`action:${thread.id}`)!);
    configure(again, { actions: counter() });
    // The same machine after a restart: the hub still counts the turn as taken by the first sign-in.
    again.hub.claim = async () => true;
    again.hub.setActivity = async () => {};
    await until(async () => { await retryNow(again); return (await read(ana, thread.id)).status.includes("ben to decide"); });
    expect(count()).toBe(1);
  });
  it("do not send the command, which can contain passwords", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    configure(ben, { actions: { say: { command: ["echo", "hi", "postgres://app:hunter2hunter2@db/x"] }, gone: { command: ["/none/hunter2hunter2"] } } });
    for (const name of ["say", "gone"]) {
      const { thread } = await ask(ana, "ben", `run ${name}`, { kind: "request", action: { name, params: {} } });
      expect(thread.status).toBe("answered");
      expect(JSON.stringify(thread)).not.toContain("hunter2");
    }
  });
});

describe("approved calls", () => {
  /** Carries out one call when it may, and then hangs the first time, as a command does that is still running. */
  const runs = (tool: string, input: object, hang: boolean): Script => async (r, d) => {
    const g = (await d.handle("guard", { run: r.run, call: "call-1", tool, input })) as GuardAnswer;
    if (g.decision === "defer") return { outcome: "paused", pausedAt: "call-1" };
    if (g.decision === "allow") writeFileSync(join(root, "count"), "x\n", { flag: "a" });
    if (hang) return new Promise((done) => r.signal.addEventListener("abort", () => done({ outcome: "error" })));
    await d.handle("respond", { run: r.run, move: "answer", text: g.reason, evidence: "x" });
  };
  const interrupted = async (tool: string, input: object) => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = runs(tool, input, true);
    const { thread } = await ask(ana, "ben", "restart it", { wait: 0 });
    const [a] = await until(() => ben.notices.some((n) => n.startsWith("Approve for")) && ben.state.pending());
    await ben.daemon.handle("approve", { id: a!.id, approve: true });
    await until(() => count() === 1);
    await ben.daemon.stop();
    // The same machine after a restart: the hub still counts the turn as taken by the first sign-in.
    const again = await person("ben", "shop", "laptop2", ben.state);
    again.config = ben.config;
    again.hub.claim = async () => true;
    again.hub.setActivity = async () => {};
    again.script = runs(tool, input, false);
    await until(async () => { await retryNow(again); return (await read(ana, thread.id)).status === "answered"; });
    return { ana, ben: again, text: (await read(ana, thread.id)).messages.at(-1)!.text };
  };
  it("are not started again after the client stopped in the middle, but a new call can be approved", async () => {
    const command = "kubectl rollout restart deploy/shop";
    const { ana, ben, text } = await interrupted("Bash", { command });
    expect(count()).toBe(1);
    expect(text).toContain("may or may not have finished");
    ben.script = wants(command);
    const { thread } = await ask(ana, "ben", "please restart the shop once more", { wait: 0 });
    const [a] = await until(() => ben.state.pending().length === 1 && ben.notices.some((n) => n.startsWith("Approve for")) && ben.state.pending());
    await ben.daemon.handle("approve", { id: a!.id, approve: true });
    await until(async () => { await retryNow(ben); return (await read(ana, thread.id)).status === "answered"; });
  });
  it("that only read can be made again", async () => {
    await interrupted("Read", { file_path: "/etc/hostname" });
    expect(count()).toBe(2);
  });
  it("still run when the plan's limit came before them", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = wants("kubectl get pods");
    const { thread } = await ask(ana, "ben", "is it up?", { wait: 0 });
    const [a] = await until(() => ben.notices.some((n) => n.startsWith("Approve for")) && ben.state.pending());
    ben.script = async () => ({ outcome: "limit" });
    await ben.daemon.handle("approve", { id: a!.id, approve: true });
    await until(() => ben.notices.some((n) => n.includes("usage limit")));
    ben.script = wants("kubectl get pods");
    await until(async () => { await retryNow(ben); return (await read(ana, thread.id)).status === "answered"; });
  });
});

describe("worktrees", () => {
  const start = async () => {
    const ben = await ignoring("ben");
    git(ben, "add", "-A");
    git(ben, "commit", "-qm", "first");
    return { ben, w: (await openWorkspace(ben.folder, "thread-1234"))! };
  };
  it("stay when a file is ignored, but not for generated folders", async () => {
    const { ben, w } = await start();
    mkdirSync(join(w.path, "local"));
    writeFileSync(join(w.path, "local/app.json"), "x");
    expect(await closeWorkspace(ben.folder, "thread-1234", "t")).toEqual({ folder: w.path });
    expect(existsSync(join(w.path, "local/app.json"))).toBe(true);
  });
  it("stay when a file is in a repo inside the repo", async () => {
    const { ben, w } = await start();
    const inner = join(w.path, "inner");
    mkdirSync(inner);
    execFileSync("git", ["init", "-q"], { cwd: inner });
    writeFileSync(join(inner, "a"), "x");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: inner });
    expect((await closeWorkspace(ben.folder, "thread-1234", "t")).folder).toBe(w.path);
    expect(existsSync(join(inner, "a"))).toBe(true);
  });
  it("commit new files whatever the owner's settings for status and signing are", async () => {
    const { ben, w } = await start();
    git(ben, "config", "status.showUntrackedFiles", "no");
    git(ben, "config", "commit.gpgsign", "true");
    git(ben, "config", "gpg.program", "/bin/false");
    writeFileSync(join(w.path, "new.txt"), "x");
    expect(await closeWorkspace(ben.folder, "thread-1234", "t")).toEqual({ branch: w.branch });
    expect(git(ben, "show", `${w.branch}:new.txt`)).toBe("x");
    expect(existsSync(w.path)).toBe(false);
  });
  it("leave nothing when unchanged, also if the owner switched branches", async () => {
    const { ben, w } = await start();
    git(ben, "checkout", "-q", "--orphan", "other");
    git(ben, "commit", "-qm", "unrelated");
    expect(await closeWorkspace(ben.folder, "thread-1234", "t")).toEqual({});
    expect(git(ben, "branch", "--list", w.branch)).toBe("");
  });
});

describe("the owner's decision", () => {
  it("to send a file is carried out later if there is no connection", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    put(ben, ".env", "A=1");
    await until(async () => (await fetchFile(ana, ".env", 0)).state === "asking");
    const failed = failOnce(ben, "sendFile");
    await ben.daemon.handle("approve", { id: ben.state.pending()[0]!.id, approve: true });
    expect(failed()).toBe(1);
    await ben.daemon.checkAll();
    await until(async () => (await ana.hub.transfers()).length === 0 && ana.notices.find((n) => n.startsWith("File from ben")));
  });
  it("covers what they were asked about, not later contents", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    put(ben, ".env", "A=1");
    await fetchFile(ana, ".env", 0.3);
    put(ben, ".env", "A=2");
    const [first] = ben.state.pending();
    await ben.daemon.handle("approve", { id: first!.id, approve: true });
    const [second] = ben.state.pending();
    expect(second!.id).not.toBe(first!.id);
    await ben.daemon.handle("approve", { id: second!.id, approve: true });
    await until(() => ana.notices.find((n) => n.startsWith("File from ben")));
  });
  it("not to answer someone reaches them later", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    configure(ben, {}, { trust: { ana: "ask" } });
    const { thread } = await ask(ana, "ben", "hello?", { wait: 0 });
    await until(() => ben.state.pending().length === 1);
    failOnce(ben, "move");
    await ben.daemon.handle("approve", { id: ben.state.pending()[0]!.id, approve: false });
    await until(async () => { await retryNow(ben); return (await read(ana, thread.id)).status === "declined"; });
    expect(ben.runs).toEqual([]);
  });
});

describe("files", () => {
  it("nothing is said about files outside the shared folders until the owner agrees", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    writeFileSync(join(root, "there.txt"), "x");
    const states = [];
    for (const path of [join(root, "there.txt"), join(root, "missing.txt"), root]) states.push(await fetchFile(ana, path, 0.3));
    expect(states).toEqual(Array(3).fill({ state: "asking", reason: "" }));
    expect(ben.state.pending()).toHaveLength(3);
    await ben.daemon.handle("approve", { id: ben.state.pending()[1]!.id, approve: true });
    expect(await fetchFile(ana, join(root, "there.txt"), 0)).toMatchObject({ state: "asking" });
  });
  it("finds a secret anywhere in a large file", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    put(ben, "local/big.log", `${"line of text\n".repeat(400_000)}DB_PASSWORD=hunter2hunter2\n`);
    expect((await fetchFile(ana, "local/big.log", 3)).state).toBe("asking");
  });
  it("two attachments with the same name both arrive, and a changed file is not a duplicate", async () => {
    const [ana, ben] = [await ignoring("ana"), await person("ben")];
    put(ana, "a/log.txt", "one");
    put(ana, "b/log.txt", "two");
    configure(ana, { folders: [], files: { ask: [] } });
    const note = (...files: string[]) => ask(ana, "ben", "here", { kind: "note", files, by: "human" });
    const first = await note("a/log.txt", "b/log.txt");
    const local = await until(async () => {
      const files = (await read(ben, first.thread.id)).messages[0]!.files as { local?: string }[];
      return files.every((f) => f.local) ? files.map((f) => f.local!) : undefined;
    });
    expect(local.map((f) => readFileSync(f, "utf8")).sort()).toEqual(["one", "two"]);
    expect((await note("a/log.txt", "b/log.txt")).duplicate).toBe(true);
    put(ana, "a/log.txt", "three");
    expect((await note("a/log.txt", "b/log.txt")).duplicate).toBe(false);
  });
  it("the same name in two shared folders can be fetched from both", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    const other = join(root, "ben-laptop", "api");
    mkdirSync(join(other, "local"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: other });
    writeFileSync(join(other, ".gitignore"), "local/\n");
    writeFileSync(join(other, "local/app.json"), "api");
    put(ben, "local/app.json", "shop");
    configure(ben, { folders: [ben.folder, other] });
    const names = await until(async () => {
      await ben.daemon.checkAll();
      const all = (await ana.hub.sharedNames("shop")).map((n) => n.path);
      return all.length === 2 ? all : undefined;
    });
    expect(names).toEqual(["local/app.json", `${basename(other)}/local/app.json`]);
    expect(await Promise.all(names.map(async (n) => readFileSync((await fetchFile(ana, n, 3)).local!, "utf8")))).toEqual(["shop", "api"]);
  });
  it("changes to many files are one notice per person", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    for (let i = 0; i < 12; i++) {
      put(ben, `local/${i}.json`, "1");
      await fetchFile(ana, `local/${i}.json`, 3);
    }
    const now = Date.now();
    (ben.daemon as unknown as { files: { o: { now: () => number } } }).files.o.now = () => now + 10 * 60_000;
    for (let i = 0; i < 12; i++) {
      put(ben, `local/${i}.json`, "2");
      utimesSync(join(ben.folder, `local/${i}.json`), now / 1000 + 300, now / 1000 + 300);
    }
    await ben.daemon.checkAll();
    await ben.daemon.checkAll();
    const notes = (await ben.hub.threads("shop", true)).filter((t) => t.kind === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toMatch(/"local\/0.json".*"local\/11.json"|"local\/11.json".*"local\/0.json"/);
  });
  it("an approval is for one person, whoever offers the capability later", async () => {
    const [ana, ben] = [await person("ana"), await ignoring("ben")];
    configure(ana, { can_help_with: ["staging infra"] });
    await ana.daemon.checkAll();
    put(ben, ".env", "A=1");
    await expect(ask(ben, "staging infra", "see file", { kind: "note", files: [".env"] })).rejects.toThrow(/Not sent yet/);
    expect(ben.state.pending()[0]!.input.to).toBe("ana");
  });
  it("an attachment can be asked for again after nobody answered", async () => {
    const [, ben] = [await person("ana"), await ignoring("ben")];
    put(ben, ".env", "A=1");
    const send = () => ask(ben, "ana", "see file", { kind: "note", files: [".env"] });
    await expect(send()).rejects.toThrow(/approve/);
    ben.state.decide(ben.state.pending()[0]!.id, "expired");
    await expect(send()).rejects.toThrow(/approve/);
    expect(ben.state.pending()).toHaveLength(1);
  });
});

describe("a person with two devices", () => {
  it("is asked on one of them, and offers what either offers", async () => {
    const ana = await person("ana");
    const [laptop, desktop] = [await person("ben"), await person("ben", "shop", "desktop")];
    configure(laptop, { can_help_with: ["infra"], actions: counter() }, { trust: { ana: "ask" } });
    configure(desktop, {}, { trust: { ana: "ask" } });
    for (const p of [laptop, desktop, laptop]) await p.daemon.checkAll();
    expect((await ana.hub.members("shop")).find((m) => m.name === "ben")).toMatchObject({ helps: ["infra"], actions: [{ name: "restart" }] });
    const { thread } = await ask(ana, "ben", "hello?", { wait: 0 });
    const asked = await until(() => [laptop, desktop].find((p) => p.state.pending().length));
    await new Promise((r) => setTimeout(r, 200));
    expect(laptop.state.pending().length + desktop.state.pending().length).toBe(1);
    await asked.daemon.handle("approve", { id: asked.state.pending()[0]!.id, approve: true });
    await settled(ana, thread.id, "answered");
  });
  it("an action waits for the device that has it", async () => {
    const ana = await person("ana");
    const [laptop, desktop] = [await person("ben"), await person("ben", "shop", "desktop")];
    configure(laptop, { actions: counter() });
    await laptop.daemon.checkAll();
    const { claim } = laptop.hub;
    laptop.hub.claim = async () => false;
    const { thread } = await restart(ana);
    await retryNow(desktop);
    await new Promise((r) => setTimeout(r, 200));
    expect((await read(ana, thread.id)).state.status).toBe("open");
    laptop.hub.claim = claim;
    await until(async () => { await retryNow(laptop); return (await read(ana, thread.id)).status === "answered"; });
  });
  it("gets attachments on both", async () => {
    const ana = await ignoring("ana");
    const laptop = await person("ben");
    await laptop.daemon.stop();
    const desktop = await person("ben", "shop", "desktop");
    put(ana, "local/a.txt", "x");
    const { thread } = await ask(ana, "ben", "here", { kind: "note", files: ["local/a.txt"] });
    const local = async (p: Person) => (await read(p, thread.id)).messages[0]!.files![0] as { local?: string };
    await until(async () => (await local(desktop)).local);
    await until(async () => (await local(laptop)).local);
    await until(async () => (await ana.hub.transfer((await local(laptop) as unknown as { id: string }).id)).state === "collected");
  });
});

it("nothing is done for someone who was removed from the project", async () => {
  const [ana, ben] = [await person("ana"), await ignoring("ben")];
  configure(ben, { actions: counter() });
  await ben.daemon.checkAll();
  await ben.daemon.stop();
  const { thread } = await restart(ana);
  await ask(ana, "ben", "and why?", { wait: 0 });
  await ana.hub.requestFile("shop", { from: "ben", path: "local/a", reason: "" });
  admin.removeMember("shop", "ana");
  expect(await ben.hub.claim(thread.id)).toBe(false);
  expect((await ben.hub.threads("shop")).length).toBe(0);
  expect(await ben.hub.transfers()).toEqual([]);
});
