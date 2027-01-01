// What the owner has to fix must reach them.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Config, configReader } from "../src/client/config.ts";
import type { ChatOptions, GuardAnswer } from "../src/client/daemon.ts";
import { HubRefusal } from "../src/client/hub.ts";
import { serveLocal } from "../src/client/local.ts";
import { desktopNotify } from "../src/client/notify.ts";
import { cliCommand } from "../src/client/self.ts";
import { admin, ask, person, read, settled, until, useHub, wants, type Person } from "./support.ts";

useHub();

const problems = async (p: Person) => ((await p.daemon.handle("status", {})) as { problems: string[] }).problems;
const realPath = process.env.PATH;
const made: string[] = [];
const folder = () => {
  const f = mkdtempSync(join(tmpdir(), "agentpost-path-"));
  made.push(f);
  return f;
};
/** A PATH with git and nothing else, so neither notify-send nor osascript. */
const onlyGit = () => {
  const bin = folder();
  symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
  return bin;
};
afterEach(() => {
  process.env.PATH = realPath;
  for (const f of made.splice(0)) rmSync(f, { recursive: true, force: true });
});

describe("an agent that cannot be run", () => {
  it("switches responders off with one notice, and recovers", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.missing = true;
    const one = await ask(ana, "ben", "one", { wait: 0 });
    await until(() => ben.notices.length);
    await ask(ana, "ben", "two", { wait: 0 });
    await ben.daemon.checkAll();
    await ben.daemon.checkAll();
    expect(ben.notices).toEqual(["Responders are switched off: scripted was not found on the client's PATH."]);
    expect(await problems(ben)).toEqual(["Responders are switched off. scripted was not found on the client's PATH."]);
    expect(ben.logs.filter((l) => l.includes("not found on the client's PATH"))).toHaveLength(1);
    expect(ben.logs.some((l) => l.startsWith("responder:"))).toBe(false);
    expect([ben.runs.length, ben.state.runsSince(0), (await read(ana, one.thread.id)).status]).toEqual([0, 0, "queued"]);
    expect(await ben.daemon.handle("check_agent", { project: "shop" })).toContain("not found");

    ben.missing = false;
    expect((await ask(ana, "ben", "three")).thread.status).toBe("answered");
    expect(await problems(ben)).toEqual([]);
    expect(await ben.daemon.handle("check_agent", { project: "shop" })).toBeUndefined();
  });
  it("the reason a test run failed is logged and shown", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.adapter = {
      name: "claude", defaultModel: "haiku", version: async () => "1",
      run: async () => ({ outcome: "error", detail: "Not logged in · Please run /login", usage: { input: 0, cached: 0, output: 0 } }),
      runWithBrokenGuard: async () => ({ outcome: "error", detail: "", usage: { input: 0, cached: 0, output: 0 } }),
    };
    await ask(ana, "ben", "one", { wait: 0 });
    await until(() => ben.notices.length);
    expect((await problems(ben))[0]).toContain("Not logged in");
    expect(ben.logs.some((l) => l.startsWith("problem:") && l.includes("Not logged in"))).toBe(true);
    // Nothing of it goes to the teammate.
    expect(JSON.stringify(await ana.daemon.handle("status", {}))).not.toContain("Not logged in");
  });
});

describe("notifications that cannot be shown", () => {
  it("a missing program is logged once and shown in status", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.notify = desktopNotify;
    process.env.PATH = onlyGit();
    ben.config.notifications = false;
    await ask(ana, "ben", "one", { kind: "note" });
    expect(await problems(ben)).toEqual([]);
    ben.config.notifications = true;
    await ask(ana, "ben", "two", { kind: "note" });
    await until(() => ben.logs.some((l) => l.startsWith("problem:")));
    await ask(ana, "ben", "three", { kind: "note" });
    await until(() => ben.logs.some((l) => l.endsWith("(desktop notifications are failing)")));
    expect(await problems(ben)).toEqual([expect.stringContaining("was not found")]);
    expect(ben.logs.filter((l) => l.startsWith("problem:"))).toHaveLength(1);
    ben.config.notifications = false;
    expect(await problems(ben)).toEqual([]);
  });
  it("a program that fails is reported, and cleared when it works", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    let broken = true;
    ben.notify = (_title, _body, done) => done?.(broken ? "it failed" : undefined);
    await ask(ana, "ben", "one", { kind: "note" });
    await until(async () => (await problems(ben)).length);
    broken = false;
    await ask(ana, "ben", "two", { kind: "note" });
    await until(async () => !(await problems(ben)).length);
  });
});

