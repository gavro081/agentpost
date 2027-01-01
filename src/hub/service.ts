// Everything a signed-in client can do. Membership is checked in every method.
import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
  Activity, Availability, FileRequestBody, FileUpdateBody, HubEvent, Me, Member, Message, MoveBody, Profile, SendBody, SendResult, SharedName,
  SharedNamesBody, Thread, ThreadSummary, Transfer, Usage, UsageRow,
} from "../shared/api.ts";
import { FeaturesBody, type Features } from "../shared/api.ts";
import {
  LIMITS, RuleError, applyMove, blocksDuplicate, closeByHuman, duplicateKey, expire, keywords, newBudget, openThread, reopenByHuman,
  type Budget, type Move, type Side, type ThreadState,
} from "../shared/rules.ts";
import { HubError, hash, secret } from "./admin.ts";
import { Board } from "./board.ts";
import type { Row, Store } from "./store.ts";

const CLAIM_MS = 5 * 60 * 1000;
const EVENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const WEB_SESSION_MS = 12 * 60 * 60 * 1000;
const FILE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Uncollected files one person may have on the hub. */
const FILE_QUOTA = 500 * 1024 * 1024;
const notFound = () => new HubError(404, "not-found", "Not found, or not in one of your projects.");

export interface Caller {
  account: number;
  accountName: string;
  device: number;
  deviceName: string;
}

export type Notify = (type: HubEvent["type"], ref: string) => void;

export class Hub {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly listeners = new Map<number, Set<() => void>>();
  readonly board: Board;

  constructor(store: Store, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
    this.board = new Board(store, {
      now, write: (work) => this.write(work),
      project: (c, name) => {
        const id = this.projectId(c, name);
        this.needFeature(id, "board");
        return id;
      },
    });
  }

  authenticate(token: string): Caller | undefined {
    const row = this.store.one(
      "SELECT d.id, d.name, d.account, a.name AS account_name FROM devices d JOIN accounts a ON a.id = d.account WHERE d.hash = ?", hash(token));
    return row && { account: row.account, accountName: row.account_name, device: row.id, deviceName: row.name };
  }

  // ---- people ----

  me(c: Caller): Me {
    return {
      account: c.accountName,
      device: c.deviceName,
      availability: this.store.one("SELECT availability FROM accounts WHERE id = ?", c.account)!.availability,
      projects: this.store.all(
        "SELECT p.name, m.role, p.features FROM memberships m JOIN projects p ON p.id = m.project WHERE m.account = ? ORDER BY p.name", c.account)
        .map((p) => ({ name: p.name, role: p.role, features: FeaturesBody.parse(JSON.parse(p.features)) })),
    };
  }

  // ---- project admins ----

  setFeatures(c: Caller, project: string, features: Features) {
    const id = this.adminOf(c, project);
    this.store.transaction(() => {
      this.store.run("UPDATE projects SET features = ? WHERE id = ?", JSON.stringify(features), id);
      // What waits now must not go out when it is switched on again much later.
      if (!features.board || !features.host || !features.comments)
        this.store.run("UPDATE comments SET state = 'failed' WHERE state = 'waiting' AND repo IN (SELECT id FROM repos WHERE project = ?)", id);
    });
  }
  /** Adding never changes the role of someone who is already there; `setMember` does that. */
  addMember(c: Caller, project: string, name: string) {
    const projectId = this.adminOf(c, project);
    this.store.transaction(() => {
      const added = this.store.run(
        "INSERT OR IGNORE INTO memberships (project, account, role) VALUES (?, ?, 'member')", projectId, this.accountId(name));
      if (!added.changes) throw new HubError(409, "already-member", `${name} is already in this project. Nothing changed.`);
    });
  }
  setMember(c: Caller, project: string, name: string, role: Member["role"]) {
    const projectId = this.adminOf(c, project);
    this.store.transaction(() => {
      this.store.run(
        "INSERT INTO memberships (project, account, role) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role", projectId, this.accountId(name), role);
      this.keepAnAdmin(projectId);
    });
  }
  removeMember(c: Caller, project: string, name: string) {
    const projectId = this.adminOf(c, project);
    this.store.transaction(() => {
      this.store.run("DELETE FROM memberships WHERE project = ? AND account = (SELECT id FROM accounts WHERE name = ?)", projectId, name);
      this.keepAnAdmin(projectId);
    });
  }
  private accountId(name: string): number {
    const account = this.store.one("SELECT id FROM accounts WHERE name = ?", name);
    if (!account) throw new HubError(404, "no-account", `There is no account called "${name}". A server admin can create it.`);
    return account.id;
  }
  private keepAnAdmin(project: number) {
    if (!this.store.one("SELECT 1 FROM memberships WHERE project = ? AND role = 'admin'", project))
      throw new HubError(409, "last-admin", "A project needs at least one admin.");
  }
  private adminOf(c: Caller, project: string): number {
    const id = this.projectId(c, project);
    if (!this.store.one("SELECT 1 FROM memberships WHERE project = ? AND account = ? AND role = 'admin'", id, c.account))
      throw new HubError(403, "not-admin", "Only an admin of this project can do that.");
    return id;
  }
  featuresOf(project: number): Features {
    return FeaturesBody.parse(JSON.parse(this.store.one("SELECT features FROM projects WHERE id = ?", project)!.features));
  }
  private needFeature(project: number, feature: keyof Features) {
    if (!this.featuresOf(project)[feature])
      throw new HubError(409, "feature-off", "This is switched off in this project.");
  }

