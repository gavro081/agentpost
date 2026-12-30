// Everything a signed-in client can do. Membership is checked in every method.
import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
  Activity, Availability, FileRequestBody, FileUpdateBody, HubEvent, Me, Member, Message, MoveBody, Profile, SendBody, SendResult, SharedName,
  SharedNamesBody, Thread, ThreadSummary, Transfer,
} from "../shared/api.ts";
import {
  LIMITS, RuleError, applyMove, blocksDuplicate, closeByHuman, duplicateKey, expire, keywords, newBudget, openThread, reopenByHuman,
  type Budget, type Move, type Side, type ThreadState,
} from "../shared/rules.ts";
import { HubError, hash } from "./admin.ts";
import type { Row, Store } from "./store.ts";

const CLAIM_MS = 5 * 60 * 1000;
const EVENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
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

type Notify = (type: HubEvent["type"], ref: string) => void;

export class Hub {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly listeners = new Map<number, Set<() => void>>();

  constructor(store: Store, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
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
        "SELECT p.name, m.role FROM memberships m JOIN projects p ON p.id = m.project WHERE m.account = ? ORDER BY p.name", c.account) as Me["projects"],
    };
  }
  setAvailability(c: Caller, availability: Availability) {
    this.store.run("UPDATE accounts SET availability = ? WHERE id = ?", availability, c.account);
  }
  members(c: Caller, project: string): Member[] {
    return this.store
      .all(
        `SELECT a.id, a.name, a.availability, m.role, f.profile FROM memberships m JOIN accounts a ON a.id = m.account
         LEFT JOIN profiles f ON f.project = m.project AND f.account = m.account WHERE m.project = ? ORDER BY a.name`,
        this.projectId(c, project))
      .map((m) => ({
        name: m.name, role: m.role, availability: m.availability, online: this.listeners.has(m.id),
        ...(m.profile ? (JSON.parse(m.profile) as Profile) : { helps: [], actions: [] }),
      }));
  }
  setProfile(c: Caller, project: string, profile: Profile) {
    this.store.run(
      "INSERT INTO profiles (project, account, profile) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET profile = excluded.profile",
      this.projectId(c, project), c.account, JSON.stringify(profile));
  }

  // ---- threads ----

  send(c: Caller, project: string, input: z.output<typeof SendBody>): SendResult {
    return this.write((notify) => {
      const projectId = this.projectId(c, project);
      const to = { id: this.resolve(c, project, projectId, input.to) };
      if (input.action && input.kind !== "request") throw new HubError(400, "bad-request", "An action is a request.");
      if (to.id === c.account) throw new HubError(400, "self", "You cannot send a message to yourself.");

      const key = duplicateKey(input.text);
      // An action is run anew each time, for example to see the latest logs.
      if (!input.force && !input.action) {
        const same = this.store
          .all("SELECT * FROM threads WHERE project = ? AND sender = ? AND receiver = ? AND dup_key = ? AND kind = ? ORDER BY created DESC",
            projectId, c.account, to.id, key, input.kind)
          .find((t) => blocksDuplicate(this.fresh(t, notify)));
        if (same) return { thread: this.view(c, same.id), duplicate: true };
      }

      const opened = this.store.one(
        `SELECT count(*) AS n FROM threads t JOIN messages m ON m.thread = t.id AND m.seq = 1
         WHERE t.sender = ? AND t.receiver = ? AND t.created > ? AND m.by = 'agent' AND (t.action IS NULL) = ?`,
        c.account, to.id, this.now() - 60 * 60 * 1000, input.action ? 0 : 1)!.n;
      if (input.by === "agent" && opened >= (input.action ? LIMITS.actionsPerHour : LIMITS.threadsPerHour))
        throw new RuleError("limit", `Your agent has already opened ${opened} threads with ${input.to} in the last hour. Tell your user.`);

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
        `INSERT INTO threads (id, project, repo, kind, sender, receiver, state, is_open, budget, parent, dup_key, created, updated, action)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, projectId, input.repo ?? null, input.kind, c.account, to.id, JSON.stringify(step.state),
        step.state.status === "open" ? 1 : 0, budgetId, input.parent ?? null, key, now, now, input.action ? JSON.stringify(input.action) : null);
      this.saveBudget(budgetId, step.budget);
      const seq = this.addMessage(id, "sender", c, input.by, "open", { text: input.text });
      this.attach(c, input.files, id, seq, to.id, projectId, notify);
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

  /** Any member of the project can close or reopen. */
  close(c: Caller, id: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      this.saveState(id, closeByHuman(this.fresh(row, notify), this.now()));
      notify("thread", id);
      return this.view(c, id);
    });
  }
  reopen(c: Caller, id: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      const step = reopenByHuman(this.fresh(row, notify), this.now());
      this.saveBudget(row.budget, step.budget);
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
      if (row.claim_device !== null && row.claim_device !== c.device && row.claim_until > this.now()) return false;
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
  threads(c: Caller, project: string, openOnly: boolean): ThreadSummary[] {
    this.expireDue();
    return this.store
      .all(`${THREAD_SQL} WHERE t.project = ? ${openOnly ? "AND t.is_open = 1" : ""} ORDER BY t.updated DESC LIMIT 200`, this.projectId(c, project))
      .map((row) => this.summary(c, row));
  }

  expireDue() {
    this.write((notify) => {
      for (const row of this.store.all("SELECT * FROM threads WHERE is_open = 1")) this.fresh(row, notify);
      this.store.run("DELETE FROM events WHERE at < ?", this.now() - EVENT_KEEP_MS);
      const old = this.store.all(
        "SELECT id FROM transfers WHERE state IN ('requested', 'asking', 'ready') AND updated < ?", this.now() - FILE_KEEP_MS);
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
      this.store.run("UPDATE transfers SET state = 'collected', updated = ? WHERE id = ?", this.now(), id);
      this.store.run("DELETE FROM contents WHERE transfer = ?", id);
      notify("file", id);
    });
  }
  /** Transfers in which this person still has something to do. */
  openTransfers(c: Caller): Transfer[] {
    this.expireDue();
    return this.store
      .all(
        `SELECT t.id FROM transfers t JOIN memberships m ON m.project = t.project AND m.account = ?
         WHERE (t.owner = ? AND t.state IN ('requested', 'asking')) OR (t.receiver = ? AND t.state = 'ready') ORDER BY t.created`,
        c.account, c.account, c.account)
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
        const t = this.store.one(
          type === "thread" ? "SELECT sender, receiver FROM threads WHERE id = ?" : "SELECT owner AS sender, receiver FROM transfers WHERE id = ?", ref)!;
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
      state, status: this.status(row, state), parent: row.parent, text: row.first_text, action: row.action ? JSON.parse(row.action) : null, createdAt: row.created, updatedAt: row.updated,
    };
  }
  private status(row: Row, state: ThreadState): string {
    if (state.status === "closed") return state.outcome;
    const { waiting } = state;
    if (waiting.on === "both-humans") return `limit reached, waiting for ${row.sender_name} or ${row.receiver_name}`;
    const [account, name, availability] =
      waiting.side === "sender" ? [row.sender, row.sender_name, row.sender_availability] : [row.receiver, row.receiver_name, row.receiver_availability];
    if (waiting.on === "human") return `waiting for ${name} to decide`;
    if (row.activity !== "idle") return row.activity === "working" ? `${name}'s agent is working on it` : `waiting for ${name}'s approval`;
    if (waiting.side === "sender") return `waiting for a reply from ${name}'s agent`;
    if (!this.listeners.has(account)) return `queued, ${name} is offline`;
    return availability === "available" ? "queued" : `queued, ${name} answers personally`;
  }
}

const THREAD_SQL = `
SELECT t.*, p.name AS project_name, s.name AS sender_name, r.name AS receiver_name,
  s.availability AS sender_availability, r.availability AS receiver_availability,
  (SELECT text FROM messages WHERE thread = t.id AND seq = 1) AS first_text
FROM threads t JOIN projects p ON p.id = t.project JOIN accounts s ON s.id = t.sender JOIN accounts r ON r.id = t.receiver`;