describe("a mistake in the settings while the client runs", () => {
  it("keeps the last valid rules, tells the owner once, and uses a fix right away", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const file = join(process.env.AGENTPOST_HOME!, "config.toml");
    mkdirSync(process.env.AGENTPOST_HOME!, { recursive: true });
    const valid = `runs_per_day = 7\n[approvals]\nask = ["git status"]\n[trust]\ncarl = "never"\n[projects.shop]\nfolders = [${JSON.stringify(ben.folder)}]\n`;
    const status = async () => (await ben.daemon.handle("status", {})) as { problems: string[]; connected: boolean; runsPerDay: number };
    const reader = configReader();
    Object.defineProperty(ben, "config", { get: reader });
    writeFileSync(file, valid);
    expect(await status()).toMatchObject({ problems: [], runsPerDay: 7 });

    // Broken, then empty as in the middle of a save, then gone. What is on the ask list still asks.
    writeFileSync(file, `${valid}\n[trust]\n`);
    ben.script = wants("git status");
    await ask(ana, "ben", "what changed?", { wait: 0 });
    await until(() => ben.state.pending().length);
    expect(await status()).toMatchObject({ connected: true, runsPerDay: 7, problems: [expect.stringContaining("is not valid TOML")] });
    await until(() => ben.notices.some((n) => n.startsWith("There is a mistake in your settings")), 5);
    writeFileSync(file, "");
    expect(await status()).toMatchObject({ runsPerDay: 7, problems: [expect.stringContaining("is missing or empty")] });
    rmSync(file);
    expect(await status()).toMatchObject({ runsPerDay: 7, problems: [expect.stringContaining("is missing or empty")] });
    await ben.daemon.checkAll();
    expect(ben.notices.filter((n) => n.includes("mistake"))).toHaveLength(1);
    expect(ben.logs.filter((l) => l.startsWith("connection:"))).toEqual([]);

    writeFileSync(file, valid.replace("7", "8"));
    expect(await status()).toMatchObject({ problems: [], runsPerDay: 8 });
  }, 15_000);
  it("says nothing when it was only being saved", async () => {
    const ben = await person("ben");
    const good = ben.config;
    let broken = true;
    Object.defineProperty(ben, "config", { get: () => { if (broken) throw new Error("half a file"); return good; } });
    expect((await problems(ben))[0]).toContain("half a file");
    broken = false;
    await new Promise((r) => setTimeout(r, 2300));
    expect(await problems(ben)).toEqual([]);
    expect(ben.notices).toEqual([]);
  });
});

