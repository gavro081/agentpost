import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const SCHEMA = `
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  availability TEXT NOT NULL DEFAULT 'available'
);
CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE memberships (
  project INTEGER NOT NULL REFERENCES projects, account INTEGER NOT NULL REFERENCES accounts,
  role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY (project, account)
);
CREATE TABLE invites (hash TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts, expires INTEGER NOT NULL);
CREATE TABLE devices (
  id INTEGER PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts,
  name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL
);
CREATE TABLE budgets (id INTEGER PRIMARY KEY, messages INTEGER NOT NULL, clarifies INTEGER NOT NULL);
CREATE TABLE threads (
  id TEXT PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, repo TEXT, kind TEXT NOT NULL,
  sender INTEGER NOT NULL REFERENCES accounts, receiver INTEGER NOT NULL REFERENCES accounts,
  state TEXT NOT NULL, is_open INTEGER NOT NULL, budget INTEGER NOT NULL REFERENCES budgets,
  parent TEXT REFERENCES threads, dup_key TEXT NOT NULL,
  activity TEXT NOT NULL DEFAULT 'idle', claim_device INTEGER, claim_until INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE INDEX threads_project ON threads (project, updated);
CREATE INDEX threads_open ON threads (is_open);
CREATE INDEX threads_dup ON threads (project, sender, receiver, dup_key);
CREATE TABLE messages (
  thread TEXT NOT NULL REFERENCES threads, seq INTEGER NOT NULL, side TEXT NOT NULL,
  author INTEGER NOT NULL REFERENCES accounts, by TEXT NOT NULL, move TEXT NOT NULL,
  text TEXT NOT NULL, reasoning TEXT, evidence TEXT, next TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (thread, seq)
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account INTEGER NOT NULL, thread TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX events_account ON events (account, id);
`;

const FILES = `
ALTER TABLE events RENAME COLUMN thread TO ref;
ALTER TABLE events ADD COLUMN type TEXT NOT NULL DEFAULT 'thread';
CREATE TABLE transfers (
  id TEXT PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, owner INTEGER NOT NULL REFERENCES accounts,
  receiver INTEGER REFERENCES accounts, receiver_device INTEGER, path TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, hash TEXT NOT NULL DEFAULT '',
  thread TEXT REFERENCES threads, seq INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL
);
CREATE INDEX transfers_people ON transfers (owner, receiver, state);
CREATE INDEX transfers_thread ON transfers (thread, seq);
CREATE TABLE contents (transfer TEXT PRIMARY KEY REFERENCES transfers ON DELETE CASCADE, data BLOB NOT NULL);
CREATE TABLE shared_names (
  project INTEGER NOT NULL REFERENCES projects, account INTEGER NOT NULL REFERENCES accounts, device INTEGER NOT NULL,
  files TEXT NOT NULL, PRIMARY KEY (project, device)
);
`;

const PROFILES = `
ALTER TABLE threads ADD COLUMN action TEXT;
CREATE TABLE profiles (
  project INTEGER NOT NULL REFERENCES projects, account INTEGER NOT NULL REFERENCES accounts, profile TEXT NOT NULL,
  PRIMARY KEY (project, account)
);
`;

const ANSWERS = `
CREATE VIRTUAL TABLE answers USING fts5(thread UNINDEXED, project UNINDEXED, question, answer);
INSERT INTO answers SELECT t.id, t.project,
  (SELECT text FROM messages WHERE thread = t.id AND seq = 1),
  (SELECT text FROM messages WHERE thread = t.id AND move = 'answer' ORDER BY seq DESC LIMIT 1)
  FROM threads t WHERE t.is_open = 0 AND t.action IS NULL AND EXISTS (SELECT 1 FROM messages WHERE thread = t.id AND move = 'answer');
`;

const WEB = `
ALTER TABLE projects ADD COLUMN features TEXT NOT NULL DEFAULT '{"files":true,"board":true}';
CREATE TABLE web_access (hash TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES accounts, kind TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE usage (
  project INTEGER NOT NULL REFERENCES projects, owner INTEGER NOT NULL REFERENCES accounts, sender INTEGER NOT NULL REFERENCES accounts,
  model TEXT NOT NULL, day INTEGER NOT NULL, runs INTEGER NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL,
  PRIMARY KEY (project, owner, sender, model, day)
);
`;

