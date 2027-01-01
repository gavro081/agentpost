// Moves files between this machine and the hub. No model is involved.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SharedName, Transfer } from "../shared/api.ts";
import { forProject, home, inside, repoName, sameName, trustIn, type Config } from "./config.ts";
import { MAX_NAMES, judgeFile, listShared, locate, readForSending } from "./files.ts";
import { HubRefusal, type HubClient } from "./hub.ts";
import type { Reply } from "./local.ts";
import type { State } from "./state.ts";

const DRIFT_MS = 30 * 24 * 60 * 60 * 1000;
const SETTLED_MS = 60_000;
type Given = ReturnType<State["givenSince"]>[number];
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const waitingOnOwner = (t: Transfer) => t.state === "requested" || t.state === "asking";

export interface ExchangeOptions {
  hub: HubClient;
  state: State;
  config: () => Config;
  now: () => number;
  log: (line: string) => void;
  tell: (key: string, title: string, body: string) => void;
  /** Does one part of the periodic check. If it fails, that is logged and the others go on. */
  step: (what: string, work: () => Promise<unknown>) => Promise<void>;
}
export interface FetchResult {
  state: Transfer["state"];
  /** Where the file was saved. */
  local?: string;
  reason: string;
}
export interface Uploaded {
  ids: string[];
  sent: () => void;
}
/** A file that needs the owner's OK before it may leave. */
export interface NeedsOk {
  path: string;
  reason: string;
  sha: string;
}

export class Exchange {
  private readonly o: ExchangeOptions;
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly busy = new Map<string, Promise<void>>();

  constructor(options: ExchangeOptions) {
    this.o = options;
  }

  /** Handles one transfer that may need something from this device. */
  check(id: string): Promise<void> {
    const running = this.busy.get(id);
    if (running) return running;
    const work = this.handle(id).finally(() => this.busy.delete(id));
    this.busy.set(id, work);
    return work;
  }
  async checkAll() {
    for (const t of await this.o.hub.transfers()) await this.o.step(`file ${t.id}`, () => this.check(t.id));
  }

  private async handle(id: string) {
    const t = await this.o.hub.transfer(id);
    if (t.side === "owner") {
      if (t.state === "requested") await this.serve(t);
      // The owner has decided, but carrying it out failed, for example without a connection.
      const decision = t.state === "asking" ? this.o.state.latestApproval(`file:${id}`) : undefined;
      if (decision && decision.status !== "pending")
        await this.decided(id, decision.input, decision.status === "approved", decision.status === "expired" ? "The owner did not answer in time." : "The owner did not want to send it.");
      if (!waitingOnOwner(t)) this.o.state.dropApprovals(`file:${id}`);
      return;
    }
    if (!t.forThisDevice) return;
    if (t.state === "ready") await this.collect(t);
    if (!waitingOnOwner(t)) {
      if (t.state === "refused" || t.state === "expired") this.o.state.addReceived({ ...t, local: null, reason: t.reason || t.state }, this.o.now());
      this.waiters.get(id)?.forEach((f) => f());
    }
  }

  // ---- receiving ----

  private async collect(t: Transfer) {
    if (this.o.state.received(t.id)) return this.o.hub.collected(t.id);
    const data = await this.o.hub.content(t.id);
    if (sha256(data) !== t.hash) throw new Error(`"${t.path}" arrived damaged and will be fetched again.`);
    const local = receivedPath(t);
    mkdirSync(dirname(local), { recursive: true, mode: 0o700 });
    writeFileSync(`${local}.part`, data, { mode: 0o600 });
    renameSync(`${local}.part`, local);
    this.o.state.addReceived({ ...t, local, reason: "" }, this.o.now());
    await this.o.hub.collected(t.id);
    this.o.log(`received ${t.path} from ${t.owner}`);
    if (!this.waiters.has(t.id)) this.o.tell(`file:${t.id}`, `File from ${t.owner}`, local);
  }

  async fetch(project: string, from: string, path: string, reason: string, waitMs: number, reply: Reply): Promise<FetchResult> {
    let t = await this.o.hub.requestFile(project, { from, path, reason });
    if (waitingOnOwner(t) && waitMs > 0 && !reply.gone.aborted) {
      const { id } = t;
      await new Promise<void>((done) => {
        const set = this.waiters.get(id) ?? new Set();
        this.waiters.set(id, set);
        const finish = () => {
          clearTimeout(timer);
          reply.gone.removeEventListener("abort", finish);
          set.delete(finish);
          if (set.size === 0) this.waiters.delete(id);
          done();
        };
        const timer = setTimeout(finish, waitMs);
        set.add(finish);
        reply.gone.addEventListener("abort", finish);
        // It may have been answered before we started to listen.
        this.check(id).catch(() => {});
      });
      t = await this.o.hub.transfer(id);
    }
    const saved = this.o.state.received(t.id);
    // No notification was sent while the caller waited, so one is due if they left.
    if (saved)
      reply.after.push((delivered) => {
        if (delivered) this.o.state.markReceivedShown(t.id);
        else if (saved.local) this.o.tell(`file:${t.id}`, `File from ${t.owner}`, saved.local);
      });
    return { state: t.state, reason: t.reason, ...(saved?.local && { local: saved.local }) };
  }