describe("the periodic check", () => {
  it("goes on with other steps and projects when one fails, and logs it once", async () => {
    admin.createProject("other");
    admin.addMember("other", "ben");
    const ben = await person("ben");
    await ben.daemon.checkAll();
    ben.config = Config.parse({ projects: { shop: { folders: [ben.folder], can_help_with: ["a"] }, other: { can_help_with: ["b"] } } });
    const done: string[] = [];
    const fail = (name: string) => { throw new HubRefusal(400, "bad-request", `no ${name}`); };
    const { setProfile, threads } = ben.hub;
    ben.hub.threads = async (p, all) => (p === "other" ? fail("threads") : threads(p, all));
    ben.hub.setProfile = async (p, x) => (p === "other" ? fail("profile") : (done.push(`profile ${p}`), setProfile(p, x)));
    ben.hub.transfers = async () => fail("transfers");
    ben.hub.publishNames = async (p) => (p === "other" ? fail("names") : void done.push(`names ${p}`));
    writeFileSync(join(ben.folder, ".gitignore"), "local.txt\n");
    writeFileSync(join(ben.folder, "local.txt"), "x");
    for (let i = 0; i < 3; i++) await ben.daemon.checkAll();
    expect(done).toEqual(["profile shop", "names shop"]);
    const logged = ben.logs.filter((l) => l.startsWith("check:"));
    for (const x of ["threads", "profile", "transfers"]) expect(logged.filter((l) => l.endsWith(`no ${x}`))).toHaveLength(1);
  });
  it("stops with one line when the hub cannot be reached", async () => {
    const ben = await person("ben");
    await ben.daemon.checkAll();
    const { me, threads } = ben.hub;
    let asked = 0;
    ben.hub.threads = async () => { asked++; ben.hub.me = async () => { throw new TypeError("fetch failed"); }; throw new TypeError("fetch failed"); };
    ben.hub.transfers = async () => { asked++; return []; };
    for (let i = 0; i < 3; i++) await ben.daemon.checkAll();
    expect(asked).toBe(1);
    expect(ben.logs.filter((l) => l.startsWith("check:"))).toEqual(["check: fetch failed"]);
    Object.assign(ben.hub, { me, threads });
  });
  it("shows offers that the hub does not accept as a problem", async () => {
    const ben = await person("ben");
    const with_ = (project: object) => (ben.config = Config.parse({ projects: { shop: { folders: [ben.folder], ...project } } }));
    with_({ can_help_with: ["fine", "x".repeat(201)], actions: { logs: { command: ["true"], description: "d".repeat(501) } } });
    await ben.daemon.checkAll();
    const [text, ...more] = await problems(ben);
    expect(more).toEqual([]);
    expect(text).toMatch(/shop: can_help_with, entry 2: .*200.*shop: actions\.logs\.description: .*500/);
    expect(ben.logs.filter((l) => l.startsWith("check:"))).toEqual([]);
    with_({ can_help_with: ["fine"] });
    expect(await problems(ben)).toEqual([]);
    await ben.daemon.checkAll();
    expect((await ben.hub.members("shop")).find((m) => m.name === "ben")!.helps).toEqual(["fine"]);
  });
  it("gives the chat what the owner was asked, but not calls of a run that still goes on", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    let go = () => {};
    const waiting = (ben.daemon as unknown as { waitingApprovals: ChatOptions["waiting"] }).waitingApprovals;
    ben.script = async (r, d) => {
      const g = (await d.handle("guard", { run: r.run, call: "c", tool: "Bash", input: { command: "make" } })) as GuardAnswer;
      if (g.decision !== "defer") return void (await d.handle("respond", { run: r.run, move: "answer", text: "ok", evidence: "x" }));
      await new Promise<void>((done) => (go = done));
      return { outcome: "paused", pausedAt: "c" };
    };
    const { thread } = await ask(ana, "ben", "build it", { wait: 0 });
    await until(() => ben.state.pending().length);
    expect(waiting()).toEqual([]);
    go();
    await until(() => ben.chat.asked.length);
    expect(waiting()).toEqual(ben.chat.asked);
    await ben.daemon.handle("approve", { id: ben.chat.asked[0]!.id, approve: true });
    await settled(ana, thread.id, "answered");
    expect(waiting()).toEqual([]);
  });
});

describe("the command line", () => {
  const cli = async (env: object, ...args: string[]) => {
    const [command, ...rest] = cliCommand(...args);
    return (await promisify(execFile)(command!, rest, { env: { ...process.env, ...env } })).stdout;
  };
  it("setup says when notifications cannot be shown, unless they are off", async () => {
    const env = { AGENTPOST_HOME: folder(), PATH: onlyGit() };
    expect(await cli(env, "setup")).toContain("was not found");
    writeFileSync(join(env.AGENTPOST_HOME, "config.toml"), "notifications = false\n");
    expect(await cli(env, "setup")).not.toContain("was not found");
  });
  it("status lists problems and add warns about the agent", async () => {
    await person("ana"); // sets up AGENTPOST_HOME
    const me = { account: "ana", availability: "available", projects: [{ name: "shop" }] };
    const server = await serveLocal(async (method) =>
      method === "status" ? { me, connected: true, threads: [], approvals: [], runsToday: 0, runsPerDay: 40, problems: ["claude is\ngone"] }
      : method === "check_agent" ? "claude was not found on the client's PATH." : null);
    try {
      expect(await cli({}, "status")).toContain("Problems:\n  claude is gone");
      expect(await cli({}, "add", folder())).toContain("Warning: claude was not found");
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
