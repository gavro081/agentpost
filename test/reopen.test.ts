import { describe, expect, it } from "vitest";
import { answerPrompt, continuePrompt } from "../src/client/prompts.ts";
import type { Message, Thread } from "../src/shared/api.ts";
import { ask, person, read, settled, until, useHub } from "./support.ts";

useHub();

describe("reopening", () => {
  it("tells the next responder that the answer was rejected, and why", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const { thread } = await ask(ana, "ben", "Which port?");
    expect(ben.runs[0]!.prompt).not.toContain("rejected");
    await expect(ana.daemon.handle("reopen", { id: thread.id, text: "password=hunter2hunter2 is wrong, see AKIAIOSFODNN7EXAMPLE" })).rejects.toThrow(/Not sent/);
    expect((await read(ana, thread.id)).status).toBe("answered");

    await ana.daemon.handle("reopen", { id: thread.id, text: "That is the port of the other service." });
    await until(() => ben.runs.length === 2);
    expect(ben.runs[1]!.prompt).toContain("That is the port of the other service.");
    expect(ben.runs[1]!.prompt).toMatch(/was rejected.*ana says why/);
    await settled(ana, thread.id, "answered");

    await ana.daemon.handle("reopen", { id: thread.id });
    await until(() => ben.runs.length === 3);
    expect(ben.runs[2]!.prompt).toMatch(/was rejected.*did not say why/);
  });
  it("stops a run when the reopened thread is closed", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    const { thread } = await ask(ana, "ben", "Which port?");
    let stopped = false;
    ben.script = (r) => new Promise((done) => r.signal.addEventListener("abort", () => { stopped = true; done(); }));
    await ben.daemon.handle("reopen", { id: thread.id, text: "My agent was wrong." });
    await until(() => ben.runs.length === 2);
    await ana.daemon.handle("close", { id: thread.id });
    await until(() => stopped);
  });
  it("says so when an older hub did not keep the text", async () => {
    const [ana] = [await person("ana"), await person("ben")];
    const { thread } = await ask(ana, "ben", "Which port?");
    const { reopen } = ana.hub;
    ana.hub.reopen = (id) => reopen(id);
    await expect(ana.daemon.handle("reopen", { id: thread.id, text: "Wrong." })).rejects.toThrow(/open again, but your text was not saved/);
  });
});

describe("prompts after a rejected answer", () => {
  const m = (move: Message["move"], by: Message["by"] = "agent"): Message => ({
    seq: 0, side: move === "open" || move === "reply" ? "sender" : "receiver", author: move === "open" || move === "reply" ? "ana" : "ben", by, move, text: `the ${move}`, at: 0,
  });
  const t = (...messages: Message[]) => ({ kind: "question", state: { status: "open" }, messages }) as unknown as Thread;
  it("a continued conversation is told once", () => {
    // The session ended before its own answer was counted, or right after it.
    for (const handled of [1, 2]) expect(continuePrompt(t(m("open"), m("answer")), handled)).toMatch(/rejected.*did not say why/);
    expect(continuePrompt(t(m("open"), m("answer"), m("reply", "human")), 2)).toMatch(/the reply[^]*rejected.*ana says why/);
    expect(continuePrompt(t(m("open"), m("answer"), m("clarify"), m("reply")), 3)).not.toContain("rejected");
    expect(continuePrompt(t(m("open"), m("clarify"), m("reply")), 2)).not.toContain("rejected");
  });
  it("a new one is always told", () => {
    expect(answerPrompt(t(m("open"), m("decline"), m("clarify"), m("reply")), "/x", undefined, [])).toMatch(/earlier refusal.*rejected/);
  });
});
