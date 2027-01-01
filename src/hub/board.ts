// The work board: who works on what, and where that overlaps.
import type { z } from "zod";
import { FeaturesBody, type OtherRequest, type Overlap, type ReportBody, type StartWorkBody, type UpdateWorkBody, type WorkItem } from "../shared/api.ts";
import { HubError } from "./admin.ts";
import type { HostRequest } from "./git-host.ts";
import type { Caller, Notify } from "./service.ts";
import type { Row, Store } from "./store.ts";

/** Without activity for this long, an item no longer causes warnings, and later is deleted. */
const STALE_MS = 3 * 24 * 60 * 60 * 1000;
const GONE_MS = 30 * 24 * 60 * 60 * 1000;
/** The clocks of the hub, the host and the clients differ, and links are often added right after a merge. */
const MARGIN_MS = 5 * 60 * 1000;
/** Files that everyone touches, so they say nothing about overlapping work. */
const SHARED_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|CHANGELOG(\.\w+)?)$/i;

export interface BoardHelpers {
  now: () => number;
  /** The project's id, if the caller is a member and the board is on. */
  project: (c: Caller, name: string) => number;
  write: <T>(work: (notify: Notify) => T) => T;
}

/** The open merge request of a work item `w`, if the project shows them. */
const REQUEST = `FROM requests q JOIN repos r ON r.id = q.repo JOIN projects f ON f.id = r.project
  WHERE r.project = w.project AND r.name = w.repo AND q.branch = w.branch AND q.state = 'open' AND coalesce(f.features ->> 'host', 1)`;
const SELECT = `SELECT w.*, a.name AS person, p.name AS project_name, (SELECT q.url ${REQUEST} ORDER BY q.number DESC LIMIT 1) AS request_url
  FROM work w JOIN accounts a ON a.id = w.account JOIN projects p ON p.id = w.project
  JOIN memberships m ON m.project = w.project AND m.account = w.account`;

export class Board {
  private readonly store: Store;
  private readonly h: BoardHelpers;
  constructor(store: Store, helpers: BoardHelpers) {
    this.store = store;
    this.h = helpers;
  }

