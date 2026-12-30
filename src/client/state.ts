// What the client remembers on this machine. Never uploaded.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ToolCall } from "./guard.ts";

const SCHEMA = `
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sessions (thread TEXT PRIMARY KEY, session TEXT NOT NULL, folder TEXT NOT NULL, handled INTEGER NOT NULL, paused INTEGER NOT NULL);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY, thread TEXT NOT NULL, sender TEXT NOT NULL, project TEXT NOT NULL, model TEXT NOT NULL,
  resumed INTEGER NOT NULL, started INTEGER NOT NULL, seconds REAL, outcome TEXT,
  input INTEGER, cached INTEGER, output INTEGER
);
CREATE TABLE approvals (
  id INTEGER PRIMARY KEY, thread TEXT NOT NULL, call TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL, reason TEXT NOT NULL,
  sender TEXT NOT NULL, project TEXT NOT NULL, asked TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, UNIQUE (thread, call)
);
CREATE TABLE always (project TEXT NOT NULL, pattern TEXT NOT NULL, PRIMARY KEY (project, pattern));
CREATE TABLE sent (thread TEXT PRIMARY KEY, folder TEXT NOT NULL);
CREATE TABLE shown (thread TEXT PRIMARY KEY, updated INTEGER NOT NULL);
CREATE TABLE breadcrumbs (session TEXT PRIMARY KEY, project TEXT NOT NULL, folder TEXT NOT NULL, branch TEXT, prompt TEXT NOT NULL, at INTEGER NOT NULL);
`;
const MIGRATIONS = [SCHEMA];

export interface Approval {
  id: number;
  thread: string;
  call: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  sender: string;
  project: string;
  /** What the sender asked for. */
  asked: string;
  status: "pending" | "approved" | "refused" | "expired";
  created: number;
}
export interface Usage {
  input: number;
  cached: number;
  output: number;
}

