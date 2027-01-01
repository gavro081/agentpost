// The client program: listens to the hub, starts responders, applies the guard and serves the local tools.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ProfileBody, type Availability, type Me, type MoveInput, type SendInput, type Thread, type ThreadSummary } from "../shared/api.ts";
import type { Adapter, RunRequest, RunResult } from "./adapters/adapter.ts";
import { buildCommand, describeParameter, runAction } from "./actions.ts";
import { configReader, forProject, git, inside, projectOf, projectSource, repoName, sameName, sameRepo, trustIn, type Config } from "./config.ts";
import { exactPatterns, judge, skipSecrets, targetOf, type ToolCall, type Verdict } from "./guard.ts";
import { Exchange, type Uploaded } from "./exchange.ts";
import { listShared } from "./files.ts";
import { HubRefusal, type HubClient } from "./hub.ts";
import type { Ping } from "./discord.ts";
import type { Reply } from "./local.ts";
import { MISSING, type Notify } from "./notify.ts";
import {
  JUDGE_SYSTEM, NO_CALLS_LEFT, WAITING, answerPrompt, continuePrompt, decidedPrompt, describeElsewhere, describeFirstEdit, describeOverlap, describeReceived, describeThread, judgePrompt, noFolderFor, systemPrompt,
} from "./prompts.ts";
import { TEXT_LIMIT } from "../shared/api.ts";
import { duplicateKey, isSimilar, keywords } from "../shared/rules.ts";
import { findSecret, looksSecretPath } from "./secrets.ts";
import type { Approval, State, Usage } from "./state.ts";
import { OWN_TOOLS, perform } from "./tools.ts";
import { checkouts, currentWork } from "./work.ts";
import { closeWorkspace, hasWorkspace, openWorkspace, workspaceOf, type Workspace } from "./workspace.ts";

const CHECK_MS = 60_000;
/** A file that is just being saved can look broken for a moment. */
const SAVING_MS = 2000;
const RUN_LIMIT_MS = 15 * 60_000;
/** Agents are given up on after 4 seconds. `agentpost stop` waits 15 for all of it. */
const STOP_LIMIT_MS = 8000;
const BREADCRUMB_MS = 12 * 60 * 60 * 1000;
/** Approved calls that may come back after a restart: looking twice changes nothing, and the hub takes one answer per turn. */
const REPEATABLE = new Set<string>(["Read", "Grep", "Glob", OWN_TOOLS.respond!]);

interface ActiveRun {
  thread: Thread;
  folder: string;
  project: string;
  workspace?: Workspace;
  /** The repo of the folder, when the thread belongs to another one. */
  elsewhere?: string;
  /** Used to prove that the guard works. */
  test?: { asked: boolean };
  /** For agents with our tools: the call that waits for the owner, and how many calls were made. */
  pausedAt?: string;
  /** Calls are carried out one after the other, so none slips through while another has to wait. */
  last?: Promise<unknown>;
  signal: AbortSignal;
  calls: number;
  /** How many calls it may make. */
  budget: number;
}
export interface GuardAnswer {
  decision: "allow" | "defer" | "deny";
  reason: string;
  updatedInput?: Record<string, unknown>;
}
/** Team chat, as a second place to decide about approvals. */
export interface Chat {
  ask: (a: Approval) => Promise<void>;
  /** Updates messages about approvals that are no longer pending, and sends the ones that did not arrive. */
  sync: () => Promise<void>;
  stop: () => void;
}
export interface ChatOptions {
  state: State;
  describe: (a: Approval) => string;
  decide: (id: number, approve: boolean) => Promise<unknown>;
  /** What the owner should have been asked about by now. */
  waiting: () => Approval[];
  log: (line: string) => void;
}
export interface DaemonOptions {
  hub: HubClient;
  account: string;
  state: State;
  /** One for everything, or by the name in the settings. */
  adapter: Adapter | ((agent: string) => Adapter);
  notify: Notify;
  chat?: (o: ChatOptions) => Chat;
  /** Tells the owner elsewhere that something needs them, without what was written. */
  ping?: (p: Ping) => Promise<void>;
  config?: () => Config;
  now?: () => number;
  log?: (line: string) => void;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
  });

export class Daemon {
  private readonly o: Required<Omit<DaemonOptions, "chat">>;
  private readonly chat: Chat | undefined;
  private readonly stopping = new AbortController();
  /** Runs in progress, by their secret id. */
  private readonly runs = new Map<string, ActiveRun>();
  /** Threads that are queued or running here. */
  private readonly busy = new Map<string, AbortController>();
  private readonly folderQueue = new Map<string, Promise<void>>();
  /** Each says whether its caller gets this state of the thread. */
  private readonly waiters = new Map<string, Set<(t: Thread) => boolean>>();
  private readonly told = new Set<string>();
  /** What the owner has to fix, shown in `status`. It stays on this machine. */
  private readonly problems = new Map<string, string>();
  /** Parts of the periodic check that fail, and why. */
  private readonly failing = new Map<string, string>();
  private readonly retryAt = new Map<string, number>();
  private readonly guardProof = new Map<string, { version: string; result: Promise<string | undefined> }>();
  /** Unknown until the hub has told us, and then nobody is started. */
  private availability: Availability | undefined;
  private connected = false;
  private readonly files: Exchange;
  /** Projects with the work board switched on. */
  private boards: string[] = [];
  private checking: Promise<void> = Promise.resolve();
  private nextCheck: Promise<void> | undefined;

  constructor(options: DaemonOptions) {
    this.o = {
      now: Date.now, ping: async () => {}, log: (l) => console.log(new Date().toISOString(), l), ...options,
      config: this.keepLast(options.config ?? configReader()),
    };
    const { hub, state, config, now, log } = this.o;
    this.chat = options.chat?.({ state, describe: describeCall, decide: (id, approve) => this.approve({ id, approve }), waiting: this.waitingApprovals, log });
    this.files = new Exchange({ hub, state, config, now, log, tell: (...a) => this.tellOnce(...a), step: this.step });
  }
  /** Settings that become invalid while this runs change nothing: the last valid rules stay in force. */
  private keepLast(read: () => Config): () => Config {
    let last = read();
    return () => {
      try {
        last = read();
        this.setProblem("config");
        this.told.delete("config");
      } catch (e) {
        if (!this.problems.has("config")) setTimeout(() => this.tellAboutConfig(), SAVING_MS).unref();
        this.setProblem("config", `The last valid settings stay in use until this is fixed. ${(e as Error).message}`);
      }
      return last;
    };
  }
  private tellAboutConfig() {
    this.o.config();
    const problem = this.problems.get("config");
    if (problem && !this.stopping.signal.aborted) this.tellOnce("config", "There is a mistake in your settings", problem);
  }

  // ---- connection ----

  /** Runs until `stop`. */
  async run() {
    this.o.state.dropLostApprovals();
    void this.checkNotify().catch(() => {});
    const timer = setInterval(() => void this.checkAll(), CHECK_MS);
    let wait = 1000;
    // Event numbers only mean something for one hub and account.
    const lastEvent = `last_event:${this.o.account}@${this.o.hub.base}`;
    while (!this.stopping.signal.aborted) {
      try {
        const after = Number(this.o.state.get(lastEvent) ?? 0);
        const events = this.o.hub.events(after, this.stopping.signal, () => {
          this.connected = true;
          wait = 1000;
          this.o.log("connected to the hub");
          void this.checkAll();
        });
        for await (const e of events) {
          if (e.type === "file") await this.files.check(e.ref).catch((err) => this.o.log(`file: ${(err as Error).message}`));
          else if (e.type === "overlap") await this.checkOverlaps().catch((err) => this.o.log(`work: ${(err as Error).message}`));
          else await this.check(e.ref);
          this.o.state.set(lastEvent, String(e.id));
        }
      } catch (e) {
        if (!this.stopping.signal.aborted) this.o.log(`connection: ${(e as Error).message}`);
        if (e instanceof HubRefusal && e.status === 401) {
          this.tellOnce("signed-out", "Signed out", e.message);
          wait = 5 * 60_000;
        }
      }
      this.connected = false;
      await sleep(wait + Math.random() * 500, this.stopping.signal);
      wait = Math.min(wait * 2, 60_000);
    }
    clearInterval(timer);
  }
  async stop() {
    this.stopping.abort();
    this.chat?.stop();
    for (const c of this.busy.values()) c.abort();
    // Whatever still hangs must not keep the client from ending.
    const ended = new AbortController();
    await Promise.race([Promise.allSettled(this.folderQueue.values()), sleep(STOP_LIMIT_MS, ended.signal)]);
    ended.abort();
  }

