// The work board: who works on what, and where that overlaps.
import type { z } from "zod";
import type { Overlap, ReportBody, StartWorkBody, UpdateWorkBody, WorkItem } from "../shared/api.ts";
import { HubError } from "./admin.ts";
import type { Caller, Notify } from "./service.ts";
import type { Row, Store } from "./store.ts";

/** Without activity for this long, an item no longer causes warnings, and later disappears. */
const STALE_MS = 3 * 24 * 60 * 60 * 1000;
const GONE_MS = 30 * 24 * 60 * 60 * 1000;
/** Files that everyone touches, so they say nothing about overlapping work. */
const SHARED_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|CHANGELOG(\.\w+)?)$/i;

export interface BoardHelpers {
  now: () => number;
  /** The project's id, if the caller is a member and the board is on. */
  project: (c: Caller, name: string) => number;
  write: <T>(work: (notify: Notify) => T) => T;
}

const SELECT = `SELECT w.*, a.name AS person, p.name AS project_name FROM work w JOIN accounts a ON a.id = w.account JOIN projects p ON p.id = w.project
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
          if (old.status === "done" && i.changed <= old.updated) continue;
          this.store.run("UPDATE work SET paths = ?, device = ?, updated = max(updated, ?), status = 'active' WHERE id = ?",
            paths, c.device, Math.min(i.changed, this.h.now()), old.id);
        } else {
          seen.push(Number(this.store.run(
            "INSERT INTO work (project, account, device, repo, branch, paths, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
            projectId, c.account, c.device, i.repo, i.branch, paths, this.h.now(), Math.min(i.changed, this.h.now())).lastInsertRowid));
        }
      }
      // Changes that are gone were merged, dropped or are on a branch that is not checked out now.
      for (const w of this.store.all("SELECT * FROM work WHERE project = ? AND device = ?", projectId, c.device)) {
        if (seen.includes(w.id)) continue;
        if (w.goal === null) this.remove(w.id);
        else this.store.run("UPDATE work SET device = NULL WHERE id = ?", w.id);
      }
      for (const id of seen) this.findOverlaps(id, notify);
      for (const w of this.store.all("SELECT id FROM work WHERE updated < ?", this.h.now() - GONE_MS)) this.remove(w.id);
    });
  }

  /** Declares work before code exists, and shows what others have in progress in that repo. */
  start(c: Caller, project: string, input: z.output<typeof StartWorkBody>): { item: WorkItem; others: WorkItem[] } {
    const projectId = this.h.project(c, project);
    return this.h.write((notify) => {
      const now = this.h.now();
      this.store.run(
        `INSERT INTO work (project, account, repo, branch, goal, approach, areas, paths, status, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 'active', ?, ?)
         ON CONFLICT (project, account, repo, branch) DO UPDATE SET goal = excluded.goal, approach = excluded.approach, areas = excluded.areas,
           status = 'active', updated = excluded.updated`,
        projectId, c.account, input.repo, input.branch, input.goal, input.approach ?? null, JSON.stringify(input.areas), now, now);
      const { id } = this.store.one("SELECT id FROM work WHERE project = ? AND account = ? AND repo = ? AND branch = ?", projectId, c.account, input.repo, input.branch)!;
      this.findOverlaps(id, notify);
      const others = this.list(c, project).filter((w) => w.repo === input.repo && w.person !== c.accountName && !w.stale);
      return { item: this.item(id), others };
    });
  }

  update(c: Caller, project: string, id: number, input: z.output<typeof UpdateWorkBody>): WorkItem {
    const projectId = this.h.project(c, project);
    const row = this.store.one("SELECT * FROM work WHERE id = ? AND project = ? AND account = ?", id, projectId, c.account);
    if (!row) throw new HubError(404, "not-found", "You have no such work item in this project.");
    this.store.run(
      "UPDATE work SET goal = ?, approach = ?, areas = ?, status = ?, link = ?, updated = ? WHERE id = ?",
      input.goal ?? row.goal, input.approach ?? row.approach, input.areas ? JSON.stringify(input.areas) : row.areas,
      input.status ?? row.status, input.link ?? row.link, this.h.now(), id);
    return this.item(id);
  }

  list(c: Caller, project: string): WorkItem[] {
    return this.store.all(`${SELECT} WHERE w.project = ? AND w.status = 'active' ORDER BY w.updated DESC`, this.h.project(c, project)).map((w) => this.toItem(w));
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

  /** The owner of an item, for messages about it. */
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
      paths: JSON.parse(w.paths), link: w.link, status: w.status, stale: w.updated < this.h.now() - STALE_MS, updatedAt: w.updated,
      notes: this.store.all("SELECT id FROM threads WHERE work = ? ORDER BY created", w.id).map((t) => t.id as string),
    };
  }
}

function common(a: Row, b: Row): string[] {
  const other = new Set(JSON.parse(b.paths) as string[]);
  return (JSON.parse(a.paths) as string[]).filter((p) => other.has(p) && !SHARED_FILES.test(p));
}
