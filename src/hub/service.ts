// Everything a signed-in client can do. Membership is checked in every method.
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
  Activity, Availability, HubEvent, Me, Member, Message, MoveBody, SendBody, SendResult, Thread, ThreadSummary,
} from "../shared/api.ts";
import {
  LIMITS, RuleError, applyMove, blocksDuplicate, closeByHuman, duplicateKey, expire, newBudget, openThread, reopenByHuman,
  type Budget, type Move, type Side, type ThreadState,
} from "../shared/rules.ts";
import { HubError, hash } from "./admin.ts";
import type { Row, Store } from "./store.ts";

const CLAIM_MS = 5 * 60 * 1000;
const EVENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const notFound = () => new HubError(404, "not-found", "Not found, or not in one of your projects.");

export interface Caller {
  account: number;
  accountName: string;
  device: number;
  deviceName: string;
}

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
        `SELECT a.id, a.name, a.availability, m.role FROM memberships m JOIN accounts a ON a.id = m.account WHERE m.project = ? ORDER BY a.name`,
        this.projectId(c, project))
      .map((m) => ({ name: m.name, role: m.role, availability: m.availability, online: this.listeners.has(m.id) }));
  }

  // ---- threads ----

  send(c: Caller, project: string, input: z.output<typeof SendBody>): SendResult {
    return this.write((notify) => {
      const projectId = this.projectId(c, project);
      const to = this.store.one(
        "SELECT a.id FROM accounts a JOIN memberships m ON m.account = a.id WHERE m.project = ? AND a.name = ?", projectId, input.to);
      if (!to) {
        const names = this.members(c, project).map((m) => m.name).filter((n) => n !== c.accountName);
        throw new HubError(404, "no-such-member", `"${input.to}" is not in this project. Members: ${names.join(", ") || "nobody else yet"}.`);
      }
      if (to.id === c.account) throw new HubError(400, "self", "You cannot send a message to yourself.");

      const key = duplicateKey(input.text);
      if (!input.force) {
        const same = this.store
          .all("SELECT * FROM threads WHERE project = ? AND sender = ? AND receiver = ? AND dup_key = ? AND kind = ? ORDER BY created DESC",
            projectId, c.account, to.id, key, input.kind)
          .find((t) => blocksDuplicate(this.fresh(t, notify)));
        if (same) return { thread: this.view(c, same.id), duplicate: true };
      }

      const opened = this.store.one(
        `SELECT count(*) AS n FROM threads t JOIN messages m ON m.thread = t.id AND m.seq = 1
         WHERE t.sender = ? AND t.receiver = ? AND t.created > ? AND m.by = 'agent'`,
        c.account, to.id, this.now() - 60 * 60 * 1000)!.n;
      if (input.by === "agent" && opened >= LIMITS.threadsPerHour)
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
        `INSERT INTO threads (id, project, repo, kind, sender, receiver, state, is_open, budget, parent, dup_key, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, projectId, input.repo ?? null, input.kind, c.account, to.id, JSON.stringify(step.state),
        step.state.status === "open" ? 1 : 0, budgetId, input.parent ?? null, key, now, now);
      this.saveBudget(budgetId, step.budget);
      this.addMessage(id, "sender", c, input.by, "open", { text: input.text });
      notify(id);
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
      this.addMessage(id, side, c, input.by, input.move, input);
      this.saveState(id, step.state);
      notify(id);
      return this.view(c, id);
    });
  }

  /** Any member of the project can close or reopen. */
  close(c: Caller, id: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      this.saveState(id, closeByHuman(this.fresh(row, notify), this.now()));
      notify(id);
      return this.view(c, id);
    });
  }
  reopen(c: Caller, id: string): Thread {
    return this.write((notify) => {
      const row = this.row(c, id);
      const step = reopenByHuman(this.fresh(row, notify), this.now());
      this.saveBudget(row.budget, step.budget);
      this.saveState(id, step.state);
      notify(id);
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
      notify(id);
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
    if (!this.store.one("SELECT 1 FROM threads WHERE is_open = 1 LIMIT 1")) return;
    this.write((notify) => {
      for (const row of this.store.all("SELECT * FROM threads WHERE is_open = 1")) this.fresh(row, notify);
      this.store.run("DELETE FROM events WHERE at < ?", this.now() - EVENT_KEEP_MS);
    });
  }

  // ---- events ----

  lastEvent(): number {
    return this.store.one("SELECT seq FROM sqlite_sequence WHERE name = 'events'")?.seq ?? 0;
  }
  events(c: Caller, after: number): HubEvent[] {
    return this.store.all("SELECT id, thread FROM events WHERE account = ? AND id > ? ORDER BY id LIMIT 500", c.account, after) as unknown as HubEvent[];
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
  private write<T>(work: (notify: (thread: string) => void) => T): T {
    const wake = new Set<number>();
    const result = this.store.transaction(() =>
      work((thread) => {
        const t = this.store.one("SELECT sender, receiver FROM threads WHERE id = ?", thread)!;
        for (const account of [t.sender, t.receiver]) {
          this.store.run("INSERT INTO events (account, thread, at) VALUES (?, ?, ?)", account, thread, this.now());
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
  private fresh(row: Row, notify: (thread: string) => void): ThreadState {
    const state = JSON.parse(row.state) as ThreadState;
    const expired = expire(state, this.now());
    if (!expired) return state;
    this.saveState(row.id, expired);
    notify(row.id);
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
  ) {
    this.store.run(
      `INSERT INTO messages (thread, seq, side, author, by, move, text, reasoning, evidence, next, at)
       VALUES (?, (SELECT count(*) + 1 FROM messages WHERE thread = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      thread, thread, side, c.account, by, move, m.text, m.reasoning ?? null, m.evidence ?? null, m.next ?? null, this.now());
  }

  private view(c: Caller, id: string): Thread {
    this.row(c, id);
    const messages = this.store
      .all("SELECT m.*, a.name AS author_name FROM messages m JOIN accounts a ON a.id = m.author WHERE m.thread = ? ORDER BY m.seq", id)
      .map((m): Message => ({
        seq: m.seq, side: m.side, author: m.author_name, by: m.by, move: m.move, text: m.text, at: m.at,
        ...(m.reasoning && { reasoning: m.reasoning }), ...(m.evidence && { evidence: m.evidence }), ...(m.next && { next: m.next }),
      }));
    return { ...this.summary(c, this.store.one(`${THREAD_SQL} WHERE t.id = ?`, id)!), messages };
  }
  private summary(c: Caller, row: Row): ThreadSummary {
    const state = JSON.parse(row.state) as ThreadState;
    return {
      id: row.id, project: row.project_name, repo: row.repo, kind: row.kind, from: row.sender_name, to: row.receiver_name,
      side: row.sender === c.account ? "sender" : row.receiver === c.account ? "receiver" : null,
      state, status: this.status(row, state), parent: row.parent, text: row.first_text, createdAt: row.created, updatedAt: row.updated,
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