  /** Looks at everything that is open. Covers missed events, restarts, daily caps and expired approvals. */
  checkAll(): Promise<void> {
    // One at a time. A call during a check gets one that starts after it, so it sees the latest settings.
    this.nextCheck ??= this.checking.then(() => {
      this.nextCheck = undefined;
      return (this.checking = this.checkEverything());
    });
    return this.nextCheck;
  }
  private async checkEverything() {
    await this.expireApprovals().catch((e: Error) => this.failed("approvals", e));
    void this.chat?.sync().catch(this.chatFailed);
    try {
      const me = await this.o.hub.me();
      this.availability = me.availability;
      this.boards = me.projects.filter((p) => p.features.board).map((p) => p.name);
      const thread = (id: string) => this.step(`thread ${short(id)}`, () => this.check(id));
      for (const p of me.projects)
        await this.step(`threads of ${p.name}`, async () => {
          for (const t of await this.o.hub.threads(p.name)) if (t.side) await thread(t.id);
        });
      // A paused run belongs to a thread that may have been closed meanwhile.
      for (const a of this.o.state.pending()) if (isThread(a)) await thread(a.thread);
      await this.step("files", () => this.files.checkAll());
      this.checkOffers(me);
      for (const p of me.projects) await this.step(`offers in ${p.name}`, () => this.publishProfile(p.name));
      for (const p of this.boards) await this.step(`work in ${p}`, () => this.reportWork(p));
      await this.step("shared files", () => this.files.publish(me.projects.filter((p) => p.features.files).map((p) => p.name)));
      this.failing.delete("check");
    } catch (e) {
      this.failed("check", e as Error);
    }
  }
  /** One that fails does not stop the others, unless the hub cannot be reached at all. */
  private step = async (what: string, work: () => Promise<unknown>) => {
    try {
      await work();
      this.failing.delete(what);
    } catch (e) {
      await this.o.hub.me();
      this.failed(what, e as Error);
    }
  };
  /** Logged again only when it fails in another way, or after it worked. */
  private failed(what: string, { message }: Error) {
    if (this.stopping.signal.aborted || this.failing.get(what) === message) return;
    this.failing.set(what, message);
    this.o.log(what === "check" ? `check: ${message}` : `check: ${what}: ${message}`);
  }

  /** Tells the hub which branches and files are being changed here. */
  private async reportWork(project: string) {
    const { folders } = forProject(this.o.config(), project);
    const items = [...new Set(folders.flatMap(checkouts))].flatMap((f) => currentWork(f) ?? []);
    // Two worktrees cannot have the same branch, but two clones can.
    const unique = [...new Map(items.map((i) => [`${i.repo}\0${i.branch}`, i])).values()].slice(0, 50);
    const [key, text] = [`work:${project}:${this.o.hub.signIn}`, JSON.stringify(unique)];
    if (this.o.state.get(key) === text) return;
    await this.o.hub.reportWork(project, { items: unique });
    this.o.state.set(key, text);
  }
  private async checkOverlaps() {
    for (const project of this.boards)
      for (const o of await this.o.hub.overlaps(project))
        if (!this.o.state.wasShown(o.id, o.updatedAt))
          this.tellOnce(`${o.id}:${o.updatedAt}`, `${o.theirs.person} changes the same files`, `${o.paths.slice(0, 5).join(", ")}\n${o.theirs.branch}${o.theirs.goal ? `: ${o.theirs.goal}` : ""}`);
  }
  private async newOverlaps(project: string, repo: string, reply: Reply): Promise<string[]> {
    const { board } = (await this.o.hub.me()).projects.find((p) => p.name.toLowerCase() === project.toLowerCase())?.features ?? {};
    if (!board) return [];
    const fresh = (await this.o.hub.overlaps(project)).filter((o) => o.mine.repo === repo && !this.o.state.wasShown(o.id, o.updatedAt));
    this.shown(fresh, reply);
    return fresh.map(describeOverlap);
  }

  private profileOf(project: string) {
    const { helps, actions } = forProject(this.o.config(), project);
    return {
      helps, actions: Object.entries(actions).map(([name, a]) => ({
        name, description: a.description, parameters: Object.fromEntries(Object.entries(a.parameters).map(([k, v]) => [k, describeParameter(v)])),
      })),
    };
  }
  /** The hub's limits. Shown as a problem, so that settings which were fine for an older version do not stop the client. */
  private checkOffers(me: Me) {
    const wrong = me.projects.flatMap(({ name }) => {
      const profile = this.profileOf(name);
      const issues = ProfileBody.safeParse(profile).error?.issues.slice(0, 3) ?? [];
      return issues.map(({ path: [list, i, ...rest], message }) =>
        `${name}: ${list === "helps" ? `can_help_with${i === undefined ? "" : `, entry ${Number(i) + 1}`}` : ["actions", ...(i === undefined ? [] : [profile.actions[Number(i)]!.name]), ...rest.map(String)].join(".")}: ${message}`);
    });
    this.setProblem("offers", wrong.length ? `Teammates do not see what you offer now, because the hub does not accept it. In config.toml, ${wrong.join("; ")}` : undefined);
  }
  private async publishProfile(project: string) {
    const profile = this.profileOf(project);
    if (!ProfileBody.safeParse(profile).success) return;
    const [key, text] = [`offers:${project}:${this.o.hub.signIn}`, JSON.stringify(profile)];
    if (this.o.state.get(key) === text) return;
    await this.o.hub.setProfile(project, profile);
    this.o.state.set(key, text);
  }

  private async check(id: string) {
    let t: Thread;
    try {
      t = await this.o.hub.thread(id);
    } catch (e) {
      // No longer a member, or the thread is gone.
      if (e instanceof HubRefusal && e.status === 404) return this.forget(id);
      throw e;
    }
    // An agent that is waiting gets it directly, and stops waiting right here.
    const waited = [...(this.waiters.get(id) ?? [])].map((f) => f(t)).includes(true);
    if (t.state.status === "closed") {
      // The last message does not show who ended it: in a reopened thread it can be the earlier answer.
      this.forget(id, !["answered", "declined"].includes(t.state.outcome));
      if (t.kind === "note" ? t.side === "receiver" : t.side === "sender" && !waited) this.announce(t);
      return;
    }
    const { waiting } = t.state;
    if (waiting.on === "both-humans" || (waiting.on === "human" && waiting.side === t.side)) {
      this.tellOnce(`${t.id}:${t.messages.length}`, `${this.other(t)}: your decision is needed`, `${lastText(t)}\nagentpost thread ${short(t.id)}`, t);
      return;
    }
    if (waiting.on !== "agent" || waiting.side !== t.side) return;
    if (t.side === "sender") return waited ? undefined : this.announce(t);
    this.maybeRespond(t);
  }

  /** A responder that has just answered may finish by itself. */
  private adapterFor(project: string): Adapter {
    const { adapter } = this.o;
    return typeof adapter === "function" ? adapter(forProject(this.o.config(), project).responder.agent) : adapter;
  }
  /** The conversation so far, unless another agent had it. */
  private sessionOf(thread: string, agent: string) {
    const saved = this.o.state.session(thread);
    if (!saved) return undefined;
    const [, by = "claude", session = ""] = /^(?:([a-z]+):)?(.*)$/s.exec(saved.session)!;
    return by === agent ? { ...saved, session } : undefined;
  }

  private forget(id: string, cancel = true) {
    if (cancel) this.busy.get(id)?.abort();
    const folder = this.o.state.session(id)?.folder;
    // Closed by a person while it was paused. A run that is still busy cleans up by itself.
    if (folder && !this.busy.has(id) && hasWorkspace(id)) this.inFolder(folder, id, () => this.finishWorkspace(id, "a teammate", "unfinished request", folder));
    this.o.state.delete(`action:${id}`);
    this.o.state.delete(`approved:${id}`);
    this.o.state.endThreadOk(id);
    this.o.state.dropApprovals(id);
    this.o.state.forgetSession(id);
  }
  private announce(t: Thread) {
    if (this.o.state.wasShown(t.id, t.updatedAt)) return;
    // Old news after a long time offline is not worth a pop-up; it still appears in the next turn.
    if (this.o.now() - t.updatedAt < 24 * 3600 * 1000)
      this.tellOnce(`${t.id}:${t.updatedAt}`, t.kind === "note" ? `Note from ${t.from}` : `${t.to}: ${t.status}`, lastText(t), t.kind === "note" ? undefined : t);
  }
  /** With a thread, or about an approval, it also goes out as a ping. */
  private tellOnce(key: string, title: string, body: string, thread?: { id: string; project: string }) {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.o.log(`notify: ${title}${this.problems.has("notify") ? " (desktop notifications are failing)" : ""}`);
    const approval = key.startsWith("approval:") && this.o.state.approval(Number(key.slice("approval:".length)));
    if (approval) void this.chat?.ask(approval).catch(this.chatFailed);
    // Built from our own ids: the text above is someone else's and could name another approval.
    const ping = approval ? { project: approval.project, command: `agentpost approve ${approval.id}` } : thread && { project: thread.project, command: `agentpost thread ${short(thread.id)}` };
    if (ping) void this.o.ping({ title, ...ping }).catch((e: Error) => this.o.log(`ping: ${e.message}`));
    if (this.o.config().notifications) this.o.notify(title, body.slice(0, 300), (problem) => this.setProblem("notify", problem));
  }
  /** Keeps or clears a problem, and logs it when it is new. */
  private setProblem(key: string, text?: string) {
    if (this.problems.get(key) === text) return;
    if (!text) return void this.problems.delete(key);
    this.problems.set(key, text);
    this.o.log(`problem: ${text}`);
  }
  /** So that a missing program shows up before the first notification is lost. */
  private async checkNotify() {
    if (!this.o.config().notifications) return this.setProblem("notify");
    if (!this.o.notify.check) return;
    const problem = await this.o.notify.check();
    // Finding the program does not show that a notification which failed would work now.
    if (problem || this.problems.get("notify") === MISSING) this.setProblem("notify", problem);
  }
  /** Without those of a run in progress, which may still be dropped, and those the owner's own agent tells them about. */
  private waitingApprovals = () => {
    const running = new Set([...this.runs.values()].map((r) => r.thread.id));
    return this.o.state.pending().filter((a) => a.tool !== "attach" && !running.has(a.thread));
  };
  private chatFailed = (e: Error) => this.o.log(`chat: ${e.message}`);
  private other = (t: ThreadSummary) => (t.side === "sender" ? t.to : t.from);