export class State {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const version = Number(this.one("PRAGMA user_version")!.user_version);
    for (const sql of MIGRATIONS.slice(version)) this.db.exec(`BEGIN; ${sql} COMMIT;`);
    this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  }
  private one(sql: string, ...a: SQLInputValue[]): Record<string, any> | undefined {
    return this.db.prepare(sql).get(...a);
  }
  private all(sql: string, ...a: SQLInputValue[]): Record<string, any>[] {
    return this.db.prepare(sql).all(...a);
  }
  private run(sql: string, ...a: SQLInputValue[]) {
    return this.db.prepare(sql).run(...a);
  }
  close() {
    this.db.close();
  }

  get(key: string): string | undefined {
    return this.one("SELECT value FROM kv WHERE key = ?", key)?.value;
  }
  set(key: string, value: string) {
    this.run("INSERT INTO kv VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value", key, value);
  }

  // ---- responder conversations ----
  session(thread: string): { session: string; folder: string; handled: number; paused: boolean } | undefined {
    const row = this.one("SELECT session, folder, handled, paused FROM sessions WHERE thread = ?", thread);
    return row && ({ ...row, paused: row.paused === 1 } as never);
  }
  /** `handled` is the number of messages the conversation has been given. `paused` means it stopped at a call. */
  saveSession(thread: string, session: string, folder: string, handled: number, paused: boolean) {
    this.run(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET session = excluded.session, folder = excluded.folder, handled = excluded.handled, paused = excluded.paused",
      thread, session, folder, handled, paused ? 1 : 0);
  }
  forgetSession(thread: string) {
    this.run("DELETE FROM sessions WHERE thread = ?", thread);
  }

  // ---- runs ----
  startRun(r: { thread: string; sender: string; project: string; model: string; resumed: boolean }, now: number): number {
    return Number(this.run(
      "INSERT INTO runs (thread, sender, project, model, resumed, started) VALUES (?, ?, ?, ?, ?, ?)",
      r.thread, r.sender, r.project, r.model, r.resumed ? 1 : 0, now).lastInsertRowid);
  }
  endRun(id: number, outcome: string, seconds: number, u: Usage) {
    this.run("UPDATE runs SET outcome = ?, seconds = ?, input = ?, cached = ?, output = ? WHERE id = ?", outcome, seconds, u.input, u.cached, u.output, id);
  }
  /** Continuing after an approval is not a new run, and one stopped by the plan's limit did no work. */
  runsSince(time: number): number {
    return this.one("SELECT count(*) AS n FROM runs WHERE started >= ? AND resumed = 0 AND outcome IS NOT 'limit'", time)!.n;
  }

  // ---- approvals ----
  approvalFor(thread: string, call: string): Approval | undefined {
    return toApproval(this.one("SELECT * FROM approvals WHERE thread = ? AND call = ?", thread, call));
  }
  approval(id: number): Approval | undefined {
    return toApproval(this.one("SELECT * FROM approvals WHERE id = ?", id));
  }
  pending(): Approval[] {
    return this.all("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id").map((r) => toApproval(r)!);
  }
  addApproval(thread: { id: string; from: string; project: string; text: string }, call: string, c: ToolCall, reason: string, now: number) {
    this.run(
      "INSERT INTO approvals (thread, call, tool, input, reason, sender, project, asked, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      thread.id, call, c.tool, JSON.stringify(c.input), reason, thread.from, thread.project, thread.text, now);
  }
  /** False when the approval was no longer pending. */
  decide(id: number, status: "approved" | "refused" | "expired"): boolean {
    return this.run("UPDATE approvals SET status = ? WHERE id = ? AND status = 'pending'", status, id).changes === 1;
  }
  /** Withdraws what is still pending for a thread, except the call the run is paused at. */
  dropApprovals(thread: string, except = "") {
    this.run("DELETE FROM approvals WHERE thread = ? AND status = 'pending' AND call != ?", thread, except);
  }
  always(project: string): string[] {
    return this.all("SELECT pattern FROM always WHERE project = ?", project).map((r) => r.pattern);
  }
  addAlways(project: string, pattern: string) {
    this.run("INSERT OR IGNORE INTO always VALUES (?, ?)", project, pattern);
  }
  allAlways(): { project: string; pattern: string }[] {
    return this.all("SELECT * FROM always ORDER BY project, pattern") as never;
  }
  removeAlways(project: string, pattern: string): boolean {
    return this.run("DELETE FROM always WHERE project = ? AND pattern = ?", project, pattern).changes === 1;
  }

  // ---- what your own sessions have seen ----
  markSent(thread: string, folder: string) {
    this.run("INSERT OR REPLACE INTO sent VALUES (?, ?)", thread, folder);
  }
  sentFrom(thread: string): string | undefined {
    return this.one("SELECT folder FROM sent WHERE thread = ?", thread)?.folder;
  }
  markShown(thread: string, updated: number) {
    this.run("INSERT OR REPLACE INTO shown VALUES (?, ?)", thread, updated);
  }
  wasShown(thread: string, updated: number): boolean {
    return (this.one("SELECT updated FROM shown WHERE thread = ?", thread)?.updated ?? -1) >= updated;
  }

  // ---- breadcrumbs ----
  addBreadcrumb(b: { session: string; project: string; folder: string; branch: string | undefined; prompt: string }, now: number) {
    this.run("INSERT OR REPLACE INTO breadcrumbs VALUES (?, ?, ?, ?, ?, ?)", b.session, b.project, b.folder, b.branch ?? null, b.prompt, now);
    this.run("DELETE FROM breadcrumbs WHERE at < ?", now - 7 * 24 * 3600 * 1000);
  }
  breadcrumbs(project: string, since: number): { folder: string; branch: string | null; prompt: string; at: number }[] {
    return this.all("SELECT folder, branch, prompt, at FROM breadcrumbs WHERE project = ? AND at >= ? ORDER BY at DESC LIMIT 5", project, since) as never;
  }
}

const toApproval = (r: Record<string, any> | undefined): Approval | undefined =>
  r && ({ ...r, input: JSON.parse(r.input) } as Approval);