  // ---- the web page ----

  /** A one-time code for a link, which the page exchanges for a session. */
  webCode(c: Caller): string {
    const code = secret("web");
    this.store.run("DELETE FROM web_access WHERE expires < ?", this.now());
    this.store.run("INSERT INTO web_access (hash, account, kind, expires, device) VALUES (?, ?, 'code', ?, ?)", hash(code), c.account, this.now() + 5 * 60 * 1000, c.device);
    return code;
  }
  webSession(code: string): string {
    return this.store.transaction(() => {
      const row = this.store.one("SELECT account FROM web_access WHERE hash = ? AND kind = 'code' AND expires > ?", hash(code), this.now());
      if (!row) throw new HubError(401, "bad-link", "This link was already used or is too old. Run `agentpost web` again.");
      const session = secret("session");
      this.store.run("UPDATE web_access SET hash = ?, kind = 'session', expires = ? WHERE hash = ?", hash(session), this.now() + WEB_SESSION_MS, hash(code));
      return session;
    });
  }
  webCaller(session: string): Caller | undefined {
    const row = this.store.one(
      "SELECT a.id, a.name FROM web_access w JOIN accounts a ON a.id = w.account WHERE w.hash = ? AND w.kind = 'session' AND w.expires > ?", hash(session), this.now());
    return row && { account: row.id, accountName: row.name, device: 0, deviceName: "web page" };
  }
  endWebSession(session: string) {
    this.store.run("DELETE FROM web_access WHERE hash = ?", hash(session));
  }

  // ---- usage ----

  addUsage(c: Caller, thread: string, u: Usage) {
    const { row, side } = this.participant(c, thread);
    this.store.run(
      `INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
       runs = runs + excluded.runs, input = input + excluded.input, cached = cached + excluded.cached, output = output + excluded.output`,
      row.project, c.account, side === "sender" ? row.receiver : row.sender, u.model, Math.floor(this.now() / DAY_MS), u.runs, u.input, u.cached, u.output);
  }
  usage(c: Caller, project: string, days: number): UsageRow[] {
    return this.store.all(
      `SELECT o.name AS owner, s.name AS sender, u.model, sum(u.runs) AS runs, sum(u.input) AS input, sum(u.cached) AS cached, sum(u.output) AS output
       FROM usage u JOIN accounts o ON o.id = u.owner JOIN accounts s ON s.id = u.sender WHERE u.project = ? AND u.day > ?
       GROUP BY u.owner, u.sender, u.model ORDER BY sum(u.input) + sum(u.output) DESC`,
      this.projectId(c, project), Math.floor(this.now() / DAY_MS) - days) as unknown as UsageRow[];
  }

  setAvailability(c: Caller, availability: Availability) {
    this.store.run("UPDATE accounts SET availability = ? WHERE id = ?", availability, c.account);
  }
  members(c: Caller, project: string): Member[] {
    return this.store
      .all(
        `SELECT a.id, a.name, a.availability, m.role, m.project FROM memberships m JOIN accounts a ON a.id = m.account
         WHERE m.project = ? ORDER BY a.name`,
        this.projectId(c, project))
      .map((m) => ({
        name: m.name, role: m.role, availability: m.availability, online: this.listeners.has(m.id),
        ...this.profile(m.project, m.id),
      }));
  }
  /** What a person offers on any of their devices. */
  private profile(project: number, account: number): Profile {
    const all = this.store
      .all("SELECT f.profile FROM profiles f JOIN devices d ON d.id = f.device WHERE f.project = ? AND f.account = ? ORDER BY f.device", project, account)
      .map((f) => JSON.parse(f.profile) as Profile);
    const actions = new Map(all.flatMap((p) => p.actions).map((a) => [a.name, a]));
    return { helps: [...new Set(all.flatMap((p) => p.helps))], actions: [...actions.values()] };
  }
  setProfile(c: Caller, project: string, profile: Profile) {
    this.store.run(
      "INSERT INTO profiles (project, account, device, profile) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET profile = excluded.profile",
      this.projectId(c, project), c.account, c.device, JSON.stringify(profile));
  }