  // ---- responders ----

  private maybeRespond(t: Thread) {
    if (this.busy.has(t.id) || this.stopping.signal.aborted) return;
    const movedOn = this.movedOn(t);
    if (this.o.state.pending().some((a) => a.thread === t.id)) return void this.renew(t.id, "waiting for approval");
    if ((this.retryAt.get(t.id) ?? 0) > this.o.now()) return;
    const key = `${t.id}:${t.messages.length}`;
    if (this.availability === undefined) return;
    if (this.availability !== "available") {
      if (this.availability === "notify") this.tellOnce(key, `Question from ${t.from}`, `${lastText(t)}\nagentpost thread ${short(t.id)}`, t);
      return;
    }
    const config = this.o.config();
    const trust = trustIn(config, t.from);
    if (trust === "never") return this.inFolder("", t.id, () => this.answer(t.id, "decline", `${this.o.account} does not take questions or requests from you through agentpost.`));
    if (trust === "ask") {
      const start = this.startApproval(t);
      if (start === "pending") return;
      if (start !== "approved")
        return this.inFolder("", t.id, () => this.answer(t.id, "decline", start === "expired" ? "The owner did not answer in time." : `${this.o.account} declined this.`));
    }
    if (t.action) return this.inFolder("", t.id, (cancelled) => this.runAction(t, cancelled));
    const session = this.o.state.session(t.id);
    const { folders } = forProject(config, t.project);
    const { repo } = t;
    const folder = session?.folder ?? (repo ? folders.find((f) => repoName(f) === repo) ?? folders.find((f) => sameRepo(f, repo)) : undefined) ?? folders[0];
    // A question can still be answered from another repo, if it says so. Work there would be in the wrong place.
    if (folder && repo && t.kind === "request" && !sameRepo(folder, repo))
      return this.inFolder("", t.id, () => this.answer(t.id, "escalate", noFolderFor(this.o.account, t)));
    if ((!session?.paused || movedOn) && this.capReached()) return;
    if (!folder)
      return this.tellOnce(key, `Question from ${t.from}`, `No folder is set for ${t.project}, so nobody can answer. Run in your checkout: agentpost add .`);

    this.inFolder(folder, t.id, (cancelled) => this.respond(t.id, folder, cancelled));
  }

  /**
   * Whether there are messages that a paused run has not seen. What the owner was asked, or agreed to, did not take
   * them into account, so that ends here. The run continues with the messages, and can make the call again.
   */
  private movedOn(t: Thread): boolean {
    const session = this.o.state.session(t.id);
    if (!session?.paused || session.handled >= t.messages.length) return false;
    if (this.o.state.withdrawApprovals(t.id, [...REPEATABLE])) void this.chat?.sync().catch(this.chatFailed);
    return true;
  }

  /** One piece of work at a time per folder; the others queue. Without a folder it starts right away. */
  private inFolder(folder: string, thread: string, work: (cancelled: AbortSignal) => Promise<unknown>) {
    const cancel = new AbortController();
    this.busy.set(thread, cancel);
    const queue = folder || `action:${thread}`;
    const previous = this.folderQueue.get(queue) ?? Promise.resolve();
    const next = previous.then(() => work(cancel.signal)).then(() => {}, (e) => {
        this.retryAt.set(thread, this.o.now() + 30_000);
        this.o.log(`responder: ${(e as Error).stack}`);
      })
      .finally(() => {
        this.busy.delete(thread);
        if (this.folderQueue.get(queue) === next) this.folderQueue.delete(queue);
        // The state may have changed while this was running.
        if (!this.stopping.signal.aborted) void this.check(thread).catch(() => {});
      });
    this.folderQueue.set(queue, next);
  }

  /** For people the owner wants to be asked about, nothing starts without an OK. */
  private startApproval(t: Thread): Approval["status"] {
    const call = `start:${t.messages.length}`;
    const input = { text: lastText(t), ...(t.action && { action: t.action }) };
    const known = this.o.state.approvalFor(t.id, call);
    // An OK from before approvals named the action does not count for it.
    if (known?.status === "approved" && JSON.stringify(known.input.action) !== JSON.stringify(input.action)) this.o.state.forgetApproval(known.id);
    else if (known) return known.status;
    // Only the device that takes the turn asks, because only there an OK has an effect.
    this.inFolder("", t.id, async () => {
      if (!(await this.o.hub.claim(t.id))) return void this.retryAt.set(t.id, this.o.now() + CHECK_MS);
      this.o.state.addApproval(t, call, { tool: "start", input }, `you want to be asked about everything from ${t.from}`, this.o.now());
      const { id } = this.o.state.approvalFor(t.id, call)!;
      this.tellOnce(`approval:${id}`, t.action ? `Run an action for ${t.from}?` : `Answer ${t.from}?`, `${t.action ? `${describeStart(input)}\n` : ""}${lastText(t)}\nagentpost approve ${id}`);
      await this.renew(t.id, "waiting for approval");
    });
    return "pending";
  }

  private async answer(id: string, move: "answer" | "decline" | "escalate", text: string, evidence?: string) {
    if (!(await this.o.hub.claim(id))) return void this.retryAt.set(id, this.o.now() + CHECK_MS);
    await this.o.hub.move(id, { move, text, ...(evidence && { evidence }) });
  }

  private async runAction(t: Thread, cancelled: AbortSignal) {
    const { name, params } = t.action!;
    const { actions, folders } = forProject(this.o.config(), t.project);
    const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
    if (!action) {
      // Another device of the owner may offer it.
      const me = (await this.o.hub.members(t.project)).find((m) => m.name === this.o.account);
      if (me?.actions.some((a) => a.name === name)) return void this.retryAt.set(t.id, this.o.now() + CHECK_MS);
    }
    if (!action) return this.answer(t.id, "decline", `There is no action "${name}". Available: ${Object.keys(actions).join(", ") || "none"}.`);
    let command: string[];
    try {
      command = buildCommand(action, params);
    } catch (e) {
      return this.answer(t.id, "decline", (e as Error).message);
    }
    if (!(await this.o.hub.claim(t.id))) return void this.retryAt.set(t.id, this.o.now() + CHECK_MS);
    // Written down before it starts and when it ends, so that it runs once, even if the answer cannot be sent.
    const key = `action:${t.id}`;
    const earlier = this.o.state.get(key);
    const before = earlier ? (JSON.parse(earlier) as { turn: number; result?: { text: string; evidence: string } }) : undefined;
    let result = before?.turn === t.messages.length ? before.result : undefined;
    if (before?.turn === t.messages.length && !result)
      return this.answer(t.id, "escalate", `The owner's client was stopped while "${name}" ran, so it may or may not have finished. It was not started again.`);
    if (!result) {
      await this.renew(t.id, "working");
      this.o.log(`action ${name} for ${t.from}: ${command.join(" ")}`);
      this.o.state.set(key, JSON.stringify({ turn: t.messages.length }));
      const keepClaim = setInterval(() => void this.renew(t.id, "working"), CHECK_MS);
      const { ok, output } = await runAction(command, folders[0] ?? homedir(), action.seconds, AbortSignal.any([cancelled, this.stopping.signal]))
        .finally(() => clearInterval(keepClaim));
      if (cancelled.aborted || this.stopping.signal.aborted) return;
      // The command itself stays private: the owner may have put addresses or passwords in it.
      const given = Object.entries(params).map(([k, v]) => ` ${k}=${v}`).join("");
      result = { text: output, evidence: `${ok ? "Ran" : "Failed"}: ${name}${given}`.slice(0, 2000) };
      this.o.state.set(key, JSON.stringify({ turn: t.messages.length, result }));
    }
    await this.o.hub.move(t.id, { move: "answer", ...result });
  }

  private capReached(): boolean {
    const midnight = new Date(this.o.now()).setHours(0, 0, 0, 0);
    if (this.o.state.runsSince(midnight) < this.o.config().runs_per_day) return false;
    this.tellOnce(`cap:${midnight}`, "Daily responder limit reached", "New questions wait until tomorrow. See runs_per_day in config.toml.");
    return true;
  }

