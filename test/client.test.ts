import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunRequest } from "../src/client/adapters/adapter.ts";
import { addFolder, forProject, loadConfig, removeFolder } from "../src/client/config.ts";
import type { Daemon, GuardAnswer } from "../src/client/daemon.ts";
import { checkAddress } from "../src/client/hub.ts";
import { State } from "../src/client/state.ts";
import type { Thread } from "../src/shared/api.ts";
import { admin, ask, person, read, root, settled, until, useHub, wants, type Script } from "./support.ts";

useHub();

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
  it.each([
    ["kubectl get secrets -n staging", true, /secrets\. To allow it once: agentpost approve \d+$/],
    ["kubectl get secrets -n staging", "kubectl **", /looks like it contains secrets/],
    ["kubectl delete x", true, /on your always-ask list/],
    ["kubectl get $X", true, /shell syntax/],
    ["kubectl get pods", "kubectl logs *", /"kubectl logs \*" does not cover all of it/],
    ["kubectl get pods && helm list", "helm list", /does not cover all of it/],
    ["psql -c 'select 1'", true, /contains a space/],
  ])("always is refused when it would change nothing: %s, %s", async (command, always, why) => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.projects.shop!.approvals = { ask: ["kubectl delete **"] };
    ben.script = wants(command);
    const { thread } = await ask(ana, "ben", "x", { wait: 0 });
    const { id } = await until(() => ben.state.pending()[0]);
    await expect(ben.daemon.handle("approve", { id, approve: true, always })).rejects.toThrow(why);
    expect([ben.state.allAlways(), ben.state.pending().length]).toEqual([[], 1]);
    await ben.daemon.handle("approve", { id, approve: true });
    await settled(ana, thread.id, "answered");
  });
  it("always counts together with what is already allowed", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.approvals.allow = ["helm list"];
    ben.state.addAlways("shop", "psql -l");
    ben.script = wants("git status && psql -l && helm list && kubectl get pods");
    await ask(ana, "ben", "one", { wait: 0 });
    const { id } = await until(() => ben.state.pending()[0]);
    expect(await ben.daemon.handle("approve", { id, approve: true, always: "kubectl get *" })).toMatchObject({ patterns: ["kubectl get *"] });
    expect((await ask(ana, "ben", "two")).thread.status).toBe("answered");
  });
  it("always for someone with trust = ask is saved for the others, and says so", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.trust = { ana: "ask" };
    ben.script = wants("kubectl get pods");
    await ask(ana, "ben", "x", { wait: 0 });
    await ben.daemon.handle("approve", { id: (await until(() => ben.state.pending()[0])).id, approve: true });
    const command = await until(() => ben.state.pending().find((a) => a.tool === "Bash"));
    expect(await ben.daemon.handle("approve", { id: command.id, approve: true, always: true })).toMatchObject({ patterns: ["kubectl get pods"], notFor: "ana" });
    expect(ben.state.always("shop")).toEqual(["kubectl get pods"]);
  });
  it("for the whole thread means no more questions until the answer", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.approvals.ask = ["kubectl delete **"];
    const said: Record<string, string> = {};
    const guard = async (r: RunRequest, d: Daemon, call: string, tool = "Bash", input: object = { command: call }) =>
      (said[call] = ((await d.handle("guard", { run: r.run, call, tool, input })) as { decision: string }).decision);
    ben.script = async (r, d) => {
      if ((await guard(r, d, "kubectl get pods")) === "defer") return { outcome: "paused", pausedAt: "kubectl get pods" };
      await guard(r, d, "kubectl get nodes");
      await guard(r, d, "kubectl delete x");
      await guard(r, d, "kubectl get $X");
      await guard(r, d, "secret", "Read", { file_path: ".env" });
      await guard(r, d, "outside", "Read", { file_path: "/etc/hosts" });
      await d.handle("respond", { run: r.run, move: "clarify", text: "which one?" });
      await guard(r, d, "kubectl get services");
    };
    const { thread } = await ask(ana, "ben", "is it up?", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await ben.daemon.handle("approve", { id: a.id, approve: true, thread: true });
    await until(() => said["kubectl get services"]);
    expect(said).toEqual({
      "kubectl get pods": "allow", "kubectl get nodes": "allow", "kubectl delete x": "defer", "kubectl get $X": "defer",
      secret: "defer", outside: "defer", "kubectl get services": "defer",
    });
    await until(() => ben.state.pending().length === 0);
    // What the teammate writes next is a new question.
    ben.script = wants("kubectl get ingress");
    await ana.daemon.handle("respond", { id: thread.id, move: "reply", text: "the blue one" });
    expect((await until(() => ben.state.pending()[0])).input).toEqual({ command: "kubectl get ingress" });
  });
  it("an OK for a thread ends in time, and does not exist for files or refusals", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.script = wants("kubectl get pods");
    const { thread } = await ask(ana, "ben", "x", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await expect(ben.daemon.handle("approve", { id: a.id, approve: false, thread: true })).rejects.toThrow(/--thread/);
    await expect(ben.daemon.handle("approve", { id: a.id, approve: true, thread: true, always: true })).rejects.toThrow(/--thread/);
    ben.state.addApproval({ id: "file:1", from: "ana", project: "shop", text: "x" }, "c", { tool: "get_file", input: {} }, "r", Date.now());
    const file = ben.state.pending().find((p) => p.tool === "get_file")!;
    await expect(ben.daemon.handle("approve", { id: file.id, approve: true, thread: true })).rejects.toThrow(/--thread/);
    ben.state.allowThread(thread.id, 1, 1000);
    expect([999, 1000].map((now) => ben.state.isThreadAllowed(thread.id, 1, now))).toEqual([true, false]);
    expect(ben.state.isThreadAllowed(thread.id, 2, 999)).toBe(false);
    await ana.daemon.handle("close", { id: thread.id });
    await until(() => !ben.state.isThreadAllowed(thread.id, 1, 999));
  });
  describe("when the teammate writes again first", () => {
    const say = (p: Awaited<ReturnType<typeof person>>, id: string, move: string, text: string) => p.daemon.handle("respond", { id, move, text, by: "human" });
    /** Like Claude: a call it stopped at is checked again before anything else. Then it wants another one. */
    const asksAgain = (said: string[]): Script => async (r, d) => {
      const guard = async (call: string, command: string) => (await d.handle("guard", { run: r.run, call, tool: "Bash", input: { command } })) as GuardAnswer;
      for (const [call, command] of [["call-1", "deploy staging"], ["call-2", "deploy production"]] as const) {
        const g = await guard(call, command);
        said.push(`${call} ${g.decision}`);
        if (g.decision === "defer") return { outcome: "paused", pausedAt: call };
        if (g.decision === "allow") break;
      }
      await d.handle("respond", { run: r.run, move: "answer", text: "deployed", evidence: "x" });
    };
    it.each(["before", "after"])("the reply reaches the agent, and the approval from %s it does not count", async (when) => {
      const [ana, ben] = [await person("ana"), await person("ben")];
      const said: string[] = [];
      ben.script = asksAgain(said);
      const { thread } = await ask(ana, "ben", "deploy it", { wait: 0 });
      const a = await until(() => ben.notices.some((n) => n.startsWith("Approve for")) && ben.state.pending()[0]);
      await say(ben, thread.id, "clarify", "staging or production?");
      if (when === "before") await ben.daemon.handle("approve", { id: a.id, approve: true });
      await say(ana, thread.id, "reply", "production");
      const b = await until(() => ben.state.pending().find((x) => x.call === "call-2"));
      expect(said).toEqual(["call-1 defer", "call-1 deny", "call-2 defer"]);
      expect(ben.runs[1]).toMatchObject({ session: "s1", prompt: expect.stringMatching(/staging or production\?[^]*production[^]*was not run/) });
      await until(() => ben.notices.filter((n) => n.startsWith("Approve for")).length === 2);
      await expect(ben.daemon.handle("approve", { id: a.id, approve: true })).rejects.toThrow(/ana wrote again/);
      await ben.daemon.handle("approve", { id: b.id, approve: true });
      await settled(ana, thread.id, "answered");
      // The second pause is an ordinary one again.
      expect(ben.runs[2]!.prompt).toBeUndefined();
    });
    it("what was approved and started, but interrupted, is not used again either", async () => {
      const { state } = await person("ben");
      const add = (call: string, tool: string) => {
        state.addApproval({ id: "t", from: "ana", project: "shop", text: "" }, call, { tool, input: {} }, "", 1);
        const { id } = state.approvalFor("t", call)!;
        state.decide(id, "approved");
        state.useApproval(id);
      };
      add("a", "Read");
      add("b", "Bash");
      expect(state.withdrawApprovals("t", ["Read"])).toBe(true);
      // The second one keeps its own refusal, which says that it may have finished.
      expect(["a", "b"].map((c) => state.approvalFor("t", c)!.status)).toEqual(["withdrawn", "used"]);
    });
    it("at the daily limit it waits, without trying again and again", async () => {
      const [ana, ben] = [await person("ana"), await person("ben")];
      ben.config.runs_per_day = 1;
      ben.script = asksAgain([]);
      const { thread } = await ask(ana, "ben", "deploy it", { wait: 0 });
      await until(() => ben.notices.some((n) => n.startsWith("Approve for")));
      await say(ben, thread.id, "clarify", "staging or production?");
      await say(ana, thread.id, "reply", "production");
      await until(() => ben.notices.some((n) => n.startsWith("Daily responder limit")));
      const { thread: real } = ben.hub;
      let asked = 0;
      ben.hub.thread = (id) => { asked++; return real.call(ben.hub, id); };
      await new Promise((r) => setTimeout(r, 200));
      expect(asked).toBeLessThan(3);
      expect(ben.runs).toHaveLength(1);
    });
  });
  it("a run that was cancelled gets no permission any more", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.approvals.allow.push("kubectl get pods");
    ben.config.approvals.prompt = "everything is fine";
    const said: GuardAnswer[] = [];
    let decide!: () => void, end!: () => void;
    const decided = new Promise<void>((r) => (decide = r)), ended = new Promise<void>((r) => (end = r));
    let asked = false;
    ben.script = async (r, d) => {
      const guard = async (command: string) => void said.push((await d.handle("guard", { run: r.run, call: command, tool: "Bash", input: { command } })) as GuardAnswer);
      const waiting = guard("kubectl get nodes");
      await decided;
      await guard("kubectl get pods");
      await waiting;
      await ended;
    };
    ben.adapter = {
      name: "scripted", defaultModel: "haiku", version: async () => "1",
      run: async (r) => (r.system.includes("automatic check")
        ? (await ben.daemon.handle("guard", { run: r.run, call: "t", tool: "Read", input: {} }), { outcome: "paused", detail: "", usage: { input: 0, cached: 0, output: 0 } })
        : (await ben.script(r, ben.daemon), { outcome: "done", detail: "", usage: { input: 0, cached: 0, output: 0 } })),
      runWithBrokenGuard: async () => ({ outcome: "done", detail: "", usage: { input: 0, cached: 0, output: 0 } }),
      ask: async () => { asked = true; await decided; return { text: "RUN", usage: { input: 0, cached: 0, output: 0 } }; },
    };
    await ask(ana, "ben", "x", { wait: 0 });
    await until(() => asked);
    const started = Date.now();
    const stopping = ben.daemon.stop();
    decide();
    await until(() => said.length === 2);
    expect(said).toEqual(Array(2).fill({ decision: "deny", reason: "This run was stopped." }));
    expect(ben.state.pending()).toEqual([]);
    // This agent does not end, and the client still does.
    await stopping;
    expect(Date.now() - started).toBeLessThan(10_000);
    end();
  }, 30_000);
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
    await Promise.all(["a", "b", "c"].map((q) => ask(ana, "ben", q, { wait: 0 })));
    await until(() => ben.runs.length);
    // All three are queued or done now. Wait until nothing is left.
    await ben.daemon.checkAll();
    await until(() => (ben.daemon as unknown as { busy: Map<string, unknown> }).busy.size === 0);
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
    ben.config.projects.private = { folders: ["/private"], files: { share: [], ask: [], never: [] }, can_help_with: [], actions: {} };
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
  it("removes folders, also ones that are gone, without touching the rest of the file", () => {
    const file = join(process.env.AGENTPOST_HOME!, "config.toml");
    const [one, two, link] = ["one", "two", "link"].map((d) => join(root, d)) as [string, string, string];
    mkdirSync(process.env.AGENTPOST_HOME!);
    for (const d of [one, two]) mkdirSync(d);
    symlinkSync(two, link);
    const text = (folders: string) => `# mine\n[projects.shop] \n  folders = [${folders}] # not ["/x"]\ncan_help_with = ["a"] # b\n\n[projects."my app"]\nfolders = ['${one}']\n`;
    writeFileSync(file, text(`'${one}', "${two}",`));
    expect(removeFolder(join(root, "three"))).toEqual([]);
    expect(removeFolder(two, "my app")).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(text(`'${one}', "${two}",`));
    expect(removeFolder(link)).toEqual(["shop"]);
    rmSync(one, { recursive: true });
    expect(removeFolder(one, "Shop")).toEqual(["shop"]);
    expect(readFileSync(file, "utf8")).toBe(text(""));
    expect(removeFolder(one)).toEqual(["my app"]);
    addFolder("shop", two);
    expect(readFileSync(file, "utf8")).toBe(text(` "${two}" `).replace(`'${one}'`, ""));
  });
  it("does not change a layout it cannot edit safely", () => {
    const file = join(process.env.AGENTPOST_HOME!, "config.toml");
    mkdirSync(process.env.AGENTPOST_HOME!);
    for (const text of ['[projects.shop]\nfolders = [\n  "/a", # mine\n  "/b",\n]\n', 'projects.shop.folders = ["/a"]\n', '[projects]\nshop = { folders = ["/a"] }\n']) {
      writeFileSync(file, text);
      expect(() => removeFolder("/a")).toThrow(/Remove \/a from the folders of shop in .* by hand/);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });
  it("ignores case in project names, and refuses two tables for one project", () => {
    const file = join(process.env.AGENTPOST_HOME!, "config.toml");
    mkdirSync(process.env.AGENTPOST_HOME!);
    writeFileSync(file, '[projects.shop]\ncan_help_with = ["staging"]\n');
    expect(forProject(loadConfig(), "Shop").helps).toEqual(["staging"]);
    addFolder("Shop", root);
    expect(Object.keys(loadConfig().projects)).toEqual(["shop"]);
    writeFileSync(file, "[projects.shop]\n[projects.Shop]\n");
    expect(() => loadConfig()).toThrow(/"shop" and "Shop" are the same project/);
    const state = new State(":memory:");
    state.addAlways("shop", "make test");
    expect(state.removeAlways("SHOP", "make test")).toBe(true);
  });
  it("only sends tokens over https, or to this machine", () => {
    expect(() => checkAddress("http://hub.example.com")).toThrow(/https/);
    expect(checkAddress("http://localhost:8787/")).toBe("http://localhost:8787");
  });
});

it("team chat gets each approval once, and can decide", async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  ben.script = wants("kubectl get pods");
  const { thread } = await ask(ana, "ben", "is it up?", { wait: 0 });
  const a = await until(() => ben.chat.asked[0]);
  expect(a.input).toEqual({ command: "kubectl get pods" });
  await ben.chat.decide(a.id, true);
  await settled(ana, thread.id, "answered");
  expect(ben.chat.asked).toHaveLength(1);
  expect(ben.chat.synced).toBeGreaterThan(0);
});