const BOARD = `
CREATE TABLE work (
  id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, account INTEGER NOT NULL REFERENCES accounts, device INTEGER,
  repo TEXT NOT NULL, branch TEXT NOT NULL, goal TEXT, approach TEXT, areas TEXT NOT NULL DEFAULT '[]', paths TEXT NOT NULL,
  link TEXT, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE (project, account, repo, branch)
);
CREATE TABLE overlaps (
  id TEXT PRIMARY KEY, a INTEGER NOT NULL REFERENCES work, b INTEGER NOT NULL REFERENCES work, paths TEXT NOT NULL, updated INTEGER NOT NULL
);
ALTER TABLE threads ADD COLUMN work INTEGER REFERENCES work;
`;

/** What several devices of one person did, kept apart. */
const DEVICES = `
DROP TABLE profiles;
CREATE TABLE profiles (
  project INTEGER NOT NULL REFERENCES projects, account INTEGER NOT NULL REFERENCES accounts, device INTEGER NOT NULL, profile TEXT NOT NULL,
  PRIMARY KEY (project, device)
);
CREATE TABLE collected (transfer TEXT NOT NULL REFERENCES transfers, device INTEGER NOT NULL, PRIMARY KEY (transfer, device));
`;

const HOST = `
CREATE TABLE repos (
  id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, name TEXT NOT NULL COLLATE NOCASE,
  kind TEXT NOT NULL, origin TEXT NOT NULL, path TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0, problem TEXT, UNIQUE (project, name)
);
CREATE TABLE requests (
  repo INTEGER NOT NULL REFERENCES repos ON DELETE CASCADE, number INTEGER NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL, url TEXT NOT NULL,
  branch TEXT, state TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (repo, number)
);
CREATE TABLE comments (
  thread TEXT PRIMARY KEY REFERENCES threads, repo INTEGER NOT NULL REFERENCES repos ON DELETE CASCADE, number INTEGER NOT NULL, url TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting', tries INTEGER NOT NULL DEFAULT 0
);
`;

/** Numbers that are never given out twice, which devices show which work, and which device opened a web session. */
const NUMBERS = `
CREATE TABLE last_ids (kind TEXT PRIMARY KEY, id INTEGER NOT NULL);
INSERT INTO last_ids SELECT 'devices', coalesce(max(id), 0) FROM devices;
INSERT INTO last_ids SELECT 'repos', coalesce(max(id), 0) FROM repos;
INSERT INTO last_ids SELECT 'work', coalesce(max(id), 0) FROM work;
CREATE TABLE seen_on (work INTEGER NOT NULL REFERENCES work ON DELETE CASCADE, device INTEGER NOT NULL, PRIMARY KEY (work, device));
INSERT INTO seen_on SELECT id, device FROM work WHERE device IS NOT NULL;
ALTER TABLE work DROP COLUMN device;
ALTER TABLE web_access ADD COLUMN device INTEGER;
ALTER TABLE requests ADD COLUMN merged INTEGER;
`;

/** Each entry moves the database one version forward. Never edit an entry that has been released. */
const MIGRATIONS = [SCHEMA, FILES, PROFILES, ANSWERS, WEB, BOARD, DEVICES, HOST, NUMBERS];

export type Row = Record<string, any>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.transaction(() => {
      const version = Number(this.one("PRAGMA user_version")!.user_version);
      if (version > MIGRATIONS.length) throw new Error("This database was made by a newer version of agentpost.");
      MIGRATIONS.slice(version).forEach((sql) => this.db.exec(sql));
      this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  one(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...args);
  }
  all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...args);
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  /** A new number, also when the newest one has been deleted. Old ones can still be remembered elsewhere. */
  nextId(kind: "devices" | "repos" | "work"): number {
    return this.one("UPDATE last_ids SET id = id + 1 WHERE kind = ? RETURNING id", kind)!.id;
  }

  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      // After some errors, such as a full disk, SQLite has rolled back itself, and saying so would hide the error.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}