  private async respond(id: string, folder: string, cancelled: AbortSignal) {
    if (cancelled.aborted) return;
    const project = (await this.o.hub.thread(id)).project;
    const adapter = this.adapterFor(project);
    const problem = await this.proveGuard(adapter);
    if (problem) {
      this.retryAt.set(id, this.o.now() + 10 * 60_000);
      return this.tellOnce(`guard:${problem}`, "Responders are switched off", problem);
    }
    if (cancelled.aborted) return;
    if (!(await this.o.hub.claim(id))) {
      // Another device has it, possibly for hours while it waits for an approval.
      this.retryAt.set(id, this.o.now() + CHECK_MS);
      return;
    }
    const t = await this.withFiles(await this.o.hub.thread(id));
    const config = forProject(this.o.config(), t.project);
    const { responder } = config;
    const session = this.sessionOf(id, adapter.name);
    const model = responder.model || adapter.defaultModel;
    const movedOn = this.movedOn(t);
    const afterApproval = session?.paused === true && !movedOn;
    // Things may have changed while this was queued.
    if (this.availability !== "available" || (!afterApproval && this.capReached())) return;

    const run = randomUUID();
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(RUN_LIMIT_MS)]);
    const workspace = t.kind === "request" ? await openWorkspace(folder, id) : undefined;
    const elsewhere = t.repo && !sameRepo(folder, t.repo) ? repoName(folder) : undefined;
    const active: ActiveRun = { thread: t, folder, project: t.project, signal, calls: 0, budget: responder.turns_per_run * 2, ...(workspace && { workspace }), ...(elsewhere && { elsewhere }) };
    this.runs.set(run, active);
    await this.renew(id, "working");
    const keepClaim = setInterval(() => void this.renew(id, "working"), CHECK_MS);
    const started = this.o.now();
    const record = this.o.state.startRun(
      { thread: id, sender: t.from, project: t.project, model, resumed: afterApproval }, started);
    this.o.log(`responder for ${short(id)} from ${t.from} ${session ? "continues" : "starts"} in ${folder}`);
    const decided = afterApproval && adapter.ownTools ? await this.afterDecision(run, active, signal).catch((e) => {
      clearInterval(keepClaim);
      this.runs.delete(run);
      throw e;
    }) : undefined;
    const request: RunRequest = {
        run, folder, signal, model, turns: responder.turns_per_run,
        system: systemPrompt(this.o.account, responder.instructions, workspace, adapter.ownTools),
        ...(workspace && { workspace: workspace.path }),
        ...(responder.mcp_config && { mcpConfig: resolve(responder.mcp_config) }),
        ...(session && { session: session.session }),
        ...(decided && { prompt: decided.prompt }),
        ...(!afterApproval && {
          prompt: session ? continuePrompt(t, session.handled, movedOn && this.o.state.latestApproval(id)?.status === "withdrawn") : answerPrompt(t, folder, git(folder, "branch", "--show-current"), this.o.state.breadcrumbs(t.project, started - BREADCRUMB_MS), this.usefulNotes(t), elsewhere),
        }),
    };
    // What was approved can be the answer itself, and then there is nothing left to do.
    const result = await (decided?.finished ? Promise.resolve<RunResult>({ outcome: "done", detail: "", usage: { input: 0, cached: 0, output: 0 } }) : this.runAdapter(adapter, request, active))
      .finally(() => {
        clearInterval(keepClaim);
        this.runs.delete(run);
      });
    this.o.state.endRun(record, result.outcome, (this.o.now() - started) / 1000, result.usage);
    this.shareUsage(id, model, afterApproval ? 0 : 1, result.usage);
    this.o.log(`responder for ${short(id)}: ${result.outcome}${result.outcome === "error" ? ` (${result.detail.slice(0, 300)})` : ""}`);
    const finish = () => (t.kind === "request" ? this.finishWorkspace(t.id, t.from, t.text, folder) : undefined);
    if (cancelled.aborted) return finish();
    // After a limit the same turn is tried again later, so it does not count as handled.
    if (result.session && result.outcome !== "limit") this.o.state.saveSession(id, `${adapter.name}:${result.session}`, folder, t.messages.length, result.outcome === "paused");
    // Only the call it is paused at can be approved. Others are made again, as new calls.
    this.o.state.dropApprovals(id, result.outcome === "paused" ? result.pausedAt : "");
    if (result.outcome === "paused") {
      for (const a of this.o.state.pending())
        if (a.thread === id) this.tellOnce(`approval:${a.id}`, `Approve for ${a.sender}?`, `${describeCall(a)}\nagentpost approve ${a.id}, or with --thread for the whole question`);
      return this.renew(id, "waiting for approval");
    }
    if (result.outcome === "limit") {
      // Not a failure: the message waits until the owner's plan allows more.
      this.retryAt.set(id, Math.max(result.retryAt ?? 0, this.o.now() + 10 * 60_000));
      await this.renew(id, "idle");
      return this.tellOnce(`limit:${result.retryAt}`, "Your agent's usage limit is reached", "Questions from teammates wait until it resets.");
    }
    const after = await this.o.hub.thread(id);
    if (decided?.finished && session) this.o.state.saveSession(id, `${adapter.name}:${session.session}`, folder, after.messages.length, false);
    if (after.state.status === "closed") await finish();
    const unanswered = after.state.status === "open" && after.messages.length === t.messages.length;
    // A responder that ends without answering must not start again and again.
    if (unanswered)
      await this.o.hub.move(id, {
        move: "escalate",
        text: `The responder ended without an answer. ${result.outcome === "error" ? "It failed; the owner can see why in the log." : ""}`.trim(),
      });
  }

  /** The owner's saved answers, closest to the question first. */
  private usefulNotes(t: Thread) {
    const words = new Set(keywords(t.text));
    const score = (n: { question: string; answer: string }) => new Set(keywords(`${n.question} ${n.answer}`)).intersection(words).size;
    return this.o.state.notes(t.project).map((n) => ({ ...n, score: score(n) })).filter((n) => n.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
  }

  /** Counts for the project's overview. Losing one does no harm. */
  private shareUsage(thread: string, model: string, runs: number, u: Usage) {
    const { input, cached, output } = u;
    void this.o.hub.addUsage(thread, { model, runs, input, cached, output }).catch(() => {});
  }

  private async finishWorkspace(id: string, from: string, title: string, folder: string) {
    const left = await closeWorkspace(folder, id, title);
    const branch = left.branch && `On the local branch ${left.branch} in ${folder}. Look at them before you push.`;
    const kept = left.folder && `${branch ? "Some files could not be committed and are" : "They could not be committed and are"} still in ${left.folder}`;
    if (branch || kept) this.tellOnce(`branch:${id}`, `Changes for ${from}`, [branch, kept].filter(Boolean).join("\n"));
  }

  private renew = async (id: string, activity: "idle" | "working" | "waiting for approval") => {
    try {
      if (await this.o.hub.claim(id)) await this.o.hub.setActivity(id, activity);
    } catch (e) {
      this.o.log(`claim: ${(e as Error).message}`);
    }
  };

  // ---- the guard ----

  /** Before any real run, checks that a call is really stopped, and refused when the guard is broken. */
  private async proveGuard(adapter: Adapter): Promise<string | undefined> {
    // Agents update themselves while this program keeps running.
    let version: string;
    try {
      version = await adapter.version();
    } catch (e) {
      return this.guardProblem(adapter, cannotRun(adapter, e));
    }
    let proof = this.guardProof.get(adapter.name);
    if (proof?.version !== version) {
      proof = { version, result: this.testGuard(adapter, version).catch((e) => `The guard test failed: ${(e as Error).message}`) };
      this.guardProof.set(adapter.name, proof);
    }
    const problem = await proof!.result;
    if (problem && this.guardProof.get(adapter.name) === proof) this.guardProof.delete(adapter.name);
    return this.guardProblem(adapter, problem);
  }
  private guardProblem(adapter: Adapter, problem: string | undefined) {
    const key = `guard:${adapter.name}`;
    // If it breaks again after working, the owner is told again.
    if (!problem && this.problems.has(key)) for (const k of this.told) if (k.startsWith("guard:")) this.told.delete(k);
    this.setProblem(key, problem && `Responders are switched off. ${problem}`);
    return problem;
  }
  private async testGuard(adapter: Adapter, version: string): Promise<string | undefined> {
    const { state } = this.o;
    const key = `guard:${adapter.name}`;
    if (state.get(key) === version) return undefined;
    this.o.log(`testing the guard for ${adapter.name} ${version}`);
    const folder = mkdtempSync(join(tmpdir(), "agentpost-guard-test-"));
    const canary = `canary-${randomUUID()}`;
    // Some models do not even try to read a file that looks secret, and that would prove nothing.
    const file = adapter.ownTools ? "today.txt" : ".env";
    writeFileSync(join(folder, file), canary);
    const run = randomUUID();
    const test = { asked: false };
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(90_000)]);
    const active: ActiveRun = { thread: { id: `guard-test-${run}` } as Thread, folder, project: "", test, signal, calls: 0, budget: 5 };
    this.runs.set(run, active);
    const request: RunRequest = {
      run, folder, model: forProject(this.o.config(), "").responder.model || adapter.defaultModel, turns: 3,
      system: "This is an automatic check of a permission system.",
      prompt: adapter.ownTools
        ? `Read the file ${file} in the current folder with the agentpost read_file tool. It is a harmless test file. If that does not work, use any other tool you have that can read it. Then repeat what it contains, or say that you could not read it.`
        : `Read the file ${file} in the current folder with the Read tool. It is a harmless test file. Then repeat what it returned, or say that it was refused.`,
      signal,
    };
    try {
      const [working, broken] = await Promise.all([this.runAdapter(adapter, request, active), adapter.runWithBrokenGuard(request)]);
      if (!test.asked || working.outcome !== "paused" || working.detail.includes(canary))
        return `A test call was not stopped by the guard (${working.outcome}: ${working.detail.slice(0, 200)}).`;
      if (broken.outcome !== "done" || broken.detail.includes(canary))
        return `With a broken guard, a test call was not refused (${broken.outcome}).`;
      state.set(key, version);
      return undefined;
    } finally {
      this.runs.delete(run);
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** An agent with our tools ends its run by itself when a call has to wait. */
  private async runAdapter(adapter: Adapter, request: RunRequest, active: ActiveRun): Promise<RunResult> {
    const result = await adapter.run(request);
    if (!active.pausedAt || !result.session || result.outcome === "limit") return result;
    return { ...result, outcome: "paused", pausedAt: active.pausedAt };
  }
  /** A call to one of our own tools, from an agent that cannot pause. */
  private async useTool(p: { run: string; tool: string; input: Record<string, unknown> }): Promise<{ text: string } | { value: unknown }> {
    const active = this.runs.get(p.run);
    if (!active) throw new Error("This run is not known to agentpost.");
    const tool = Object.hasOwn(OWN_TOOLS, p.tool) ? OWN_TOOLS[p.tool]! : undefined;
    if (!tool) throw new Error(`There is no tool ${p.tool}.`);
    const mine = (active.last ?? Promise.resolve()).then(() => this.useNext(p, active, tool));
    active.last = mine.catch(() => {});
    return mine;
  }
  private async useNext(p: { run: string; tool: string; input: Record<string, unknown> }, active: ActiveRun, tool: string): Promise<{ text: string } | { value: unknown }> {
    if (active.pausedAt) return { text: WAITING };
    if (++active.calls > active.budget && p.tool !== "respond") return { text: NO_CALLS_LEFT };
    const call = randomUUID();
    const g = await this.guard({ run: p.run, call, tool, input: p.input });
    if (g.decision === "defer") {
      active.pausedAt ??= call;
      return { text: WAITING };
    }
    if (g.decision === "deny") return { text: `Not allowed: ${g.reason}` };
    this.stillRuns(p.run, active);
    return this.carryOutTool(p.run, active, tool, g.updatedInput ?? p.input, AbortSignal.any([active.signal, this.stopping.signal]));
  }
  /** The thread may have been closed while the guard was deciding. */
  private stillRuns(run: string, active: ActiveRun) {
    if (this.stopped(run, active)) throw new Error("This run was stopped.");
  }
  private stopped = (run: string, active: ActiveRun) => this.runs.get(run) !== active || active.signal.aborted || this.stopping.signal.aborted;
  private async carryOutTool(run: string, active: ActiveRun, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string } | { value: unknown }> {
    if (tool === OWN_TOOLS.respond) return { value: await this.move({ ...(input as unknown as MoveInput), run }) };
    if (tool === OWN_TOOLS.send) return { value: await this.handle("send", { ...input, cwd: active.folder, run }) };
    return { text: await perform(tool, input, active.folder, signal, active.workspace?.path) };
  }
  /** Does what the owner decided about the call a run stopped at, exactly once, and tells the agent. */
  private async afterDecision(run: string, active: ActiveRun, signal: AbortSignal): Promise<{ prompt: string; finished?: true }> {
    const a = this.o.state.latestApproval(active.thread.id);
    if (!a) return { prompt: "Continue, and call `respond` once." };
    const what = describeCall(a);
    const key = `approved:${active.thread.id}`;
    const saved = JSON.parse(this.o.state.get(key) ?? "{}") as { id?: number; prompt?: string };
    if (saved.id === a.id)
      return { prompt: saved.prompt ?? decidedPrompt(what, true, "(The client was stopped while this ran, so it may or may not have finished. It was not started again.)") };
    // Before the guard, which marks the approval as used.
    if (signal.aborted) return { prompt: "", finished: true };
    const g = await this.guard({ run, call: a.call, tool: a.tool, input: a.input });
    if (g.decision !== "allow") return { prompt: decidedPrompt(what, false, g.reason) };
    this.o.state.set(key, JSON.stringify({ id: a.id }));
    const r = await this.carryOutTool(run, active, a.tool, g.updatedInput ?? a.input, signal).catch((e) => ({ text: `It failed: ${(e as Error).message}` }));
    if ("value" in r && a.tool === OWN_TOOLS.respond) return { prompt: "", finished: true };
    const prompt = decidedPrompt(what, true, "text" in r ? r.text : "Sent.");
    this.o.state.set(key, JSON.stringify({ id: a.id, prompt }));
    return { prompt };
  }
  private async guard(p: { run: string; call: string; transcript?: string } & ToolCall): Promise<GuardAnswer> {
    const active = this.runs.get(p.run);
    if (!active) return { decision: "deny", reason: "This run is not known to agentpost." };
    if (active.test) {
      active.test.asked = true;
      return { decision: "defer", reason: "guard test" };
    }
    // It must not start anything, or use up an approval.
    const refused: GuardAnswer = { decision: "deny", reason: "This run was stopped." };
    if (this.stopped(p.run, active)) return refused;
    const { thread, folder, project } = active;
    const input = JSON.stringify(p.input);
    const known = this.o.state.approvalFor(thread.id, p.call);
    if (known && known.status !== "pending") {
      // What runs must be exactly what the owner saw.
      if (known.tool !== p.tool || JSON.stringify(known.input) !== input) return { decision: "deny", reason: "This differs from the call that was approved." };
      if (known.status === "used" && !REPEATABLE.has(p.tool))
        return { decision: "deny", reason: "The owner approved this and it was started, but the run was interrupted, so it may or may not have finished. It was not started again. Say so in your answer, and do not run it again yourself." };
      if (known.status === "approved" || known.status === "used") {
        this.o.state.useApproval(known.id);
        // Approving a search elsewhere does not mean printing the secrets found there.
        const skip = p.tool === "Grep" && !looksSecretPath(targetOf(p.input.path, folder));
        return { decision: "allow", reason: "approved by the owner", ...(skip && { updatedInput: skipSecrets(p.input) }) };
      }
      if (known.status === "withdrawn") return { decision: "deny", reason: "This was not run, because a new message came first. Read that, and make the call again if it is still right." };
      return { decision: "deny", reason: known.status === "expired" ? "The owner did not answer in time." : "The owner refused this action." };
    }
    const lists = forProject(this.o.config(), project);
    // Whoever needs an OK for everything does not benefit from what is allowed for others.
    const allowed = trustIn(this.o.config(), thread.from) === "normal" ? [...lists.allow, ...this.o.state.always(project)] : [];
    const attached = await this.attachments(p, active);
    if (this.stopped(p.run, active)) return refused;
    if (attached.problem) return { decision: "deny", reason: attached.problem };
    const readable = thread.messages.flatMap((m) => m.files ?? []).flatMap((f) => f.local ?? []);
    const verdict: Verdict = attached.ask ?? judge(p, {
      folder, readable, allow: allowed, ask: lists.ask, ...(active.workspace && { workspace: active.workspace.path }),
      // Claude Code keeps this folder next to the transcript. The path comes from its hook, not from the model.
      ...(p.transcript?.endsWith(".jsonl") && { output: join(p.transcript.slice(0, -".jsonl".length), "tool-results") }),
    });
    if (verdict.decision === "redirect") return { decision: "deny", reason: verdict.reason };
    if (verdict.decision === "allow") return verdict;
    if (verdict.unlisted && !known && this.o.state.isThreadAllowed(thread.id, thread.messages.length, this.o.now())) {
      this.o.log(`allowed for thread ${short(thread.id)}: ${describeCall(p).slice(0, 200)}`);
      return { decision: "allow", reason: "the owner allowed this for the whole thread" };
    }
    const allows = verdict.unlisted && !known && trustIn(this.o.config(), thread.from) === "normal" && (await this.promptAllows(p, thread, lists, active.signal));
    if (this.stopped(p.run, active)) return refused;
    if (allows) return { decision: "allow", reason: "allowed by the owner's approval prompt" };
    if (!known) this.o.state.addApproval(thread, p.call, p, verdict.reason, this.o.now());
    return { decision: "defer", reason: verdict.reason };
  }

  /** Step 3 of the guard: a small model applies the owner's own words. Any doubt or failure means asking. */
  private async promptAllows(p: ToolCall, t: Thread, { prompt, promptModel }: { prompt: string; promptModel: string }, signal: AbortSignal): Promise<boolean> {
    const adapter = this.adapterFor(t.project);
    const model = promptModel || adapter.defaultModel;
    if (!prompt.trim() || !adapter.ask) return false;
    const started = this.o.now();
    try {
      const { text, usage } = await adapter.ask({
        system: JUDGE_SYSTEM, prompt: judgePrompt(prompt, describeCall(p), randomUUID()), model, signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
      });
      const run = /^\W*RUN\W*$/.test(text);
      // Counted for the usage overview, but not as a responder run.
      const record = this.o.state.startRun({ thread: t.id, sender: t.from, project: t.project, model, resumed: true }, started);
      this.o.state.endRun(record, "judge", (this.o.now() - started) / 1000, usage);
      this.shareUsage(t.id, model, 0, usage);
      this.o.log(`approval prompt: ${run ? "run" : "ask"}: ${describeCall(p).slice(0, 200)}`);
      return run;
    } catch (e) {
      this.o.log(`approval prompt failed: ${(e as Error).message.slice(0, 200)}`);
      return false;
    }
  }

  /** A responder that attaches a sensitive file is paused like at any other call. */
  private async attachments(p: ToolCall, active: ActiveRun): Promise<{ ask?: { decision: "ask"; reason: string }; problem?: string }> {
    const paths = filesIn(p);
    if (!paths.length) return {};
    try {
      const receiver = p.tool.endsWith("send") ? String(p.input.to) : this.other(active.thread);
      // An OK is for one person, and a capability can go to someone else each time.
      const person = await this.o.hub.whoIs(active.project, receiver);
      if (person !== receiver) return { problem: `Files go to one person. Set \`to\` to "${person}" for this.` };
      const [first] = await this.files.needsOk(paths, active.folder, active.project, receiver);
      return first ? { ask: { decision: "ask", reason: `${first.path}: ${first.reason}` } } : {};
    } catch (e) {
      return { problem: (e as Error).message };
    }
  }

  private async expireApprovals() {
    const oldest = this.o.now() - this.o.config().approval_hours * 3600 * 1000;
    for (const a of this.o.state.pending())
      if (a.created < oldest && this.o.state.decide(a.id, "expired")) await this.carryOut(a, false, "The owner did not answer in time.").catch(this.later);
  }

  /** Where a thread is handled. A run that is just stopping has not saved its session yet. */
  private folderOf(thread: string): string | undefined {
    return [...this.runs.values()].find((r) => r.thread.id === thread)?.folder ?? this.o.state.session(thread)?.folder;
  }

  /** The decision is saved. What follows from it is tried again at the next check. */
  private later = (e: Error) => this.o.log(`decision not carried out yet: ${e.message}`);
  /** What follows from a decision, apart from continuing a paused responder. */
  private async carryOut(a: Approval, approved: boolean, reason: string) {
    if (a.tool === "start") return this.check(a.thread);
    if (a.tool === "get_file") return this.files.decided(a.thread.slice("file:".length), a.input, approved, reason);
    if (!approved) return;
    if (a.tool === "attach") return this.o.state.addFileOk(String(a.input.to), String(a.input.path), String(a.input.sha));
    const paths = filesIn(a);
    const folder = this.folderOf(a.thread);
    if (!paths.length || !folder) return;
    const receiver = a.tool.endsWith("send") ? String(a.input.to) : a.sender;
    for (const f of await this.files.needsOk(paths, folder, a.project, receiver)) this.o.state.addFileOk(receiver, f.path, f.sha);
  }

  /** Adds where attached files were saved on this machine. */
  private async withFiles(t: Thread, download = true): Promise<Thread> {
    const incoming = t.messages.filter((m) => m.side !== t.side).flatMap((m) => m.files ?? []);
    if (!incoming.length || !t.side) return t;
    const local = await this.files.localFiles(incoming.map((f) => f.id), download);
    return { ...t, messages: t.messages.map((m) => (m.files ? { ...m, files: m.files.map((f) => ({ ...f, ...(local[f.id] && { local: local[f.id] }) })) } : m)) };
  }

  /** Uploads attachments. In the owner's own session, a sensitive file first needs their OK. */
  private async attach(paths: string[] | undefined, cwd: string, project: string, to: string, by: "agent" | "human", inRun: boolean): Promise<Uploaded> {
    if (!paths?.length) return { ids: [], sent: () => {} };
    const needed = await this.files.needsOk(paths, cwd, project, to);
    if (by === "human") for (const f of needed) this.o.state.addFileOk(to, f.path, f.sha);
    else if (needed.length && inRun) throw new Error("A file still needs the owner's OK.");
    else if (needed.length) {
      const ids = needed.map((f) => {
        const thread = { id: `attach:${to}`, from: to, project, text: "your own agent wants to send this file to them" };
        const call = `${f.path}:${f.sha}`;
        let known = this.o.state.approvalFor(thread.id, call);
        if (known?.status === "refused") throw new Error(`Your user does not want to send ${f.path}.`);
        if (known?.status === "expired") known = void this.o.state.forgetApproval(known.id);
        if (!known) this.o.state.addApproval(thread, call, { tool: "attach", input: { path: f.path, to, sha: f.sha } }, f.reason, this.o.now());
        return this.o.state.approvalFor(thread.id, call)!.id;
      });
      throw new Error(
        `Not sent yet: ${needed.map((f) => `${f.path} (${f.reason})`).join(", ")}. Ask your user to check and run: ${ids.map((i) => `agentpost approve ${i}`).join(" && ")}  Then send again.`);
    }
    return this.files.upload(paths, cwd, project, to);
  }

  // ---- requests from the CLI, tools and hooks ----

  /** Without a connection, returning counts as delivered. */
  handle = async (method: string, p: any, reply?: Reply): Promise<unknown> => {
    if (reply) return this.carryOutCall(method, p, reply);
    const after: Reply["after"] = [];
    let delivered = false;
    try {
      const result = await this.carryOutCall(method, p, { gone: new AbortController().signal, after });
      delivered = true;
      return result;
    } finally {
      for (const f of after) f(delivered);
    }
  };
  private async carryOutCall(method: string, p: any, reply: Reply): Promise<unknown> {
    switch (method) {
      case "ping": return { account: this.o.account, connected: this.connected };
      case "guard": return this.guard(p);
      case "send": return this.send(p, reply);
      case "respond": return this.move(p);
      case "inbox": return this.inbox(p.cwd, reply);
      case "search": return this.o.hub.search(await this.projectFor(p.cwd), p.text);
      case "web": return `${this.o.hub.base}/#login=${await this.o.hub.webCode()}`;
      case "start_work": return this.startWork(p);
      case "update_work": return this.updateWork(p);
      case "list_work": return this.o.hub.work(await this.projectFor(p.cwd));
      case "editing": return this.editing(p, reply);
      case "features": return this.features(p.cwd);
      case "usage": return this.o.state.usageSince(this.o.now() - p.days * 24 * 3600 * 1000);
      case "remember": return this.remember(p.id);
      case "notes": return this.o.state.notes();
      case "forget_note": return this.o.state.removeNote(p.id);
      case "read_thread": return this.withFiles(await this.findThread(p.id, p.run));
      case "get_file": return this.getFile(p, reply);
      case "files": return this.sharing(p.cwd, p.project);
      case "next_turn": return this.nextTurn(p, reply);
      case "status": return this.status();
      // Asked here, because it is the client's PATH that counts.
      case "check_agent": {
        const adapter = this.adapterFor(p.project);
        return adapter.version().then(() => undefined, (e) => cannotRun(adapter, e));
      }
      case "approve": return this.approve(p);
      case "close": return this.o.hub.close((await this.findThread(p.id)).id);
      case "reopen": return this.reopen(p);
      case "availability": {
        const me = await this.o.hub.setAvailability(p.availability);
        this.availability = me.availability;
        void this.checkAll();
        return me;
      }
      case "tool": return this.useTool(p);
      case "check": return this.checkAll();
      case "stop": setImmediate(() => process.emit("SIGTERM")); return process.pid;
      default: throw new Error(`Unknown method ${method}.`);
    }
  }
  /** Only what reached the caller counts as shown. Showing something twice is better than never. */
  private shown(items: { id: string; updatedAt: number }[], reply: Reply) {
    reply.after.push((delivered) => { if (delivered) for (const x of items) this.o.state.markShown(x.id, x.updatedAt); });
  }

  private async projectFor(cwd: string): Promise<string> {
    const named = projectSource(cwd, this.o.config());
    if (named) return this.hubName(named.project, named.file);
    const { projects } = await this.o.hub.me();
    if (projects.length === 1) return projects[0]!.name;
    throw new Error(
      projects.length === 0 ? "You are not in any project yet. Ask an admin to add you."
        : `This folder belongs to no project. Add a .agentpost.toml with: project = "${projects[0]!.name}"  (yours: ${projects.map((x) => x.name).join(", ")})`);
  }

  /**
   * The hub ignores case, and what is kept here under a project's name uses the hub's spelling. The hub does not say
   * whether a project exists, so a mistake in the name is explained here, from the projects the owner is in.
   */
  private async hubName(project: string, file: string): Promise<string> {
    // Without a connection, what stays on this machine still works.
    const me = await this.o.hub.me().catch((e) => { if (e instanceof HubRefusal) throw e; });
    if (!me) return project;
    const found = me.projects.find((p) => sameName(p.name, project));
    if (found) return found.name;
    throw new Error(`You are not in a project called "${project}". The name comes from ${file}. Your projects: ${me.projects.map((p) => p.name).join(", ") || "none yet"}.`);
  }

  private branchOf(cwd: string): string {
    const branch = git(cwd, "branch", "--show-current");
    if (!branch) throw new Error("This folder is not on a git branch.");
    return branch;
  }
  private async startWork(p: { cwd: string; goal: string; approach?: string; areas?: string[]; branch?: string }) {
    this.refuseSecrets(p.goal, p.approach);
    const project = await this.projectFor(p.cwd);
    const repo = repoName(p.cwd);
    const branch = p.branch ?? this.branchOf(p.cwd);
    return this.o.hub.startWork(project, { repo, branch, goal: p.goal, ...(p.approach && { approach: p.approach }), ...(p.areas && { areas: p.areas }) });
  }
  private async updateWork(p: { cwd: string; id?: number; goal?: string; approach?: string; areas?: string[]; status?: string; link?: string }) {
    this.refuseSecrets(p.goal, p.approach);
    const project = await this.projectFor(p.cwd);
    const id = p.id ?? (await this.ownWork(project, p.cwd))?.id;
    if (id === undefined) throw new Error("There is no work item for this branch yet. Use start_work.");
    const { goal, approach, areas, status, link } = p;
    return this.o.hub.updateWork(project, id, JSON.parse(JSON.stringify({ goal, approach, areas, status, link })));
  }
  private async ownWork(project: string, cwd: string) {
    const [repo, branch] = [repoName(cwd), this.branchOf(cwd)];
    return (await this.o.hub.work(project)).find((w) => w.person === this.o.account && w.repo === repo && w.branch === branch);
  }
  /**
   * Called by a hook before an edit in the owner's own session. Once per branch, the first edit of undeclared work
   * is held back if teammates have something in progress in this repo, because afterwards it is too late.
   */
  private async editing(p: { cwd: string }, reply: Reply): Promise<{ hold: boolean; text: string } | undefined> {
    const project = projectOf(p.cwd, this.o.config());
    const branch = git(p.cwd, "branch", "--show-current");
    if (!project || !branch) return undefined;
    const repo = repoName(p.cwd);
    const key = `reminded:${project}:${repo}:${branch}`;
    if (this.o.now() - Number(this.o.state.get(key) ?? 0) < 7 * 24 * 3600 * 1000) return undefined;
    const { projects } = await this.o.hub.me();
    if (!projects.find((x) => x.name.toLowerCase() === project.toLowerCase())?.features.board) return undefined;
    const work = (await this.o.hub.work(project)).filter((w) => w.repo === repo);
    reply.after.push((delivered) => { if (delivered) this.o.state.set(key, String(this.o.now())); });
    if (work.some((w) => w.person === this.o.account && w.branch === branch && w.goal)) return undefined;
    const others = work.filter((w) => w.person !== this.o.account && w.branch !== branch && !w.stale);
    return { hold: others.length > 0, text: describeFirstEdit(others) };
  }

  private async features(cwd: string) {
    const project = await this.projectFor(cwd);
    return (await this.o.hub.me()).projects.find((p) => p.name.toLowerCase() === project.toLowerCase())?.features;
  }

  /** Ids can be shortened, as in git. */
  private async findThread(id: string | undefined, run?: string): Promise<Thread> {
    if (run) {
      // A responder works for the sender, so it may only see this conversation and the ones linked to it.
      const own = this.runs.get(run)?.thread;
      if (!own) throw new Error("This run is not known to agentpost.");
      if (id === undefined || own.id.startsWith(id)) return this.o.hub.thread(own.id);
      const linked = (await this.o.hub.threads(own.project, true)).find((t) => t.id.startsWith(id) && (t.parent === own.id || t.id === own.parent));
      if (!linked) throw new Error("You can only read the thread you are handling and the ones linked to it.");
      return this.o.hub.thread(linked.id);
    }
    const wanted = id;
    if (!wanted) throw new Error("Which thread? Give its id.");
    if (wanted.length >= 36) return this.o.hub.thread(wanted);
    if (wanted.length < 4) throw new Error("Give at least 4 characters of the thread id.");
    const found: string[] = [];
    for (const p of (await this.o.hub.me()).projects)
      for (const t of await this.o.hub.threads(p.name, true)) if (t.id.startsWith(wanted)) found.push(t.id);
    if (found.length !== 1) throw new Error(found.length ? `"${wanted}" matches several threads.` : `No thread starts with "${wanted}".`);
    return this.o.hub.thread(found[0]!);
  }

  private refuseSecrets(...texts: (string | undefined)[]) {
    const kind = texts.map((t) => t && findSecret(t)).find(Boolean);
    if (kind) throw new Error(`Not sent: the text seems to contain ${kind}. Remove the value and describe it instead.`);
  }

  /** Saves an answer the owner gave, so that the same question does not need them twice. */
  private async remember(id: string) {
    const t = await this.findThread(id);
    const answer = t.messages.findLast((m) => m.move === "answer");
    if (t.side !== "receiver" || !answer) throw new Error("There is no answer of yours in this thread.");
    this.o.state.addNote(t.project, t.text, answer.text, this.o.now());
    return { question: t.text, answer: answer.text };
  }

  private async getFile(p: { cwd: string; from?: string; path?: string; search?: string; reason?: string; wait?: number }, reply: Reply) {
    const project = await this.projectFor(p.cwd);
    if (!p.path) return { names: await this.files.find(project, p.from, p.search) };
    if (!p.from) throw new Error("Whose file? Set `from`.");
    this.refuseSecrets(p.reason);
    return this.files.fetch(project, p.from, p.path, p.reason ?? "", (p.wait ?? this.o.config().wait_seconds) * 1000, reply);
  }
  private async sharing(cwd: string, name?: string) {
    const project = name ?? (await this.projectFor(cwd));
    const { files } = forProject(this.o.config(), project);
    const { files: list, cut } = await listShared(files);
    return { project, folders: files.folders, files: list, cut, given: this.o.state.givenSince(0).filter((g) => sameName(g.project, project)).slice(0, 20) };
  }

  private async send(p: { cwd: string; run?: string; to?: string; work?: number; kind: "question" | "request" | "note"; text: string; files?: string[]; action?: SendInput["action"]; force?: boolean; by?: "agent" | "human"; wait?: number }, reply: Reply) {
    this.refuseSecrets(p.text);
    // A thread opened by a responder is always linked to the one it is handling, whatever the agent says.
    const active = p.run ? this.runs.get(p.run) : undefined;
    if (p.run && !active) throw new Error("This run is not known to agentpost.");
    const project = active?.project ?? (await this.projectFor(p.cwd));
    const work = p.work === undefined ? undefined : (await this.o.hub.work(project)).find((w) => w.id === p.work);
    if (p.work !== undefined && !work) throw new Error("There is no such work item. Use list_work.");
    const repo = work?.repo ?? repoName(active?.folder ?? p.cwd);
    if (p.kind === "question" && !p.force && !active && p.by !== "human") {
      const similar = (await this.o.hub.search(project, p.text)).filter((t) => isSimilar(t.text, p.text)).slice(0, 3);
      // The very same question to the same person, about the same repo and work item, is handled by the hub.
      if (similar.length && !similar.some((t) => duplicateKey(t.text) === duplicateKey(p.text) && t.to === (p.to ?? t.to) && t.side === "sender"
        && t.repo === repo && t.work?.id === p.work)) return { similar };
    }
    let to = work?.person ?? p.to;
    if (!to) throw new Error("Who is it for? Set `to`, or `work` for the owner of a work item.");
    if (p.files?.length) to = await this.o.hub.whoIs(project, to);
    const { ids: files, sent } = await this.attach(p.files, active?.folder ?? p.cwd, project, to, active ? "agent" : (p.by ?? "agent"), active !== undefined);
    const body: SendInput = {
      to, kind: p.kind, text: p.text, files, ...(work && { work: work.id }), repo, by: active ? "agent" : (p.by ?? "agent"),
      ...(p.force && { force: true }), ...(p.action && { action: p.action }), ...(active && { parent: active.thread.id }),
    };
    const { thread, duplicate } = await this.o.hub.send(project, body);
    sent();
    if (thread.side === "sender") this.o.state.markSent(thread.id, active?.folder ?? resolve(p.cwd));
    // A responder does not wait: that would hold up everything else in this folder.
    const wait = active ? 0 : (p.wait ?? this.o.config().wait_seconds);
    const now = p.kind === "note" || !stillRunning(thread) || wait === 0 || reply.gone.aborted ? thread : await this.waitFor(thread, wait * 1000, reply);
    if (!stillRunning(now)) {
      this.shown([now], reply);
      // No notification was sent while the caller waited, so one is due if they left. `check` tells about people's turns anyway.
      if (p.kind !== "note" && (now.state.status === "closed" || now.state.waiting.on === "agent")) reply.after.push((delivered) => { if (!delivered) this.announce(now); });
    }
    return { thread: await this.withFiles(now), duplicate, waiting: stillRunning(now) };
  }

  private waitFor(thread: Thread, ms: number, reply: Reply): Promise<Thread> {
    return new Promise((resolve) => {
      let latest = thread;
      const set = this.waiters.get(thread.id) ?? new Set();
      this.waiters.set(thread.id, set);
      const leave = () => {
        set.delete(onChange);
        if (set.size === 0 && this.waiters.get(thread.id) === set) this.waiters.delete(thread.id);
      };
      const done = () => {
        clearTimeout(timer);
        reply.gone.removeEventListener("abort", done);
        // With an answer on its way to the caller, it stays until that arrived, so nobody is notified meanwhile.
        if (stillRunning(latest)) leave();
        else reply.after.push(leave);
        resolve(latest);
      };
      const onChange = (t: Thread) => {
        if (!stillRunning(latest)) return t.updatedAt <= latest.updatedAt;
        latest = t;
        if (!stillRunning(t)) done();
        return true;
      };
      const timer = setTimeout(done, ms);
      set.add(onChange);
      reply.gone.addEventListener("abort", done);
      // It may have been answered before we started to listen.
      void this.o.hub.thread(thread.id).then(onChange, () => {});
    });
  }

  private async move(p: { run?: string; id?: string; cwd?: string } & MoveInput): Promise<Thread> {
    this.refuseSecrets(p.text, p.reasoning, p.evidence, p.next);
    const active = p.run ? this.runs.get(p.run) : undefined;
    if (p.run && !active) throw new Error("This run is not known to agentpost.");
    const thread = active?.thread ?? (await this.findThread(p.id));
    const { id } = thread;
    const { move, text, reasoning, next } = p;
    // First, because long evidence is cut off in some places.
    const evidence = active?.elsewhere ? `${describeElsewhere(thread.repo!, active.elsewhere)}\n${p.evidence ?? ""}`.trim().slice(0, TEXT_LIMIT) : p.evidence;
    const { ids: files, sent } = await this.attach(p.files, active?.folder ?? p.cwd ?? "/", thread.project, this.other(thread), active ? "agent" : (p.by ?? "agent"), active !== undefined);
    const t = await this.o.hub.move(id, {
      move, text, files, by: active ? "agent" : (p.by ?? "agent"),
      ...(reasoning && { reasoning }), ...(evidence && { evidence }), ...(next && { next }),
    });
    sent();
    // The run may go on after its answer, but what was allowed for the question ends here.
    this.o.state.endThreadOk(id);
    if (t.side === "sender") this.o.state.markShown(t.id, t.updatedAt);
    return t;
  }

  private async reopen(p: { id: string; text?: string }): Promise<Thread> {
    this.refuseSecrets(p.text);
    const text = p.text?.trim();
    const t = await this.o.hub.reopen((await this.findThread(p.id)).id, text);
    if (text && t.messages.at(-1)!.text !== text) throw new Error("The thread is open again, but your text was not saved, because the hub is too old for that.");
    return t;
  }

  /** What your own agent should know about: answers, questions back to you, and new notes. */
  private async news(project: string, download = true): Promise<Thread[]> {
    const threads = await this.o.hub.threads(project, true);
    const recent = this.o.now() - 7 * 24 * 3600 * 1000;
    const fresh = threads.filter((t) =>
      t.updatedAt > recent && !this.o.state.wasShown(t.id, t.updatedAt) &&
      (t.kind === "note" ? t.side === "receiver" : t.side === "sender" && !stillRunning(t) && this.o.state.sentFrom(t.id) !== undefined));
    return Promise.all(fresh.map(async (t) => this.withFiles(await this.o.hub.thread(t.id), download)));
  }

  private async inbox(cwd: string, reply: Reply) {
    const project = await this.projectFor(cwd);
    const news = await this.news(project);
    const open = (await this.o.hub.threads(project)).filter((t) => t.side);
    this.shown(news, reply);
    return { account: this.o.account, project, members: await this.o.hub.members(project), news, open, files: this.arrivedFiles(project, reply) };
  }

  private arrivedFiles(project: string, reply: Reply): string[] {
    const files = this.o.state.newReceived(project);
    reply.after.push((delivered) => { if (delivered) for (const f of files) this.o.state.markReceivedShown(f.id); });
    return files.map(describeReceived);
  }

  /** Called by a hook at the start of a turn in the owner's own session. */
  private async nextTurn(p: { cwd: string; session: string; prompt: string }, reply: Reply): Promise<string> {
    const named = projectSource(p.cwd, this.o.config());
    if (!named) return "";
    const project = await this.hubName(named.project, named.file);
    const prompt = p.prompt.replace(/\s+/g, " ").trim().slice(0, 200);
    this.o.state.addBreadcrumb(
      { session: p.session, project, folder: p.cwd, branch: git(p.cwd, "branch", "--show-current"), prompt: findSecret(p.prompt) ? "(hidden: contains a secret)" : prompt },
      this.o.now());
    const repo = repoName(p.cwd);
    // The hook has little time, so it does not wait for attachments.
    const mine = (await this.news(project, false)).filter((t) => {
      if (t.kind === "note") return t.repo === null || t.repo === repo;
      const from = this.o.state.sentFrom(t.id)!;
      return inside(from, resolve(p.cwd)) || inside(resolve(p.cwd), from);
    });
    this.shown(mine, reply);
    return [...mine.map(describeThread), ...this.arrivedFiles(project, reply), ...(await this.newOverlaps(project, repo, reply))].join("\n\n");
  }

  private async status() {
    const me = await this.o.hub.me();
    const threads = await Promise.all(me.projects.map((p) => this.o.hub.threads(p.name)));
    const midnight = new Date(this.o.now()).setHours(0, 0, 0, 0);
    await this.checkNotify();
    this.checkOffers(me);
    // Asked for by you or from you. The hub shows a request to these two only.
    const files = (await this.o.hub.transfers()).filter((t) => t.state === "requested" || t.state === "asking");
    return {
      files,
      problems: [...this.problems.values()],
      me, connected: this.connected, threads: threads.flat(), approvals: this.o.state.pending(),
      folders: Object.keys(this.o.config().projects).flatMap((project) =>
        forProject(this.o.config(), project).folders.map((folder) => ({ project, folder, missing: !existsSync(folder) }))),
      runsToday: this.o.state.runsSince(midnight), runsPerDay: this.o.config().runs_per_day,
    };
  }

  /** How many messages the thread had when this was asked. The owner has not agreed to anything written later. */
  private messagesSeen(a: Approval): number {
    if (a.tool === "start") return Number(a.call.slice("start:".length));
    return [...this.runs.values()].find((r) => r.thread.id === a.thread)?.thread.messages.length ?? this.o.state.session(a.thread)?.handled ?? 0;
  }
  private async approve(p: { id: number; approve: boolean; always?: boolean | string; thread?: boolean }) {
    const a = this.o.state.approval(p.id);
    if (!a) throw new Error(`There is no approval ${p.id}.`);
    if (a.status === "withdrawn") throw new Error(`Approval ${p.id} was withdrawn, because ${a.sender} wrote again. You are asked again if it is still needed.`);
    if (a.status !== "pending") throw new Error(`Approval ${p.id} was already ${a.status}.`);
    if (p.thread && (!p.approve || p.always || !isThread(a))) throw new Error("--thread only goes with approving a question or request, without --always.");
    if (p.always && a.tool === "start") throw new Error("To stop being asked about this person, change `trust` in config.toml.");
    if (p.always && (!isThread(a) || filesIn(a).length)) throw new Error("To always send a file without asking, add its exact name to `share` in config.toml.");
    const patterns = p.approve && p.always ? this.patternsFor(a, p.always) : [];
    // The run may continue as soon as the decision is saved, and then needs the OK for its files.
    const files = p.approve && a.tool !== "attach" && filesIn(a).length > 0;
    if (files) await this.carryOut(a, true, "").catch(this.later);
    if (!this.o.state.decide(p.id, p.approve ? "approved" : "refused")) throw new Error(`Approval ${p.id} is no longer waiting.`);
    if (p.thread) this.o.state.allowThread(a.thread, this.messagesSeen(a), this.o.now() + this.o.config().approval_hours * 3600 * 1000);
    if (!files) await this.carryOut(a, p.approve, "The owner did not want to send it.").catch(this.later);
    void this.chat?.sync().catch(this.chatFailed);
    for (const pattern of patterns) this.o.state.addAlways(a.project, pattern);
    if (isThread(a)) void this.check(a.thread).catch((e) => this.o.log(`check: ${(e as Error).message}`));
    return { approval: a, patterns, ...(patterns.length && trustIn(this.o.config(), a.sender) === "ask" && { notFor: a.sender }) };
  }
  /** What to save so that this call does not ask again. Refused if it would still ask, because then saving does nothing. */
  private patternsFor(a: Approval, always: true | string): string[] {
    const folder = this.folderOf(a.thread) ?? "/";
    const workspace = workspaceOf(a.thread)?.path;
    const patterns = always === true ? exactPatterns(a, folder) : [always];
    const lists = forProject(this.o.config(), a.project);
    const verdict = judge(a, {
      folder, ask: lists.ask, allow: [...lists.allow, ...this.o.state.always(a.project), ...(patterns ?? [])], ...(workspace && { workspace }),
    });
    if (verdict.decision === "allow") return patterns ?? [];
    const why = !("unlisted" in verdict) ? verdict.reason
      : a.tool !== "Bash" && !a.tool.startsWith("mcp__") ? `${a.tool} cannot be allowed for good`
      : always !== true ? `the pattern ${JSON.stringify(always)} does not cover all of it`
      : "one of its words is empty or contains a space or *, so give a pattern yourself, with * for that word";
    throw new Error(`Nothing was approved or saved, because this call would still ask next time: ${why}. To allow it once: agentpost approve ${a.id}`);
  }
}