  // ---- threads ----

  send(c: Caller, project: string, input: z.output<typeof SendBody>): SendResult {
    return this.write((notify) => {
      const projectId = this.projectId(c, project);
      if (input.work !== undefined) this.needFeature(projectId, "board");
      const owner = input.work !== undefined ? this.board.owner(projectId, input.work) : undefined;
      if (owner === undefined && input.to === undefined) throw new HubError(400, "bad-request", "Who is it for?");
      const to = { id: owner ?? this.resolve(c, project, projectId, input.to!) };
      if (!this.store.one("SELECT 1 FROM memberships WHERE project = ? AND account = ?", projectId, to.id)) throw notFound();
      if (input.action && input.kind !== "request") throw new HubError(400, "bad-request", "An action is a request.");
      if (to.id === c.account) throw new HubError(400, "self", "You cannot send a message to yourself.");

      const key = duplicateKey(input.text);
      // An action is run anew each time, for example to see the latest logs.
      if (!input.force && !input.action) {
        // The same words about another repo or work item are a new matter. IS also matches two empty values.
        const same = this.store
          .all("SELECT * FROM threads WHERE project = ? AND sender = ? AND receiver = ? AND dup_key = ? AND kind = ? AND repo IS ? AND work IS ? ORDER BY created DESC",
            projectId, c.account, to.id, key, input.kind, input.repo ?? null, input.work ?? null)
          .find((t) => blocksDuplicate(this.fresh(t, notify)) && this.sameFiles(t.id, input.files));
        if (same) this.dropUploads(c, input.files);
        if (same) return { thread: this.view(c, same.id), duplicate: true };
      }

      const opened = this.store.one(
        `SELECT count(*) AS n FROM threads t JOIN messages m ON m.thread = t.id AND m.seq = 1
         WHERE t.sender = ? AND t.receiver = ? AND t.created > ? AND m.by = 'agent' AND (t.action IS NULL) = ? AND (t.kind = 'note') = ?`,
        c.account, to.id, this.now() - 60 * 60 * 1000, input.action ? 0 : 1, input.kind === "note" ? 1 : 0)!.n;
      if (input.by === "agent" && opened >= (input.action ? LIMITS.actionsPerHour : LIMITS.threadsPerHour))
        throw new RuleError("limit", `Your agent has already opened ${opened} threads with this person in the last hour. Tell your user.`);

      let budgetId: number | bigint;
      let budget = newBudget();
      if (input.parent !== undefined) {
        const parent = this.participant(c, input.parent);
        if (parent.row.project !== projectId) throw notFound();
        budgetId = parent.row.budget;
        budget = this.budget(parent.row);
      } else {
        budgetId = this.store.run("INSERT INTO budgets (messages, clarifies) VALUES (0, 0)").lastInsertRowid;
      }
      const now = this.now();
      const step = openThread(input.kind, input.by, budget, now);
      const id = randomUUID();
      this.store.run(
        `INSERT INTO threads (id, project, repo, kind, sender, receiver, state, is_open, budget, parent, dup_key, created, updated, action, work)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, projectId, input.repo ?? null, input.kind, c.account, to.id, JSON.stringify(step.state),
        step.state.status === "open" ? 1 : 0, budgetId, input.parent ?? null, key, now, now, input.action ? JSON.stringify(input.action) : null, input.work ?? null);
      this.saveBudget(budgetId, step.budget);
      const seq = this.addMessage(id, "sender", c, input.by, "open", { text: input.text });
      this.attach(c, input.files, id, seq, to.id, projectId, notify);
      if (input.kind === "note" && input.work !== undefined) {
        const { host, comments } = this.featuresOf(projectId);
        if (host && comments) this.board.addComment(id, input.work);
      }
      notify("thread", id);
      return { thread: this.view(c, id), duplicate: false };
    });
  }

  move(c: Caller, id: string, input: z.output<typeof MoveBody>): Thread {
    return this.write((notify) => {
      const { row, side } = this.participant(c, id);
      const state = this.fresh(row, notify);
      const last = this.store.one(
        "SELECT move FROM messages WHERE thread = ? AND side != ? AND move != 'open' ORDER BY seq DESC LIMIT 1", id, side);
      const step = applyMove(state, this.budget(row), { side, by: input.by }, input.move, last?.move as Move | undefined, this.now());
      this.saveBudget(row.budget, step.budget);
      const seq = this.addMessage(id, side, c, input.by, input.move, input);
      this.attach(c, input.files, id, seq, side === "sender" ? row.receiver : row.sender, row.project, notify);
      this.saveState(id, step.state);
      if (input.move === "answer" && row.action === null)
        this.store.run(
          "INSERT INTO answers (thread, project, question, answer) VALUES (?, ?, (SELECT text FROM messages WHERE thread = ? AND seq = 1), ?)",
          id, row.project, id, input.text);
      notify("thread", id);
      return this.view(c, id);
    });
  }

  /** Answered threads that share words with the text, best match first. */
  search(c: Caller, project: string, text: string): Thread[] {
    const projectId = this.projectId(c, project);
    // Every word is quoted, so nothing in the text is read as search syntax.
    const query = keywords(text).slice(0, 30).map((w) => `"${w}"`).join(" OR ");
    if (!query) return [];
    return this.store
      .all("SELECT thread FROM answers WHERE answers MATCH ? AND project = ? ORDER BY bm25(answers, 0, 0, 3, 1) LIMIT 10", query, projectId)
      .map((r) => this.view(c, r.thread));
  }

  /** Any member of the project can close or reopen. Only the two people can add a text, because it goes to the receiver's agent. */
  close(c: Caller, id: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      this.saveState(id, closeByHuman(this.fresh(row, notify), this.now()));
      notify("thread", id);
      return this.view(c, id);
    });
  }
  reopen(c: Caller, id: string, text?: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      if (text && row.sender !== c.account && row.receiver !== c.account)
        throw new HubError(403, "not-participant", "Only the two people in this thread can say something in it. You can reopen it without a text.");
      const step = reopenByHuman(this.fresh(row, notify), this.now());
      this.saveBudget(row.budget, step.budget);
      if (text) this.addMessage(id, row.receiver === c.account ? "receiver" : "sender", c, "human", "reply", { text });
      this.saveState(id, step.state);
      // The answer was not good enough, so it is not offered to others.
      this.store.run("DELETE FROM answers WHERE thread = ?", id);
      notify("thread", id);
      return this.view(c, id);
    });
  }

  /** Makes sure only one of a person's devices handles a turn. Repeat it to keep the claim. */
  claim(c: Caller, id: string): boolean {
    return this.write((notify) => {
      const { row, side } = this.participant(c, id);
      const state = this.fresh(row, notify);
      if (state.status !== "open" || state.waiting.on !== "agent" || state.waiting.side !== side) return false;
      if (!this.isMember(row.project, side === "sender" ? row.receiver : row.sender)) return false;
      if (row.claim_device !== null && row.claim_device !== c.device && row.claim_until > this.now()) return false;
      // What the last holder was doing does not count for a new claim.
      if (row.claim_device !== c.device || row.claim_until <= this.now()) this.store.run("UPDATE threads SET activity = 'idle' WHERE id = ?", id);
      this.store.run("UPDATE threads SET claim_device = ?, claim_until = ? WHERE id = ?", c.device, this.now() + CLAIM_MS, id);
      return true;
    });
  }
  setActivity(c: Caller, id: string, activity: Activity) {
    this.write((notify) => {
      const { row } = this.participant(c, id);
      if (row.claim_device !== c.device) throw new HubError(409, "not-claimed", "Another device is handling this thread.");
      if (row.activity === activity) return;
      this.store.run("UPDATE threads SET activity = ? WHERE id = ?", activity, id);
      notify("thread", id);
    });
  }

  thread(c: Caller, id: string): Thread {
    this.expireDue();
    return this.view(c, id);
  }
  /** All open threads, and the latest `closed` ones that are not. */
  threads(c: Caller, project: string, closed: number): ThreadSummary[] {
    this.expireDue();
    const projectId = this.projectId(c, project);
    return this.store
      .all(
        `${THREAD_SQL} WHERE t.project = ? AND (t.is_open = 1 OR t.id IN
           (SELECT id FROM threads WHERE project = ? AND is_open = 0 ORDER BY updated DESC, rowid DESC LIMIT ?)) ORDER BY t.updated DESC, t.rowid DESC`,
        projectId, projectId, closed)
      .map((row) => this.summary(c, row));
  }

  expireDue() {
    this.write((notify) => {
      for (const row of this.store.all("SELECT * FROM threads WHERE is_open = 1")) {
        const state = this.fresh(row, notify);
        // Nothing is done any more for someone who has left the project, or asked of them.
        if (state.status !== "open" || (this.isMember(row.project, row.sender) && this.isMember(row.project, row.receiver))) continue;
        this.saveState(row.id, closeByHuman(state, this.now()));
        notify("thread", row.id);
      }
      this.store.run("DELETE FROM events WHERE at < ?", this.now() - EVENT_KEEP_MS);
      const old = this.store.all(
        `SELECT id FROM transfers t WHERE state IN ('requested', 'asking', 'ready') AND (updated < ?
         OR NOT EXISTS (SELECT 1 FROM memberships m WHERE m.project = t.project AND m.account = t.owner)
         OR (receiver IS NOT NULL AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.project = t.project AND m.account = t.receiver)))`,
        this.now() - FILE_KEEP_MS);
      for (const { id } of old) {
        this.store.run("UPDATE transfers SET state = 'expired', updated = ? WHERE id = ?", this.now(), id);
        this.store.run("DELETE FROM contents WHERE transfer = ?", id);
        notify("file", id);
      }
    });
  }

  // ---- files ----

  /** Replaces the names this device shares in a project. Contents are never listed. */
  publishNames(c: Caller, project: string, { files }: z.output<typeof SharedNamesBody>) {
    this.store.run(
      "INSERT INTO shared_names (project, account, device, files) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET files = excluded.files",
      this.projectId(c, project), c.account, c.device, JSON.stringify(files));
  }
  sharedNames(c: Caller, project: string): SharedName[] {
    return this.store
      .all(
        `SELECT a.name, s.files FROM shared_names s JOIN accounts a ON a.id = s.account JOIN devices d ON d.id = s.device
         JOIN memberships m ON m.project = s.project AND m.account = s.account WHERE s.project = ? ORDER BY a.name`,
        this.projectId(c, project))
      .flatMap((row) => (JSON.parse(row.files) as Omit<SharedName, "owner">[]).map((f) => ({ owner: row.name as string, ...f })));
  }

  requestFile(c: Caller, project: string, input: z.output<typeof FileRequestBody>): Transfer {
    return this.write((notify) => {
      const projectId = this.projectId(c, project);
      this.needFeature(projectId, "files");
      const owner = this.member(c, project, projectId, input.from);
      if (owner === c.account) throw new HubError(400, "self", "That is your own file.");
      const same = this.store.one(
        `SELECT id FROM transfers WHERE project = ? AND owner = ? AND receiver = ? AND receiver_device = ? AND path = ? AND state IN ('requested', 'asking')`,
        projectId, owner, c.account, c.device, input.path);
      if (same) return this.transfer(c, same.id);
      const id = randomUUID();
      this.store.run(
        `INSERT INTO transfers (id, project, owner, receiver, receiver_device, path, reason, state, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)`,
        id, projectId, owner, c.account, c.device, input.path, input.reason, this.now(), this.now());
      notify("file", id);
      return this.transfer(c, id);
    });
  }
  /** Stores a file to be attached to a message. Nobody else can see it until then. */
  upload(c: Caller, project: string, name: string, data: Buffer): Transfer {
    return this.write(() => {
      const id = randomUUID();
      this.needFeature(this.projectId(c, project), "files");
      this.store.run(
        "INSERT INTO transfers (id, project, owner, path, state, created, updated) VALUES (?, ?, ?, ?, 'ready', ?, ?)",
        id, this.projectId(c, project), c.account, name, this.now(), this.now());
      this.saveContent(c, id, data);
      return this.transfer(c, id);
    });
  }
  /** The owner's client sends a requested file. */
  sendFile(c: Caller, id: string, data: Buffer): Transfer {
    return this.write((notify) => {
      this.requested(c, id);
      this.needFeature(this.transferRow(c, id).project, "files");
      this.saveContent(c, id, data);
      notify("file", id);
      return this.transfer(c, id);
    });
  }
  updateFile(c: Caller, id: string, input: z.output<typeof FileUpdateBody>): Transfer {
    return this.write((notify) => {
      this.requested(c, id);
      this.store.run(
        "UPDATE transfers SET state = ?, reason = CASE WHEN ? = 'refused' THEN ? ELSE reason END, updated = ? WHERE id = ?",
        input.state, input.state, input.state === "refused" ? input.reason : "", this.now(), id);
      notify("file", id);
      return this.transfer(c, id);
    });
  }
  content(c: Caller, id: string): Buffer {
    const t = this.transferRow(c, id);
    const row = t.receiver === c.account && t.state === "ready" ? this.store.one("SELECT data FROM contents WHERE transfer = ?", id) : undefined;
    if (!row) throw notFound();
    return Buffer.from(row.data);
  }
  /** The receiver has saved the file, so the hub can forget it. */
  collected(c: Caller, id: string) {
    this.write((notify) => {
      const t = this.transferRow(c, id);
      if (t.receiver !== c.account) throw notFound();
      if (t.state !== "ready") return;
      // Any device of the receiver may be the one that answers, so an attachment stays until all of them have it.
      this.store.run("INSERT OR IGNORE INTO collected VALUES (?, ?)", id, c.device);
      if (t.receiver_device === null &&
        this.store.one("SELECT 1 FROM devices WHERE account = ? AND id NOT IN (SELECT device FROM collected WHERE transfer = ?)", c.account, id)) return;
      this.store.run("UPDATE transfers SET state = 'collected', updated = ? WHERE id = ?", this.now(), id);
      this.store.run("DELETE FROM contents WHERE transfer = ?", id);
      notify("file", id);
    });
  }
  /** Transfers in which this person still has something to do, or waits for the owner. */
  openTransfers(c: Caller): Transfer[] {
    this.expireDue();
    return this.store
      .all(
        `SELECT t.id FROM transfers t JOIN memberships m ON m.project = t.project AND m.account = ?
         WHERE (t.owner = ? AND t.state IN ('requested', 'asking')) OR (t.receiver = ? AND (t.state IN ('requested', 'asking') OR (t.state = 'ready'
           AND NOT EXISTS (SELECT 1 FROM collected k WHERE k.transfer = t.id AND k.device = ?)))) ORDER BY t.created`,
        c.account, c.account, c.account, c.device)
      .map(({ id }) => this.transfer(c, id));
  }
  transfer(c: Caller, id: string): Transfer {
    const t = this.transferRow(c, id);
    return {
      id, project: t.project_name, owner: t.owner_name, receiver: t.receiver_name, side: t.owner === c.account ? "owner" : "receiver",
      path: t.path, reason: t.reason, state: t.state, size: t.size, hash: t.hash, thread: t.thread,
      forThisDevice: t.receiver_device === null || t.receiver_device === c.device, updatedAt: t.updated,
    };
  }

  private transferRow(c: Caller, id: string): Row {
    const row = this.store.one(
      `SELECT t.*, p.name AS project_name, o.name AS owner_name, r.name AS receiver_name FROM transfers t
       JOIN memberships m ON m.project = t.project AND m.account = ? JOIN projects p ON p.id = t.project
       JOIN accounts o ON o.id = t.owner LEFT JOIN accounts r ON r.id = t.receiver
       WHERE t.id = ? AND (t.owner = ? OR t.receiver = ?)`, c.account, id, c.account, c.account);
    if (!row) throw notFound();
    return row;
  }
  private requested(c: Caller, id: string) {
    const t = this.transferRow(c, id);
    if (t.owner !== c.account) throw notFound();
    if (t.state !== "requested" && t.state !== "asking") throw new HubError(409, "done", "This request was already handled.");
    // The person may have left the project since asking.
    if (!this.store.one("SELECT 1 FROM memberships WHERE project = ? AND account = ?", t.project, t.receiver))
      throw new HubError(409, "left", "The receiver is no longer in this project.");
  }
  private saveContent(c: Caller, id: string, data: Buffer) {
    const used = this.store.one("SELECT coalesce(sum(size), 0) AS n FROM transfers WHERE owner = ? AND state = 'ready'", c.account)!.n;
    if (used + data.length > FILE_QUOTA) throw new HubError(413, "quota", "Too many of your files are waiting to be collected.");
    this.store.run("INSERT INTO contents (transfer, data) VALUES (?, ?)", id, data);
    this.store.run(
      "UPDATE transfers SET state = 'ready', size = ?, hash = ?, updated = ? WHERE id = ?",
      data.length, createHash("sha256").update(data).digest("hex"), this.now(), id);
  }
  private attach(c: Caller, ids: string[], thread: string, seq: number, receiver: number, project: number, notify: Notify) {
    for (const id of ids) {
      const done = this.store.run(
        `UPDATE transfers SET thread = ?, seq = ?, receiver = ?, updated = ?
         WHERE id = ? AND owner = ? AND project = ? AND receiver IS NULL AND state = 'ready'`,
        thread, seq, receiver, this.now(), id, c.account, project);
      if (done.changes !== 1) throw new HubError(400, "bad-file", "One of the attached files is not available any more. Send it again.");
      notify("file", id);
    }
  }

  /** Whether the thread was opened with exactly these contents. */
  private sameFiles(thread: string, ids: string[]): boolean {
    const hashes = (rows: Row[]) => rows.map((f) => `${f.path} ${f.hash}`).sort().join("\n");
    return hashes(this.store.all("SELECT path, hash FROM transfers WHERE thread = ? AND seq = 1", thread)) ===
      hashes(ids.flatMap((id) => this.store.one("SELECT path, hash FROM transfers WHERE id = ?", id) ?? []));
  }
  private dropUploads(c: Caller, ids: string[]) {
    for (const id of ids) {
      if (!this.store.one("SELECT 1 FROM transfers WHERE id = ? AND owner = ? AND receiver IS NULL", id, c.account)) continue;
      this.store.run("DELETE FROM contents WHERE transfer = ?", id);
      this.store.run("DELETE FROM transfers WHERE id = ?", id);
    }
  }

  // ---- events ----

  lastEvent(): number {
    return this.store.one("SELECT seq FROM sqlite_sequence WHERE name = 'events'")?.seq ?? 0;
  }
  events(c: Caller, after: number): HubEvent[] {
    return this.store.all("SELECT id, type, ref FROM events WHERE account = ? AND id > ? ORDER BY id LIMIT 500", c.account, after) as unknown as HubEvent[];
  }
  /** Calls `wake` when there may be new events. While subscribed, the person counts as online. */
  subscribe(c: Caller, wake: () => void): () => void {
    const set = this.listeners.get(c.account) ?? new Set();
    this.listeners.set(c.account, set.add(wake));
    return () => {
      set.delete(wake);
      if (set.size === 0 && this.listeners.get(c.account) === set) this.listeners.delete(c.account);
    };
  }

  // ---- helpers ----

  /** Runs a change in a transaction, and wakes the people concerned once it is saved. */
  private write<T>(work: (notify: Notify) => T): T {
    const wake = new Set<number>();
    const result = this.store.transaction(() =>
      work((type, ref) => {
        const t = this.store.one({
          thread: "SELECT sender, receiver FROM threads WHERE id = ?",
          file: "SELECT owner AS sender, receiver FROM transfers WHERE id = ?",
          overlap: "SELECT x.account AS sender, y.account AS receiver FROM overlaps o JOIN work x ON x.id = o.a JOIN work y ON y.id = o.b WHERE o.id = ?",
        }[type], ref)!;
        for (const account of [t.sender, t.receiver]) {
          if (account === null) continue;
          this.store.run("INSERT INTO events (account, type, ref, at) VALUES (?, ?, ?, ?)", account, type, ref, this.now());
          wake.add(account);
        }
      }));
    for (const account of wake) this.listeners.get(account)?.forEach((f) => f());
    return result;
  }

  private projectId(c: Caller, name: string): number {
    const row = this.store.one("SELECT p.id FROM projects p JOIN memberships m ON m.project = p.id WHERE p.name = ? AND m.account = ?", name, c.account);
    if (!row) throw notFound();
    return row.id;
  }
  private isMember = (project: number, account: number): boolean =>
    this.store.one("SELECT 1 FROM memberships WHERE project = ? AND account = ?", project, account) !== undefined;
  /** Who a message to this name or capability would go to. */
  whoIs(c: Caller, project: string, to: string): string {
    return this.store.one("SELECT name FROM accounts WHERE id = ?", this.resolve(c, project, this.projectId(c, project), to))!.name;
  }
  /** A member's name, or something a member offers to help with: "staging infra". Prefers who can answer now. */
  private resolve(c: Caller, project: string, projectId: number, to: string): number {
    if (this.store.one("SELECT 1 FROM accounts a JOIN memberships m ON m.account = a.id WHERE m.project = ? AND a.name = ?", projectId, to))
      return this.member(c, project, projectId, to);
    const words = duplicateKey(to).split(" ").filter(Boolean);
    const able = this.members(c, project).filter(
      (m) => m.name !== c.accountName && words.length > 0 && m.helps.some((h) => words.every((w) => duplicateKey(h).split(" ").includes(w))));
    const rank = (m: Member) => (m.online ? 2 : 0) + (m.availability === "available" ? 1 : 0);
    const best = able.sort((a, b) => rank(b) - rank(a))[0];
    return this.member(c, project, projectId, best?.name ?? to);
  }
  private member(c: Caller, project: string, projectId: number, name: string): number {
    const row = this.store.one(
      "SELECT a.id FROM accounts a JOIN memberships m ON m.account = a.id WHERE m.project = ? AND a.name = ?", projectId, name);
    if (row) return row.id;
    const others = this.members(c, project).filter((m) => m.name !== c.accountName)
      .map((m) => (m.helps.length ? `${m.name} (${m.helps.join(", ")})` : m.name));
    throw new HubError(404, "no-such-member", `Nobody in this project is called "${name}" or offers that. Members: ${others.join("; ") || "nobody else yet"}.`);
  }
  private row(c: Caller, id: string): Row {
    const row = this.store.one(
      "SELECT t.* FROM threads t JOIN memberships m ON m.project = t.project AND m.account = ? WHERE t.id = ?", c.account, id);
    if (!row) throw notFound();
    return row;
  }
  private participant(c: Caller, id: string): { row: Row; side: Side } {
    const row = this.row(c, id);
    if (row.sender !== c.account && row.receiver !== c.account)
      throw new HubError(403, "not-participant", "Only the two people in this thread can do that.");
    return { row, side: row.sender === c.account ? "sender" : "receiver" };
  }

  /** The current state, after expiring the thread if its time is up. */
  private fresh(row: Row, notify: Notify): ThreadState {
    const state = JSON.parse(row.state) as ThreadState;
    const expired = expire(state, this.now());
    if (!expired) return state;
    this.saveState(row.id, expired);
    notify("thread", row.id);
    return expired;
  }
  private saveState(id: string, state: ThreadState) {
    this.store.run(
      "UPDATE threads SET state = ?, is_open = ?, updated = ?, activity = 'idle', claim_device = NULL, claim_until = 0 WHERE id = ?",
      JSON.stringify(state), state.status === "open" ? 1 : 0, this.now(), id);
  }
  private budget(row: Row): Budget {
    const b = this.store.one("SELECT messages, clarifies FROM budgets WHERE id = ?", row.budget)!;
    return { messages: b.messages, clarifies: b.clarifies };
  }
  private saveBudget(id: number | bigint, b: Budget) {
    this.store.run("UPDATE budgets SET messages = ?, clarifies = ? WHERE id = ?", b.messages, b.clarifies, id);
  }
  private addMessage(
    thread: string, side: Side, c: Caller, by: string, move: string,
    m: { text: string; reasoning?: string | undefined; evidence?: string | undefined; next?: string | undefined },
  ): number {
    this.store.run(
      `INSERT INTO messages (thread, seq, side, author, by, move, text, reasoning, evidence, next, at)
       VALUES (?, (SELECT count(*) + 1 FROM messages WHERE thread = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      thread, thread, side, c.account, by, move, m.text, m.reasoning ?? null, m.evidence ?? null, m.next ?? null, this.now());
    return this.store.one("SELECT max(seq) AS seq FROM messages WHERE thread = ?", thread)!.seq;
  }

  private view(c: Caller, id: string): Thread {
    this.row(c, id);
    const files = this.store.all("SELECT id, path, size, seq FROM transfers WHERE thread = ? ORDER BY created", id);
    const filesOf = (seq: number) => files.filter((f) => f.seq === seq).map((f) => ({ id: f.id, name: f.path, size: f.size }));
    const messages = this.store
      .all("SELECT m.*, a.name AS author_name FROM messages m JOIN accounts a ON a.id = m.author WHERE m.thread = ? ORDER BY m.seq", id)
      .map((m): Message => ({
        seq: m.seq, side: m.side, author: m.author_name, by: m.by, move: m.move, text: m.text, at: m.at,
        ...(m.reasoning && { reasoning: m.reasoning }), ...(m.evidence && { evidence: m.evidence }), ...(m.next && { next: m.next }),
        ...(files.some((f) => f.seq === m.seq) && { files: filesOf(m.seq) }),
      }));
    return { ...this.summary(c, this.store.one(`${THREAD_SQL} WHERE t.id = ?`, id)!), messages };
  }
  private summary(c: Caller, row: Row): ThreadSummary {
    const state = JSON.parse(row.state) as ThreadState;
    return {
      id: row.id, project: row.project_name, repo: row.repo, kind: row.kind, from: row.sender_name, to: row.receiver_name,
      side: row.sender === c.account ? "sender" : row.receiver === c.account ? "receiver" : null,
      state, status: this.status(row, state), parent: row.parent,
      work: row.work === null ? null : { id: row.work, goal: row.work_goal, branch: row.work_branch },
      comment: (this.store.one("SELECT url, state FROM comments WHERE thread = ?", row.id) as ThreadSummary["comment"] | undefined) ?? null,
      text: row.first_text, action: row.action ? JSON.parse(row.action) : null, createdAt: row.created, updatedAt: row.updated,
    };
  }
  private status(row: Row, state: ThreadState): string {
    if (state.status === "closed") return state.outcome;
    const { waiting } = state;
    if (waiting.on === "both-humans") return `limit reached, waiting for ${row.sender_name} or ${row.receiver_name}`;
    const [account, name, availability] =
      waiting.side === "sender" ? [row.sender, row.sender_name, row.sender_availability] : [row.receiver, row.receiver_name, row.receiver_availability];
    if (waiting.on === "human") return `waiting for ${name} to decide`;
    // The client renews its claim every minute. Without that, its machine is off or asleep.
    if (row.activity !== "idle" && row.claim_until > this.now()) return row.activity === "working" ? `${name}'s agent is working on it` : `waiting for ${name}'s approval`;
    if (waiting.side === "sender") return `waiting for a reply from ${name}'s agent`;
    if (!this.listeners.has(account)) return `queued, ${name} is offline`;
    return availability === "available" ? "queued" : `queued, ${name} answers personally`;
  }
}

const THREAD_SQL = `
SELECT t.*, p.name AS project_name, s.name AS sender_name, r.name AS receiver_name,
  s.availability AS sender_availability, r.availability AS receiver_availability, w.goal AS work_goal, w.branch AS work_branch,
  (SELECT text FROM messages WHERE thread = t.id AND seq = 1) AS first_text
FROM threads t JOIN projects p ON p.id = t.project JOIN accounts s ON s.id = t.sender JOIN accounts r ON r.id = t.receiver
LEFT JOIN work w ON w.id = t.work`;
