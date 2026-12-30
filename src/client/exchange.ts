// Moves files between this machine and the hub. No model is involved.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SharedName, Transfer } from "../shared/api.ts";
import { forProject, home, repoName, trustIn, type Config } from "./config.ts";
import { judgeFile, listFolder, locate, readForSending } from "./files.ts";
import { HubRefusal, type HubClient } from "./hub.ts";
import type { State } from "./state.ts";

const DRIFT_MS = 30 * 24 * 60 * 60 * 1000;
const SETTLED_MS = 60_000;
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const waitingOnOwner = (t: Transfer) => t.state === "requested" || t.state === "asking";

export interface ExchangeOptions {
  hub: HubClient;
  state: State;
  config: () => Config;
  now: () => number;
  log: (line: string) => void;
  tell: (key: string, title: string, body: string) => void;
}
export interface FetchResult {
  state: Transfer["state"];
  /** Where the file was saved. */
  local?: string;
  reason: string;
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
  private publishing = false;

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
    for (const t of await this.o.hub.transfers()) await this.check(t.id).catch((e) => this.o.log(`file: ${(e as Error).message}`));
  }

  private async handle(id: string) {
    const t = await this.o.hub.transfer(id);
    if (t.side === "owner") {
      if (t.state === "requested") await this.serve(t);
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

  async fetch(project: string, from: string, path: string, reason: string, waitMs: number): Promise<FetchResult> {
    let t = await this.o.hub.requestFile(project, { from, path, reason });
    if (waitingOnOwner(t) && waitMs > 0) {
      const { id } = t;
      await new Promise<void>((done) => {
        const set = this.waiters.get(id) ?? new Set();
        this.waiters.set(id, set);
        const finish = () => {
          clearTimeout(timer);
          set.delete(finish);
          if (set.size === 0) this.waiters.delete(id);
          done();
        };
        const timer = setTimeout(finish, waitMs);
        set.add(finish);
        // It may have been answered before we started to listen.
        this.check(id).catch(() => {});
      });
      t = await this.o.hub.transfer(id);
    }
    const saved = this.o.state.received(t.id);
    if (saved) this.o.state.markReceivedShown(t.id);
    return { state: t.state, reason: t.reason, ...(saved?.local && { local: saved.local }) };
  }

  /** Makes sure files attached to messages are here, and returns where. */
  async localFiles(ids: string[]): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const id of ids) {
      if (!this.o.state.received(id)) await this.check(id).catch((e) => this.o.log(`file: ${(e as Error).message}`));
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
    let found;
    try {
      found = await readForSending(path, files);
    } catch (e) {
      // Another device of the owner may have it.
      const names = existsSync(path) ? [] : await this.o.hub.sharedNames(t.project);
      if (names.some((n) => n.owner === t.owner && n.path === t.path) && !this.o.state.wasPublished(t.project, t.path)) return;
      return this.refuse(t, (e as Error).message);
    }
    const { verdict, data, real } = found;
    if (verdict.decision === "never") return this.refuse(t, "The owner does not share this file.");
    if (verdict.decision === "send" && trust === "ask") Object.assign(verdict, { decision: "ask", reason: `you want to be asked about everything from ${receiver}` });
    if (verdict.decision === "ask" && !this.o.state.isFileOk(receiver, real, sha256(data))) {
      const thread = { id: `file:${t.id}`, from: receiver, project: t.project, text: t.reason || `the file ${t.path}` };
      if (!this.o.state.approvalFor(thread.id, "file")) {
        this.o.state.addApproval(thread, "file", { tool: "get_file", input: { path: real, size: data.length } }, verdict.reason, this.o.now());
        const { id } = this.o.state.approvalFor(thread.id, "file")!;
        this.o.tell(`approval:${id}`, `Send a file to ${receiver}?`, `${real}\n${verdict.reason}\nagentpost approve ${id}`);
      }
      await this.o.hub.updateFile(t.id, { state: "asking" });
      return;
    }
    await this.o.hub.sendFile(t.id, data);
    this.o.state.addGiven({ project: t.project, receiver, name: t.path, path: real, sha: sha256(data) }, this.o.now());
    this.o.log(`sent ${t.path} to ${receiver} (${verdict.decision === "ask" ? "approved" : verdict.reason})`);
  }
  private refuse = async (t: Transfer, reason: string) => {
    await this.o.hub.updateFile(t.id, { state: "refused", reason });
    this.o.log(`did not send ${t.path} to ${t.receiver}: ${reason}`);
  };

  /** Called when the owner has decided about a requested file. */
  async decided(transfer: string, path: string, approved: boolean, reason: string) {
    const t = await this.o.hub.transfer(transfer);
    if (!waitingOnOwner(t)) return;
    if (!approved) return this.refuse(t, reason);
    this.approveFile(t.receiver!, path);
    await this.serve(t);
  }
  /** An OK covers the contents as they are now, for this person. */
  approveFile(receiver: string, path: string) {
    this.o.state.addFileOk(receiver, path, sha256(readFileSync(path)));
  }

  /** What would need an OK if these files were attached to a message. Throws when one may never be sent. */
  async needsOk(paths: string[], cwd: string, project: string, receiver: string): Promise<NeedsOk[]> {
    const { files } = forProject(this.o.config(), project);
    const result: NeedsOk[] = [];
    for (const path of paths) {
      const { verdict, data, real } = await readForSending(resolve(cwd, path), files).catch((e) => { throw new Error(`${path}: ${(e as Error).message}`); });
      if (verdict.decision === "never") throw new Error(`${path} is on the owner's never list and cannot be sent.`);
      const sha = sha256(data);
      if (verdict.decision === "ask" && !this.o.state.isFileOk(receiver, real, sha)) result.push({ path: real, reason: verdict.reason, sha });
    }
    return result;
  }
  async upload(paths: string[], cwd: string, project: string, receiver: string): Promise<string[]> {
    if ((await this.needsOk(paths, cwd, project, receiver)).length) throw new Error("A file still needs the owner's OK.");
    const { files } = forProject(this.o.config(), project);
    const ids: string[] = [];
    for (const path of paths) {
      const { data, real, verdict } = await readForSending(resolve(cwd, path), files);
      // Checked once more on the bytes that are really sent, in case the file changed just now.
      if (verdict.decision !== "send" && !this.o.state.isFileOk(receiver, real, sha256(data))) throw new Error(`${path} changed. Try again.`);
      const folder = files.folders.find((f) => real.startsWith(`${f}/`));
      const name = folder ? real.slice(folder.length + 1) : real.split("/").pop()!;
      ids.push((await this.o.hub.upload(project, name, data)).id);
      this.o.state.addGiven({ project, receiver, name, path: real, sha: sha256(data) }, this.o.now());
    }
    return ids;
  }

  // ---- names and change notices ----

  /** Publishes the names of shareable files, and tells people when a file they have was changed. */
  async publish(projects: string[]) {
    if (this.publishing) return;
    this.publishing = true;
    try {
      for (const project of projects) {
        const { files } = forProject(this.o.config(), project);
        const names = (await Promise.all(files.folders.map((f) => listFolder(f, files)))).flat()
          .filter((f) => f.decision !== "never").map(({ path, size, changed, ask }) => ({ path, size, changed, ask }));
        const text = JSON.stringify(names);
        if (this.o.state.isPublished(project, this.o.hub.signIn, text)) continue;
        await this.o.hub.publishNames(project, names);
        this.o.state.setPublished(project, this.o.hub.signIn, text);
      }
      for (const g of this.o.state.givenSince(this.o.now() - DRIFT_MS)) if (projects.includes(g.project)) await this.checkDrift(g);
    } finally {
      this.publishing = false;
    }
  }
  private async checkDrift(g: { project: string; receiver: string; name: string; path: string; sha: string; at: number }) {
    const info = statSync(g.path, { throwIfNoEntry: false });
    // Wait until the owner has finished editing.
    if (!info?.isFile() || info.mtimeMs <= g.at || this.o.now() - info.mtimeMs < SETTLED_MS) return;
    const sha = sha256(readFileSync(g.path));
    const { files } = forProject(this.o.config(), g.project);
    if (sha !== g.sha && judgeFile(g.path, files, true).decision !== "never") {
      try {
        const folder = files.folders.find((f) => g.path.startsWith(`${f}/`));
        await this.o.hub.send(g.project, {
          to: g.receiver, kind: "note", force: true, ...(folder && { repo: repoName(folder) }),
          text: `The file "${g.name}" that you got from me has changed since. Use get_file if you need the new version.`,
        });
      } catch (e) {
        // They may have left the project. Anything else is tried again on the next round.
        if (!(e instanceof HubRefusal && e.status === 404)) throw e;
      }
    }
    this.o.state.addGiven({ ...g, sha }, this.o.now());
  }

  async find(project: string, from: string | undefined, text: string | undefined): Promise<SharedName[]> {
    const words = (text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    return (await this.o.hub.sharedNames(project)).filter(
      (n) => (!from || n.owner.toLowerCase() === from.toLowerCase()) && words.every((w) => n.path.toLowerCase().includes(w)));
  }
}

/** Always below the received folder, outside any repo, whatever the name says. */
export function receivedPath(t: { project: string; owner: string; path: string }): string {
  const safe = (s: string) => s.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+$/, "_").slice(0, 200);
  return join(home(), "received", safe(t.project), safe(t.owner), ...t.path.split(/[/\\]/).filter((p) => p && p !== "." && p !== "..").map(safe));
}
