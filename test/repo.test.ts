// Questions and requests about a repo that the owner has no folder of.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ask, person, read, settled, until, useHub, type Person } from "./support.ts";

useHub();

const checkout = (p: Person, name: string, remote?: string) => {
  const folder = join(p.folder, "..", name);
  mkdirSync(folder);
  execFileSync("git", ["init", "-q"], { cwd: folder });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: folder });
  writeFileSync(join(folder, ".agentpost.toml"), 'project = "shop"\n');
  return folder;
};
const evidence = async (p: Person, id: string) => (await read(p, id)).messages.at(-1)!.evidence;

describe("a repo the owner does not have", () => {
  it("a question is answered with a note that it is another repo", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const { thread } = await ask(ana, "ben", "where is the cache?", { cwd: checkout(ana, "web") });
    expect(thread.status).toBe("answered");
    expect(ben.runs[0]!.folder).toBe(ben.folder);
    expect(ben.runs[0]!.prompt).toContain('This thread belongs to the repo "web"');
    expect(ben.runs[0]!.prompt).toContain('a different repo, "shop"');
    expect(await evidence(ana, thread.id)).toBe('(agentpost: looked into in the repo "shop", because there is no folder of "web" on this machine.)\na.ts:1');
  });
  it("also when the evidence is as long as it may be, and when the conversation goes on", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "clarify", text: "which one?" }));
    const { thread } = await ask(ana, "ben", "where is it?", { cwd: checkout(ana, "web") });
    expect(await evidence(ana, thread.id)).toContain("looked into");
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "answer", text: "there", evidence: "x".repeat(8000) }));
    await ana.daemon.handle("respond", { id: thread.id, move: "reply", text: "the blue one" });
    await settled(ana, thread.id, "answered");
    expect(await evidence(ana, thread.id)).toMatch(/^\(agentpost: looked into .*\)\nx+$/);
  });
  it("a request goes to the owner, and is done once they add a folder", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.runs_per_day = 0;
    const { thread } = await ask(ana, "ben", "rename the button", { kind: "request", cwd: checkout(ana, "web") });
    expect(thread.state).toMatchObject({ status: "open", waiting: { on: "human", side: "receiver" } });
    expect(thread.messages.at(-1)).toMatchObject({ move: "escalate", text: expect.stringContaining('the repo "web", and ben has no folder of it') });
    expect(await until(() => ben.notices.find((n) => n.startsWith("ana: your decision is needed")))).toContain("agentpost add .");
    await ben.daemon.checkAll();
    expect(ben.runs).toHaveLength(0);

    ben.config.runs_per_day = 40;
    const web = checkout(ben, "web");
    ben.config.projects.shop!.folders.push(web);
    await ben.daemon.handle("close", { id: thread.id });
    await ben.daemon.handle("reopen", { id: thread.id });
    await settled(ana, thread.id, "answered");
    expect(ben.runs.map((r) => r.folder)).toEqual([web]);
    expect(await evidence(ana, thread.id)).toBe("a.ts:1");
  });
  it("a request does not go on in a wrong folder where it was started before", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ben.daemon.handle("availability", { availability: "hold" });
    const { thread } = await ask(ana, "ben", "rename the button", { kind: "request", cwd: checkout(ana, "web"), wait: 0 });
    ben.state.saveSession(thread.id, "scripted:old", ben.folder, 1, false);
    await ben.daemon.handle("availability", { availability: "available" });
    await until(async () => (await read(ana, thread.id)).messages.at(-1)!.move === "escalate");
    expect(ben.runs).toHaveLength(0);
  });
  it("without a repo, and for named actions, any folder will do", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.projects.shop!.actions = { hi: { command: ["echo", "hi"], description: "", parameters: {}, seconds: 5 } };
    const { thread } = await ana.hub.send("shop", { to: "ben", kind: "request", text: "restart staging" });
    expect(thread.repo).toBeNull();
    await settled(ana, thread.id, "answered");
    expect(await evidence(ana, thread.id)).toBe("a.ts:1");
    const action = await ask(ana, "ben", "say hi", { kind: "request", action: { name: "hi" }, cwd: checkout(ana, "web") });
    expect(action.thread.messages.at(-1)).toMatchObject({ move: "answer", text: "hi", evidence: "Ran: hi" });
  });
  it("the remote's name counts, in any case, and the closest match wins", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const mine = checkout(ben, "my-copy", "git@host:team/Web.git");
    ben.config.projects.shop!.folders.push(mine);
    const cwd = checkout(ana, "web");
    const { thread } = await ask(ana, "ben", "rename the button", { kind: "request", cwd });
    expect([thread.status, thread.messages.at(-1)!.evidence]).toEqual(["answered", "a.ts:1"]);
    const exact = checkout(ben, "web");
    ben.config.projects.shop!.folders.push(exact);
    await ask(ana, "ben", "and the other one", { kind: "request", cwd });
    expect(ben.runs.map((r) => r.folder)).toEqual([mine, exact]);
  });
});