  /** Returns where files attached to messages were saved, and by default gets the ones that are not here yet. */
  async localFiles(ids: string[], download = true): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const id of ids) {
      if (download && !this.o.state.received(id)) await this.check(id).catch((e) => this.o.log(`file: ${(e as Error).message}`));
      const local = this.o.state.received(id)?.local;
      if (local) result[id] = local;
    }
    return result;
  }

  // ---- sending ----

  private async serve(t: Transfer) {
    const config = this.o.config();
    const { files } = forProject(config, t.project);
    const path = locate(t.path, files);
    const receiver = t.receiver!;
    const trust = trustIn(config, receiver);
    if (trust === "never") return this.refuse(t, "The owner does not share files with you.");
    // Outside the shared folders nothing is said about what exists there, until the owner agrees.
    const shared = files.folders.some((f) => inside(f, path));
    let found;
    try {
      found = await readForSending(path, files);
    } catch (e) {
      const problem = (e as Error).message;
      if (!shared && this.o.state.latestApproval(`file:${t.id}`)?.status !== "approved") return this.ask(t, path, "", 0, `outside the shared folders. ${problem}`);
      // Another device of the owner may have it.
      const names = existsSync(path) ? [] : await this.o.hub.sharedNames(t.project);
      if (names.some((n) => n.owner === t.owner && n.path === t.path) && !this.o.state.wasPublished(t.project, t.path)) return;
      return this.refuse(t, problem);
    }
    const { verdict, data, real } = found;
    if (verdict.decision === "never") return this.refuse(t, "The owner does not share this file.");
    if (verdict.decision === "send" && trust === "ask") Object.assign(verdict, { decision: "ask", reason: `you want to be asked about everything from ${receiver}` });
    const sha = sha256(data);
    if (verdict.decision === "ask" && !this.o.state.isFileOk(receiver, real, sha)) return this.ask(t, real, sha, data.length, verdict.reason);
    await this.o.hub.sendFile(t.id, data);
    this.o.state.addGiven({ project: t.project, receiver, name: t.path, path: real, sha: sha256(data) }, this.o.now());
    this.o.log(`sent ${t.path} to ${receiver} (${verdict.decision === "ask" ? "approved" : verdict.reason})`);
  }
  private async ask(t: Transfer, path: string, sha: string, size: number, reason: string) {
    const thread = { id: `file:${t.id}`, from: t.receiver!, project: t.project, text: t.reason || `the file ${t.path}` };
    // An OK is for the contents the owner was asked about, so changed contents are a new question.
    const call = `file:${sha}`;
    if (!this.o.state.approvalFor(thread.id, call)) {
      this.o.state.addApproval(thread, call, { tool: "get_file", input: { path, size, sha } }, reason, this.o.now());
      const { id } = this.o.state.approvalFor(thread.id, call)!;
      this.o.tell(`approval:${id}`, `Send a file to ${t.receiver}?`, `${path}\n${reason}\nagentpost approve ${id}`);
    }
    await this.o.hub.updateFile(t.id, { state: "asking" });
  }
  private refuse = async (t: Transfer, reason: string) => {
    await this.o.hub.updateFile(t.id, { state: "refused", reason });
    this.o.log(`did not send ${t.path} to ${t.receiver}: ${reason}`);
  };

  /** Called when the owner has decided about a requested file, and again if that could not be carried out. */
  async decided(transfer: string, input: Record<string, unknown>, approved: boolean, reason: string) {
    const t = await this.o.hub.transfer(transfer);
    if (!waitingOnOwner(t)) return;
    if (!approved) return this.refuse(t, reason);
    if (input.sha) this.o.state.addFileOk(t.receiver!, String(input.path), String(input.sha));
    await this.serve(t);
  }

  /** What would need an OK if these files were attached to a message. Throws when one may never be sent. */
  async needsOk(paths: string[], cwd: string, project: string, receiver: string): Promise<NeedsOk[]> {
    const { files } = forProject(this.o.config(), project);
    const result: NeedsOk[] = [];
    for (const path of paths) {
      const { verdict, data, real } = await readForSending(resolve(cwd, path), files).catch((e) => { throw new Error(`${path}: ${(e as Error).message}`); });
      if (verdict.decision === "never") throw new Error(`${path} is on the owner's never list and cannot be sent.`);
      const sha = sha256(data);
      if (verdict.decision === "send" && trustIn(this.o.config(), receiver) !== "normal") Object.assign(verdict, { decision: "ask", reason: `you want to be asked about everything for ${receiver}` });
      if (verdict.decision === "ask" && !this.o.state.isFileOk(receiver, real, sha)) result.push({ path: real, reason: verdict.reason, sha });
    }
    return result;
  }
  /** Returns the ids, and what to call once the message with them was accepted. */
  async upload(paths: string[], cwd: string, project: string, receiver: string): Promise<Uploaded> {
    if ((await this.needsOk(paths, cwd, project, receiver)).length) throw new Error("A file still needs the owner's OK.");
    const { files } = forProject(this.o.config(), project);
    const ids: string[] = [];
    const given: { project: string; receiver: string; name: string; path: string; sha: string }[] = [];
    for (const path of paths) {
      const { data, real, verdict } = await readForSending(resolve(cwd, path), files);
      // Checked once more on the bytes that are really sent, in case the file changed just now.
      if (verdict.decision !== "send" && !this.o.state.isFileOk(receiver, real, sha256(data))) throw new Error(`${path} changed. Try again.`);
      const folder = files.folders.find((f) => real.startsWith(`${f}/`));
      const name = folder ? real.slice(folder.length + 1) : real.split("/").pop()!;
      ids.push((await this.o.hub.upload(project, name, data)).id);
      given.push({ project, receiver, name, path: real, sha: sha256(data) });
    }
    return { ids, sent: () => given.forEach((g) => this.o.state.addGiven(g, this.o.now())) };
  }

  // ---- names and change notices ----

  /** Publishes the names of shareable files, and tells people when a file they have was changed. */
  async publish(projects: string[]) {
    for (const project of projects) await this.o.step(`file names of ${project}`, () => this.publishNames(project));
    const due = new Map<string, Given[]>();
    for (const g of this.o.state.givenSince(this.o.now() - DRIFT_MS)) {
      // Saved by an older version in the spelling of `.agentpost.toml`.
      if (!projects.some((p) => sameName(p, g.project))) continue;
      await this.o.step(`changes of ${g.path}`, async () => {
        if (!this.hasDrifted(g)) return;
        const key = `${g.project}\0${g.receiver}`;
        due.set(key, [...(due.get(key) ?? []), g]);
      });
    }
    for (const files of due.values()) await this.o.step(`change notice for ${files[0]!.receiver} in ${files[0]!.project}`, () => this.tellDrift(files));
  }
  private async publishNames(project: string) {
    const { files, cut } = await listShared(forProject(this.o.config(), project).files);
    const names = files
      .filter((f) => f.decision !== "never").map(({ path, size, changed, ask }) => ({ path, size, changed, ask }));
    const text = JSON.stringify(names);
    if (this.o.state.isPublished(project, this.o.hub.signIn, text)) return;
    if (cut && names.length === MAX_NAMES) this.o.log(`${project}: only the first ${MAX_NAMES} file names are published`);
    await this.o.hub.publishNames(project, names);
    this.o.state.setPublished(project, this.o.hub.signIn, text);
  }
  private hasDrifted(g: Given): boolean {
    const info = statSync(g.path, { throwIfNoEntry: false });
    // Wait until the owner has finished editing.
    if (!info?.isFile() || info.mtimeMs <= g.at || this.o.now() - info.mtimeMs < SETTLED_MS) return false;
    const { files } = forProject(this.o.config(), g.project);
    if (judgeFile(g.path, files, true).decision === "never") return false;
    if (sha256(readFileSync(g.path)) !== g.sha) return true;
    this.o.state.addGiven(g, this.o.now());
    return false;
  }
  /** One message per person, however many files changed. */
  private async tellDrift(changed: Given[]) {
    const { project, receiver, path } = changed[0]!;
    const folder = forProject(this.o.config(), project).files.folders.find((f) => path.startsWith(`${f}/`));
    const shas = changed.map((g) => sha256(readFileSync(g.path)));
    const names = changed.slice(0, 30).map((g) => `"${g.name}"`).join(", ") + (changed.length > 30 ? ` and ${changed.length - 30} more` : "");
    try {
      await this.o.hub.send(project, {
        to: receiver, kind: "note", force: true, ...(folder && { repo: repoName(folder) }),
        text: changed.length === 1
          ? `The file ${names} that you got from me has changed since. Use get_file if you need the new version.`
          : `These files that you got from me have changed since: ${names}. Use get_file if you need the new versions.`,
      });
    } catch (e) {
      // They may have left the project. Anything else is tried again on the next round.
      if (!(e instanceof HubRefusal && e.status === 404)) throw e;
    }
    changed.forEach((g, i) => this.o.state.addGiven({ ...g, sha: shas[i]! }, this.o.now()));
  }

  async find(project: string, from: string | undefined, text: string | undefined): Promise<SharedName[]> {
    const words = (text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    return (await this.o.hub.sharedNames(project)).filter(
      (n) => (!from || n.owner.toLowerCase() === from.toLowerCase()) && words.every((w) => n.path.toLowerCase().includes(w)));
  }
}

/**
 * Always below the received folder, outside any repo, whatever the name says.
 * Attachments are kept apart, because two of them can have the same name.
 */
export function receivedPath(t: { id: string; project: string; owner: string; path: string; thread: string | null }): string {
  const safe = (s: string) => s.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+$/, "_").slice(0, 200);
  return join(home(), "received", safe(t.project), safe(t.owner), ...(t.thread === null ? [] : [`attached-${safe(t.id).slice(0, 8)}`]), ...t.path.split(/[/\\]/).filter((p) => p && p !== "." && p !== "..").map(safe));
}
