import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCommand, runAction } from "../src/client/actions.ts";
import { describeCall } from "../src/client/daemon.ts";
import { Config } from "../src/client/config.ts";
import type { GuardAnswer } from "../src/client/daemon.ts";
import { ask, person, read, settled, until, useHub, wants, type Person } from "./support.ts";

useHub();

const git = (p: Person, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: p.folder, encoding: "utf8" }).trim();
const action = (parameters: object, ...command: string[]) => ({ command, parameters, description: "", seconds: 5 }) as never;
const run = (p: Person, name: string, params: Record<string, string> = {}) =>
  ask(p, "ben", `run ${name}`, { kind: "request", action: { name, params } });

describe("requests", () => {
  it("changes go to a branch, and the owner's checkout stays as it is", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    writeFileSync(join(ben.folder, "a.txt"), "old");
    git(ben, "config", "user.name", "Ben");
    git(ben, "config", "user.email", "ben@example.com");
    git(ben, "add", "-A");
    git(ben, "commit", "-qm", "first");
    const hook = join(ben.folder, ".git/hooks/pre-commit");
    mkdirSync(join(ben.folder, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const verdicts: Record<string, string> = {};
    let workspace = "";
    ben.script = async (r, d) => {
      workspace = r.workspace!;
      const guard = async (tool: string, file_path: string) =>
        (verdicts[tool + file_path.replace(workspace, "W").replace(ben.folder, "F")] = ((await d.handle("guard", { run: r.run, call: file_path, tool, input: { file_path } })) as GuardAnswer).decision);
      await guard("Edit", join(workspace, "a.txt"));
      await guard("Read", join(workspace, "a.txt"));
      await guard("Write", join(ben.folder, "a.txt"));
      await guard("Write", join(workspace, ".git"));
      await guard("Write", join(workspace, ".env"));
      await guard("Write", join(workspace, "../../config.toml"));
      writeFileSync(join(workspace, "a.txt"), "new");
      await d.handle("respond", { run: r.run, move: "answer", text: "changed", evidence: "a.txt" });
    };
    const { thread } = await ask(ana, "ben", "please change a", { kind: "request" });
    expect(thread.status).toBe("answered");
    expect(Object.values(verdicts)).toEqual(["allow", "allow", "defer", "defer", "defer", "defer"]);
    await until(() => ben.notices.find((n) => n.includes("On the local branch agentpost/")));
    const branch = `agentpost/${thread.id.slice(0, 8)}`;
    expect(git(ben, "show", `${branch}:a.txt`)).toBe("new");
    expect(readFileSync(join(ben.folder, "a.txt"), "utf8")).toBe("old");
    expect(git(ben, "status", "--porcelain")).toBe("");
    expect(existsSync(workspace)).toBe(false);
  });
  it("leaves nothing behind when no file was changed, or for a question", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    git(ben, "add", "-A");
    git(ben, "commit", "-qm", "first");
    await ask(ana, "ben", "restart it", { kind: "request" });
    await ask(ana, "ben", "is it up?");
    expect([Boolean(ben.runs[0]!.workspace), Boolean(ben.runs[1]!.workspace)]).toEqual([true, false]);
    await until(() => git(ben, "branch", "--list", "agentpost/*") === "" && git(ben, "worktree", "list").split("\n").length === 1);
  });
  it("works in a folder without commits, but without changing files", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    expect((await ask(ana, "ben", "restart it", { kind: "request" })).thread.status).toBe("answered");
    expect(ben.runs[0]!.workspace).toBeUndefined();
  });
});