  /** What git shows on one device: replaces what that device reported before. */
  report(c: Caller, project: string, { items }: z.output<typeof ReportBody>) {
    const projectId = this.h.project(c, project);
    this.h.write((notify) => {
      const seen: number[] = [];
      for (const i of items) {
        // An overlap that a person has settled by finishing the work is not started again by old changes.
        const old = this.store.one("SELECT * FROM work WHERE project = ? AND account = ? AND repo = ? AND branch = ?", projectId, c.account, i.repo, i.branch);
        const paths = JSON.stringify([...new Set(i.paths)].sort());
        if (old) {
          seen.push(old.id);
          this.store.run("INSERT OR IGNORE INTO seen_on VALUES (?, ?)", old.id, c.device);
          if (old.status === "done" && i.changed <= old.updated) continue;
          this.store.run("UPDATE work SET paths = ?, updated = max(updated, ?), status = 'active' WHERE id = ?",
            paths, Math.min(i.changed, this.h.now()), old.id);
        } else {
          // An old branch that was merged long ago and is checked out again is nothing new.
          const merged = this.store.one(
            "SELECT max(q.merged) AS at FROM requests q JOIN repos r ON r.id = q.repo WHERE r.project = ? AND r.name = ? AND q.branch = ? AND q.merged >= ?",
            projectId, i.repo, i.branch, i.changed)?.at as number | null | undefined;
          const id = this.store.nextId("work");
          this.store.run(
            "INSERT INTO work (id, project, account, repo, branch, paths, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            id, projectId, c.account, i.repo, i.branch, paths, merged ? "done" : "active", this.h.now(), merged || Math.min(i.changed, this.h.now()));
          this.store.run("INSERT INTO seen_on VALUES (?, ?)", id, c.device);
          seen.push(id);
        }
      }
      // Changes that are gone were merged, dropped or are on a branch that is not checked out now.
      for (const w of this.store.all("SELECT w.* FROM work w JOIN seen_on s ON s.work = w.id WHERE w.project = ? AND s.device = ?", projectId, c.device)) {
        if (seen.includes(w.id)) continue;
        this.store.run("DELETE FROM seen_on WHERE work = ? AND device = ?", w.id, c.device);
        // Another of this person's devices still has it.
        if (this.store.one("SELECT 1 FROM seen_on WHERE work = ?", w.id)) continue;
        // Hidden, not deleted: when the branch is back, so are its notes, and nobody is told again about the same files.
        // Work that waits for a review is often no longer checked out.
        const open = this.store.one(`SELECT 1 FROM work w WHERE w.id = ? AND EXISTS (SELECT 1 ${REQUEST})`, w.id);
        if (w.goal === null && !open && w.status === "active") this.store.run("UPDATE work SET status = 'hidden' WHERE id = ?", w.id);
      }
      for (const id of seen) this.findOverlaps(id, notify);
      for (const w of this.store.all("SELECT id FROM work WHERE updated < ?", this.h.now() - GONE_MS)) this.remove(w.id);
    });
  }

  /** Declares work before code exists, and shows what others have in progress in that repo. */
  start(c: Caller, project: string, input: z.output<typeof StartWorkBody>): { item: WorkItem; others: WorkItem[]; requests: OtherRequest[] } {
    const projectId = this.h.project(c, project);
    return this.h.write((notify) => {
      const now = this.h.now();
      this.store.run(
        `INSERT INTO work (id, project, account, repo, branch, goal, approach, areas, paths, status, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'active', ?, ?)
         ON CONFLICT (project, account, repo, branch) DO UPDATE SET goal = excluded.goal, approach = excluded.approach, areas = excluded.areas,
           -- The files of a hidden item can be old. The next report has the current ones.
           paths = CASE status WHEN 'hidden' THEN '[]' ELSE paths END, status = 'active', updated = excluded.updated`,
        this.store.nextId("work"), projectId, c.account, input.repo, input.branch, input.goal, input.approach ?? null, JSON.stringify(input.areas), now, now);
      const { id } = this.store.one("SELECT id FROM work WHERE project = ? AND account = ? AND repo = ? AND branch = ?", projectId, c.account, input.repo, input.branch)!;
      this.findOverlaps(id, notify);
      const others = this.list(c, project).filter((w) => w.repo === input.repo && w.person !== c.accountName && !w.stale);
      return { item: this.item(id), others, requests: this.requests(c, project).filter((r) => r.repo.toLowerCase() === input.repo.toLowerCase()) };
    });
  }

  update(c: Caller, project: string, id: number, input: z.output<typeof UpdateWorkBody>): WorkItem {
    const projectId = this.h.project(c, project);
    const row = this.store.one("SELECT * FROM work WHERE id = ? AND project = ? AND account = ?", id, projectId, c.account);
    if (!row) throw new HubError(404, "not-found", "You have no such work item in this project.");
    return this.h.write((notify) => {
      // Declared work is shown, whether or not it is checked out.
      const status = input.status ?? (row.status === "hidden" && input.goal ? "active" : row.status);
      this.store.run(
        "UPDATE work SET goal = ?, approach = ?, areas = ?, status = ?, link = ?, updated = ? WHERE id = ?",
        input.goal ?? row.goal, input.approach ?? row.approach, input.areas ? JSON.stringify(input.areas) : row.areas,
        status, input.link ?? row.link, this.h.now(), id);
      // What others changed while it was hidden was not compared with it.
      if (row.status === "hidden") this.findOverlaps(id, notify);
      return this.item(id);
    });
  }

  list(c: Caller, project: string): WorkItem[] {
    return this.store.all(`${SELECT} WHERE w.project = ? AND w.status = 'active' ORDER BY w.updated DESC`, this.h.project(c, project)).map((w) => this.toItem(w));
  }

  /** Open merge requests that belong to no item, for example from someone who does not use agentpost. */
  requests(c: Caller, project: string): OtherRequest[] {
    return this.store.all(
      `SELECT q.*, r.name AS repo_name FROM requests q JOIN repos r ON r.id = q.repo JOIN projects p ON p.id = r.project
       WHERE r.project = ? AND q.state = 'open' AND q.updated > ? AND coalesce(p.features ->> 'host', 1) AND NOT EXISTS (
         SELECT 1 FROM work w JOIN memberships m ON m.project = w.project AND m.account = w.account
         WHERE w.project = r.project AND w.repo = r.name COLLATE NOCASE AND w.branch = q.branch AND w.status = 'active')
       ORDER BY q.updated DESC LIMIT 200`, this.h.project(c, project), this.h.now() - GONE_MS)
      .map((q) => ({ repo: q.repo_name, number: q.number, title: q.title, author: q.author, url: q.url, updatedAt: q.updated, fork: q.branch === null }));
  }
  usesHost(features: string): boolean {
    const f = FeaturesBody.parse(JSON.parse(features));
    return f.host && f.board;
  }
  /** What the Git host says has changed. Work whose merge request was merged is done. */
  fromHost(repo: number, found: HostRequest[]) {
    this.h.write(() => {
      const r = this.store.one("SELECT * FROM repos WHERE id = ?", repo)!;
      const before = new Map(found.map((q) => [q.number, this.store.one("SELECT state FROM requests WHERE repo = ? AND number = ?", repo, q.number)?.state]));
      for (const q of found)
        this.store.run(
          `INSERT INTO requests (repo, number, title, author, url, branch, state, updated, merged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET title = excluded.title, author = excluded.author, url = excluded.url, branch = excluded.branch,
             state = excluded.state, updated = excluded.updated, merged = excluded.merged`,
          repo, q.number, q.title, q.author, q.url, q.branch, q.state, q.updatedAt, q.mergedAt);
      for (const q of found) {
        if (q.branch === null || q.state === "open" || before.get(q.number) === q.state) continue;
        // The branch can have another one, for example after a backport.
        if (this.store.one("SELECT 1 FROM requests WHERE repo = ? AND branch = ? AND state = 'open'", repo, q.branch)) continue;
        // Work on that branch from after the merge is something new.
        if (q.state === "merged")
          this.store.run(
            "UPDATE work SET status = 'done', updated = max(updated, ?) WHERE project = ? AND repo = ? COLLATE NOCASE AND branch = ? AND status IN ('active', 'hidden') AND updated <= ?",
            q.mergedAt, r.project, r.name, q.branch, q.mergedAt! + MARGIN_MS);
        // It was only still here because of its merge request.
        else if (before.get(q.number) === "open")
          this.store.run(
            "UPDATE work SET status = 'hidden' WHERE project = ? AND repo = ? COLLATE NOCASE AND branch = ? AND goal IS NULL AND status = 'active' AND id NOT IN (SELECT work FROM seen_on)",
            r.project, r.name, q.branch);
      }
      this.store.run("UPDATE repos SET seen = max(seen, ?) WHERE id = ?", Math.max(...found.map((q) => q.updatedAt)), repo);
    });
  }
  /** Lets a note about someone's work also be posted at its merge request, if it has one. */
  addComment(thread: string, work: number) {
    this.store.run(
      `INSERT INTO comments (thread, repo, number, url)
       SELECT ?, q.repo, q.number, q.url FROM work w JOIN repos r ON r.project = w.project AND r.name = w.repo JOIN requests q ON q.repo = r.id AND q.branch = w.branch
       WHERE w.id = ? AND q.state = 'open' ORDER BY q.number DESC LIMIT 1`, thread, work);
  }

  /** Overlaps between the caller's active work and that of others. */
  overlaps(c: Caller, project: string): Overlap[] {
    return this.store
      .all(
        `SELECT o.* FROM overlaps o JOIN work x ON x.id = o.a JOIN work y ON y.id = o.b
         WHERE x.project = ? AND (x.account = ? OR y.account = ?) AND x.status = 'active' AND y.status = 'active'`,
        this.h.project(c, project), c.account, c.account)
      .flatMap((o) => {
        const both = [o.a, o.b].map((id) => this.store.one(`${SELECT} WHERE w.id = ?`, id));
        if (!both[0] || !both[1]) return [];
        const [mine, theirs] = both[0].account === c.account ? [both[0], both[1]] : [both[1], both[0]];
        // It may have been solved since the warning.
        const paths = common(mine, theirs);
        return paths.length ? [{ id: o.id as string, mine: this.toItem(mine), theirs: this.toItem(theirs), paths, updatedAt: o.updated as number }] : [];
      });
  }

  /** The owner of an item, for messages about it. Also of a hidden one: its owner may be back on that branch soon. */
  owner(projectId: number, id: number): number {
    const row = this.store.one("SELECT account FROM work WHERE id = ? AND project = ?", id, projectId);
    if (!row) throw new HubError(404, "not-found", "There is no such work item in this project.");
    return row.account;
  }

  private findOverlaps(id: number, notify: Notify) {
    const mine = this.store.one("SELECT * FROM work WHERE id = ?", id)!;
    const now = this.h.now();
    if (mine.status !== "active" || mine.updated < now - STALE_MS) return;
    // The same branch means that they already work together.
    const others = this.store.all(
      `SELECT w.* FROM work w JOIN memberships m ON m.project = w.project AND m.account = w.account
       WHERE w.project = ? AND w.repo = ? AND w.account != ? AND w.branch != ? AND w.status = 'active' AND w.updated >= ?`,
      mine.project, mine.repo, mine.account, mine.branch, now - STALE_MS);
    for (const theirs of others) {
      const paths = common(mine, theirs);
      const [a, b] = mine.id < theirs.id ? [mine.id, theirs.id] : [theirs.id, mine.id];
      const known = this.store.one("SELECT * FROM overlaps WHERE a = ? AND b = ?", a, b);
      if (!paths.length) continue;
      const before = known ? (JSON.parse(known.paths) as string[]) : [];
      // Told once, and again only when files are added.
      if (paths.every((p) => before.includes(p))) continue;
      const overlap = `overlap-${a}-${b}`;
      this.store.run(
        "INSERT INTO overlaps VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET paths = excluded.paths, updated = excluded.updated",
        overlap, a, b, JSON.stringify([...new Set([...before, ...paths])]), now);
      notify("overlap", overlap);
    }
  }

  private remove(id: number) {
    this.store.run("DELETE FROM overlaps WHERE a = ? OR b = ?", id, id);
    this.store.run("UPDATE threads SET work = NULL WHERE work = ?", id);
    this.store.run("DELETE FROM work WHERE id = ?", id);
  }
  private item = (id: number): WorkItem => this.toItem(this.store.one(`${SELECT} WHERE w.id = ?`, id)!);
  private toItem(w: Row): WorkItem {
    return {
      id: w.id, person: w.person, repo: w.repo, branch: w.branch, goal: w.goal, approach: w.approach, areas: JSON.parse(w.areas),
      paths: JSON.parse(w.paths), link: w.link ?? w.request_url, status: w.status, stale: w.updated < this.h.now() - STALE_MS, updatedAt: w.updated,
      notes: this.store.all("SELECT id FROM threads WHERE work = ? ORDER BY created", w.id).map((t) => t.id as string),
    };
  }
}

function common(a: Row, b: Row): string[] {
  const other = new Set(JSON.parse(b.paths) as string[]);
  return (JSON.parse(a.paths) as string[]).filter((p) => other.has(p) && !SHARED_FILES.test(p));
}
