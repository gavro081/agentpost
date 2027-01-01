import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeSimilar } from "../src/client/prompts.ts";
import type { Thread } from "../src/shared/api.ts";
import { isSimilar } from "../src/shared/rules.ts";
import { admin, ask, person, until, useHub, wants } from "./support.ts";

useHub();

describe("past answers", () => {
  const first = "Which environment variable turns on the staging cache?";
  const similar = "what is the environment variable that turns on staging cache";
  it("a similar question shows the earlier answer first", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ask(ana, "ben", first);
    const r = (await ask(ben, "ana", similar)) as unknown as { similar: Thread[] };
    expect(r.similar[0]!.messages.at(-1)!.text).toBe("42");
    expect(ana.runs).toHaveLength(0);
    expect((await ask(ben, "ana", similar, { force: true })).thread.status).toBe("answered");
    expect((await ask(ana, "ben", first)).duplicate).toBe(true);
  });
  it("the same question about another repo shows the earlier answer instead of returning it as asked", async () => {
    const [ana] = [await person("ana"), await person("ben")];
    await ask(ana, "ben", first);
    const web = join(ana.folder, "..", "web");
    mkdirSync(web);
    execFileSync("git", ["init", "-q"], { cwd: web });
    writeFileSync(join(web, ".agentpost.toml"), `project = "shop"\n`);
    const r = (await ask(ana, "ben", first, { cwd: web })) as unknown as { similar: Thread[] };
    expect(describeSimilar(r.similar, Date.now())).toContain("repo shop");
    const forced = await ask(ana, "ben", first, { cwd: web, force: true });
    expect(forced.thread.repo).toBe("web");
    // Now this repo has its own answer.
    expect(await ask(ana, "ben", first, { cwd: web })).toMatchObject({ duplicate: true, thread: { id: forced.thread.id } });
  });
  it("search stays inside the project and survives odd input", async () => {
    admin.createProject("other");
    admin.createAccount("eve");
    admin.addMember("other", "eve");
    const [ana, eve] = [await person("ana"), await person("eve", "other"), await person("ben")];
    await ask(ana, "ben", first);
    const search = (p: typeof ana, text: string) => p.daemon.handle("search", { cwd: p.folder, text }) as Promise<Thread[]>;
    expect(await search(ana, "staging cache")).toHaveLength(1);
    expect(await search(eve, "staging cache")).toHaveLength(0);
    for (const odd of ['"', "a OR", "NEAR(x y", "question:cache*", "", "🙂", "-- ' ;"]) await search(ana, odd);
  });
  it("a reopened thread is no longer offered", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const { thread } = await ask(ana, "ben", first);
    await ben.daemon.handle("availability", { availability: "hold" });
    await ana.daemon.handle("reopen", { id: thread.id });
    expect(await ana.daemon.handle("search", { cwd: ana.folder, text: "staging cache" })).toEqual([]);
  });
  it("tells similar from different", () => {
    expect(isSimilar(first, similar)).toBe(true);
    expect(isSimilar(first, "Who can restart the billing worker?")).toBe(false);
    expect(isSimilar("deploy?", "deploy?")).toBe(false);
  });
});

describe("the owner's notes", () => {
  it("an answer given by the owner reaches the next responder", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = async (r, d) => void (await d.handle("respond", { run: r.run, move: "escalate", text: "only ben knows" }));
    const { thread } = await ask(ana, "ben", "Which region hosts the billing database?");
    await ben.daemon.handle("respond", { id: thread.id, move: "answer", text: "Frankfurt since March", by: "human" });
    await ben.daemon.handle("remember", { id: thread.id });
    await ask(ana, "ben", "Is the billing database replicated?");
    await ask(ana, "ben", "What colour is the logo?");
    expect(ben.runs[1]!.prompt).toContain("Frankfurt since March");
    expect(ben.runs[2]!.prompt).not.toContain("Frankfurt");
    await expect(ana.daemon.handle("remember", { id: thread.id })).rejects.toThrow(/no answer of yours/);
  });
});

describe("the approval prompt", () => {
  it("decides only about what no rule covers, and asks when unsure", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.approvals.prompt = "reading staging logs is fine";
    ben.config.approvals.ask = ["kubectl delete **"];
    const asked: string[] = [];
    ben.judge = (prompt) => { asked.push(prompt); return prompt.includes("logs web") ? "RUN" : "I think RUN is fine"; };
    ben.script = wants("kubectl logs web");
    expect((await ask(ana, "ben", "one")).thread.status).toBe("answered");
    for (const [i, command] of ["kubectl logs api", "kubectl delete pod x", "cat .env", "kubectl logs web > x"].entries()) {
      ben.script = wants(command);
      await ask(ana, "ben", `next ${i}`, { wait: 0 });
      const a = await until(() => ben.state.pending()[0]);
      expect(a.input.command).toBe(command);
      await ben.daemon.handle("approve", { id: a.id, approve: false });
      await until(() => ben.state.pending().length === 0);
    }
    expect(asked).toHaveLength(2);
    expect(ben.state.usageSince(0)).toMatchObject([{ sender: "ana", model: "haiku" }]);
  });
  it("a failing model means asking", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.approvals.prompt = "anything";
    ben.judge = () => { throw new Error("overloaded"); };
    ben.script = wants("kubectl get pods");
    await ask(ana, "ben", "one", { wait: 0 });
    await until(() => ben.state.pending()[0]);
  });
});