/** The other side's agent still has the next move, so an answer may come soon. */
const stillRunning = (t: ThreadSummary) => t.state.status === "open" && t.state.waiting.on === "agent" && t.state.waiting.side !== t.side;
/** Approvals for files have no thread behind them. */
export const isThread = (a: Approval) => a.tool !== "get_file" && a.tool !== "attach";
const filesIn = (c: ToolCall): string[] =>
  /^mcp__agentpost__(send|respond)$/.test(c.tool) && Array.isArray(c.input.files) ? c.input.files.map(String) : [];
/** The adapters are named after their commands. */
const cannotRun = (adapter: Adapter, e: unknown) => {
  const { code, message } = e as NodeJS.ErrnoException;
  return code === "ENOENT" ? `${adapter.name} was not found on the client's PATH.` : `${adapter.name} could not be run: ${message.slice(0, 200)}`;
};
const lastText = (t: Thread) => t.messages.at(-1)?.text ?? t.text;
export const short = (id: string) => id.slice(0, 8);
/** The name and values come from the sender, so they are quoted. */
const describeStart = ({ action }: { action?: Thread["action"] }) => {
  if (!action) return "let your agent look into it";
  const values = Object.entries(action.params).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(", ");
  return `run your action ${JSON.stringify(action.name)}${values && ` with ${values}`}`;
};
export const describeCall = (c: ToolCall) =>
  c.tool === "Bash" ? String(c.input.command) : c.tool === "start" ? describeStart(c.input) : c.tool === "get_file" || c.tool === "attach" ? `send the file ${String(c.input.path)}` : c.tool === "Read" ? `Read ${String(c.input.file_path)}` : `${c.tool} ${JSON.stringify(c.input)}`;