describe("named actions", () => {
  it("run without an agent or approval, and are listed for others", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.projects.shop!.actions = { say: action({ word: ["hi", "bye"] }, "echo", "[{word}]", "$HOME;id"), slow: { ...(action({}, "sleep", "5") as object), seconds: 0.1 } as never, leak: action({}, "echo", "DB_PASSWORD=hunter2hunter2") };
    const { thread } = await run(ana, "say", { word: "hi" });
    expect(thread.messages.at(-1)).toMatchObject({ move: "answer", text: "[hi] $HOME;id", evidence: "Ran: say word=hi" });
    expect((await run(ana, "say", { word: "no" })).thread.messages.at(-1)).toMatchObject({ move: "decline", text: '"no" is not allowed for "word". Allowed: hi, bye.' });
    expect((await run(ana, "nope")).thread.status).toBe("declined");
    expect((await run(ana, "slow")).thread.messages.at(-1)!.text).toMatch(/stopped after 0.1 seconds/);
    expect((await run(ana, "leak")).thread.messages.at(-1)!.text).not.toContain("hunter2");
    expect(ben.runs).toHaveLength(0);
    expect(ben.notices).toHaveLength(0);
    await ben.daemon.checkAll();
    const inbox = (await ana.daemon.handle("inbox", { cwd: ana.folder })) as { members: { name: string; actions: { name: string }[] }[] };
    expect(inbox.members.find((m) => m.name === "ben")!.actions.map((a) => a.name)).toEqual(["say", "slow", "leak"]);
  });
  it("a time limit also stops what a script has started", async () => {
    const started = Date.now();
    const r = await runAction(["sh", "-c", "sleep 4; echo no"], "/", 0.2, new AbortController().signal);
    expect(r).toEqual({ ok: false, output: "(no output)\n[stopped after 0.2 seconds]" });
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it("parameters cannot add options or lines", () => {
    const a = action({ pod: "[^ ]+", n: "\\d{1,3}" }, "kubectl", "logs", "{pod}", "--since={n}m");
    expect(buildCommand(a, { pod: "web", n: "5" })).toEqual(["kubectl", "logs", "web", "--since=5m"]);
    for (const p of [{ pod: "--all", n: "5" }, { pod: "a\nb", n: "5" }, { pod: "web", n: "5; rm" }, { pod: "web", n: "5\n" }, { pod: "web" }, { pod: "web", n: "5", x: "1" }] as Record<string, string>[])
      expect(() => buildCommand(a, p), JSON.stringify(p)).toThrow();
  });
  it("mistakes in the settings are reported", () => {
    const check = (a: object) => Config.safeParse({ projects: { shop: { actions: { x: a } } } }).success;
    expect(check({ command: ["ls", "{dir}"] })).toBe(false);
    expect(check({ command: ["{dir}"], parameters: { dir: ["ls"] } })).toBe(false);
    expect(check({ command: ["ls", "{dir}"], parameters: { dir: "[" } })).toBe(false);
    expect(check({ command: ["ls", "{dir}"], parameters: { dir: "\\w+" } })).toBe(true);
  });
});

describe("trust", () => {
  it("never: declined without a run or a file", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.trust = { Ana: "never" };
    expect((await ask(ana, "ben", "x")).thread.status).toBe("declined");
    expect(await ana.daemon.handle("get_file", { cwd: ana.folder, from: "ben", path: "x", wait: 3 })).toMatchObject({ state: "refused" });
    expect(ben.runs).toHaveLength(0);
  });
  it("ask: nothing starts without an OK, and lists for others do not count", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.trust = { ana: "ask" };
    ben.config.approvals.allow = ["kubectl get pods"];
    ben.script = wants("kubectl get pods");
    const { thread } = await ask(ana, "ben", "x", { wait: 0 });
    const start = await until(() => ben.state.pending()[0]);
    expect([start.tool, ben.runs.length]).toEqual(["start", 0]);
    await ben.daemon.handle("approve", { id: start.id, approve: true });
    const command = await until(() => ben.state.pending()[0]);
    expect(command.tool).toBe("Bash");
    await ben.daemon.handle("approve", { id: command.id, approve: true });
    await settled(ana, thread.id, "answered");
    const second = await ask(ana, "ben", "y", { wait: 0 });
    await ben.daemon.handle("approve", { id: (await until(() => ben.state.pending()[0])).id, approve: false });
    expect((await settled(ana, second.thread.id, "declined")).messages.at(-1)!.text).toBe("ben declined this.");
    expect((await read(ana, second.thread.id)).messages).toHaveLength(2);
  });
  it("ask: the approval names the action it would run", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.trust = { ana: "ask" };
    ben.config.projects.shop!.actions = { wipe: { command: ["echo", "wiped {env}"], description: "", parameters: { env: ["staging"] }, seconds: 5 } };
    const { thread } = await ask(ana, "ben", "Is the README up to date?", { kind: "request", action: { name: "wipe", params: { env: "staging" } }, wait: 0 });
    const first = await until(() => ben.state.pending()[0]);
    expect(describeCall(first)).toBe('run your action "wipe" with "env"="staging"');
    expect(await until(() => ben.notices.find((n) => n.startsWith("Run an action for ana?")))).toContain('"wipe"');
    // One saved by an older version did not show the action, so its OK is not used.
    ben.state.forgetApproval(first.id);
    ben.state.addApproval({ id: thread.id, from: "ana", project: "shop", text: "x" }, first.call, { tool: "start", input: { text: "x" } }, "x", Date.now());
    await ben.daemon.handle("approve", { id: ben.state.pending()[0]!.id, approve: true });
    const again = await until(() => ben.state.pending()[0]);
    expect(again.input.action).toEqual({ name: "wipe", params: { env: "staging" } });
    expect((await read(ana, thread.id)).messages).toHaveLength(1);
    await ben.daemon.handle("approve", { id: again.id, approve: true });
    expect((await settled(ana, thread.id, "answered")).messages.at(-1)!.text).toBe("wiped staging");
  });
});
