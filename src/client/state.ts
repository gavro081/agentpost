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
const FILES = `
CREATE TABLE file_ok (receiver TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (receiver, path, sha));
CREATE TABLE received (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, owner TEXT NOT NULL, path TEXT NOT NULL, local TEXT, reason TEXT NOT NULL,
  thread TEXT, shown INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
);
CREATE TABLE given (
  project TEXT NOT NULL, receiver TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (project, receiver, path)
);
CREATE TABLE published (project TEXT PRIMARY KEY, hub TEXT NOT NULL, names TEXT NOT NULL);
`;
const NOTES = `CREATE TABLE notes (id INTEGER PRIMARY KEY, project TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, at INTEGER NOT NULL);`;
const CHAT = `CREATE TABLE chat_messages (ts TEXT PRIMARY KEY, channel TEXT NOT NULL, approval INTEGER NOT NULL, created INTEGER NOT NULL, title TEXT NOT NULL);`;
/** An approval's number is never used again, so an old `approve 1` cannot mean something new. */
const NUMBERS = `
CREATE TABLE approvals2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL, call TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL, reason TEXT NOT NULL,
  sender TEXT NOT NULL, project TEXT NOT NULL, asked TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, UNIQUE (thread, call)
);
INSERT INTO approvals2 SELECT id, thread, call, tool, input, reason, sender, project, asked, status, created FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals2 RENAME TO approvals;
`;
const MIGRATIONS = [SCHEMA, FILES, NOTES, CHAT, NUMBERS];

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
  /** used: approved, and handed to the agent to carry out. withdrawn: a new message came first. */
  status: "pending" | "approved" | "used" | "refused" | "expired" | "withdrawn";
  created: number;
}
/** An approval that was also sent to team chat. */
export interface ChatMessage {
  ts: string;
  channel: string;
  approval: number;
  created: number;
  title: string;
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
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    const version = () => Number(this.one("PRAGMA user_version")!.user_version);
    if (version() >= MIGRATIONS.length) return;
    // All or nothing. The version is read again inside, because another process may have just done this.
    this.db.exec("BEGIN IMMEDIATE");
    for (const sql of MIGRATIONS.slice(version())) this.db.exec(sql);
    this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}; COMMIT;`);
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

  delete(key: string) {
    this.run("DELETE FROM kv WHERE key = ?", key);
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

  usageSince(time: number): { sender: string; model: string; runs: number; input: number; cached: number; output: number }[] {
    return this.all(
      `SELECT sender, model, sum(resumed = 0) AS runs, coalesce(sum(input), 0) AS input, coalesce(sum(cached), 0) AS cached, coalesce(sum(output), 0) AS output
       FROM runs WHERE started >= ? GROUP BY sender, model ORDER BY total(input) + total(output) DESC`, time) as never;
  }

  // ---- the owner's notes ----
  addNote(project: string, question: string, answer: string, now: number): number {
    this.run("DELETE FROM notes WHERE project = ? AND question = ?", project, question);
    return Number(this.run("INSERT INTO notes (project, question, answer, at) VALUES (?, ?, ?, ?)", project, question, answer, now).lastInsertRowid);
  }
  notes(project?: string): { id: number; project: string; question: string; answer: string; at: number }[] {
    return this.all("SELECT * FROM notes WHERE project = coalesce(?, project) ORDER BY at DESC", project ?? null) as never;
  }
  removeNote(id: number): boolean {
    return this.run("DELETE FROM notes WHERE id = ?", id).changes === 1;
  }

  // ---- approvals ----
  approvalFor(thread: string, call: string): Approval | undefined {
    return toApproval(this.one("SELECT * FROM approvals WHERE thread = ? AND call = ?", thread, call));
  }
  /** About a call, not about starting. */
  latestApproval(thread: string): Approval | undefined {
    return toApproval(this.one("SELECT * FROM approvals WHERE thread = ? AND tool != 'start' ORDER BY id DESC LIMIT 1", thread));
  }
  /** So that the same thing can be asked again. */
  forgetApproval(id: number) {
    this.run("DELETE FROM approvals WHERE id = ?", id);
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
  /** Written down before the call is handed out, so that one approval never starts it twice. */
  useApproval(id: number) {
    this.run("UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'approved'", id);
  }
  /** Ends what was asked or agreed about calls of a thread. Kept, so that these calls are still refused if they come back.
   * A used one only matters for the tools that may otherwise be used twice. Says whether there was any. */
  withdrawApprovals(thread: string, repeatable: string[]): boolean {
    return this.run(`UPDATE approvals SET status = 'withdrawn' WHERE thread = ? AND tool != 'start'
      AND (status IN ('pending', 'approved') OR (status = 'used' AND tool IN (SELECT value FROM json_each(?))))`, thread, JSON.stringify(repeatable)).changes > 0;
  }
  /** Withdraws what is still pending for a thread, except the call the run is paused at. */
  dropApprovals(thread: string, except = "") {
    this.run("DELETE FROM approvals WHERE thread = ? AND status = 'pending' AND call != ?", thread, except);
  }
  /** Asked by a run that never got to the point where it could be continued, because the client was stopped. */
  dropLostApprovals() {
    this.run(`DELETE FROM approvals WHERE status = 'pending' AND tool NOT IN ('start', 'get_file', 'attach')
      AND thread NOT IN (SELECT thread FROM sessions WHERE paused = 1)`);
  }
  /** Allows the unlisted commands of one thread, until it has another message or the time is over. */
  allowThread(thread: string, messages: number, until: number) {
    this.set(`thread_ok:${thread}`, JSON.stringify({ messages, until }));
  }
  isThreadAllowed(thread: string, messages: number, now: number): boolean {
    const saved = this.get(`thread_ok:${thread}`);
    const ok = saved && (JSON.parse(saved) as { messages: number; until: number });
    return !!ok && ok.messages === messages && now < ok.until;
  }
  endThreadOk(thread: string) {
    this.delete(`thread_ok:${thread}`);
  }
  addChatMessage(m: ChatMessage) {
    this.run("INSERT OR REPLACE INTO chat_messages (ts, channel, approval, created, title) VALUES (?, ?, ?, ?, ?)", m.ts, m.channel, m.approval, m.created, m.title);
  }
  chatMessages(): ChatMessage[] {
    return this.all("SELECT * FROM chat_messages") as never;
  }
  removeChatMessage(ts: string) {
    this.run("DELETE FROM chat_messages WHERE ts = ?", ts);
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
    return this.run("DELETE FROM always WHERE project = ? COLLATE NOCASE AND pattern = ?", project, pattern).changes > 0;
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

  // ---- files ----
  addFileOk(receiver: string, path: string, sha: string) {
    this.run("INSERT OR IGNORE INTO file_ok VALUES (?, ?, ?)", receiver, path, sha);
  }
  isFileOk(receiver: string, path: string, sha: string): boolean {
    return this.one("SELECT 1 FROM file_ok WHERE receiver = ? AND path = ? AND sha = ?", receiver, path, sha) !== undefined;
  }
  /** `local` is null when the file was refused; `reason` then says why. */
  addReceived(f: { id: string; project: string; owner: string; path: string; local: string | null; reason: string; thread: string | null }, now: number) {
    this.run("INSERT OR IGNORE INTO received (id, project, owner, path, local, reason, thread, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      f.id, f.project, f.owner, f.path, f.local, f.reason, f.thread, now);
  }
  received(id: string): { local: string | null } | undefined {
    return this.one("SELECT local FROM received WHERE id = ?", id) as never;
  }
  /** Requested files that arrived, or were refused, after the agent stopped waiting. */
  newReceived(project: string): { id: string; owner: string; path: string; local: string | null; reason: string }[] {
    return this.all("SELECT * FROM received WHERE project = ? AND shown = 0 AND thread IS NULL ORDER BY at", project) as never;
  }
  markReceivedShown(id: string) {
    this.run("UPDATE received SET shown = 1 WHERE id = ?", id);
  }
  addGiven(g: { project: string; receiver: string; name: string; path: string; sha: string }, now: number) {
    this.run("INSERT OR REPLACE INTO given VALUES (?, ?, ?, ?, ?, ?)", g.project, g.receiver, g.name, g.path, g.sha, now);
  }
  givenSince(time: number): { project: string; receiver: string; name: string; path: string; sha: string; at: number }[] {
    return this.all("SELECT * FROM given WHERE at >= ? ORDER BY at DESC", time) as never;
  }
  isPublished(project: string, signIn: string, names: string): boolean {
    return this.one("SELECT 1 FROM published WHERE project = ? AND hub = ? AND names = ?", project, signIn, names) !== undefined;
  }
  setPublished(project: string, signIn: string, names: string) {
    this.run("INSERT OR REPLACE INTO published VALUES (?, ?, ?)", project, signIn, names);
  }
  wasPublished(project: string, path: string): boolean {
    const names = JSON.parse(this.one("SELECT names FROM published WHERE project = ?", project)?.names ?? "[]") as { path: string }[];
    return names.some((n) => n.path === path);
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
