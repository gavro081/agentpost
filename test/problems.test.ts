// What the owner has to fix must reach them.
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { serveLocal } from "../src/client/local.ts";
import { desktopNotify } from "../src/client/notify.ts";
import { cliCommand } from "../src/client/self.ts";
import { ask, person, read, until, useHub, type Person } from "./support.ts";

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
