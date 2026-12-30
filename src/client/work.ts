// Finds out from local git what is being changed. No agent has to declare anything.
import { statSync } from "node:fs";
import { join } from "node:path";
import type { ReportInput } from "../shared/api.ts";
import { git, repoName } from "./config.ts";

const MAX_PATHS = 500;

export function defaultBranch(folder: string): string | undefined {
  const head = git(folder, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  return head || ["origin/main", "origin/master", "main", "master"].find((b) => git(folder, "rev-parse", "--verify", "--quiet", b));
}

/** The branch and changed files of one checkout, or undefined when nothing is in progress there. */
export function currentWork(folder: string): ReportInput["items"][number] | undefined {
  const branch = git(folder, "branch", "--show-current");
  const base = defaultBranch(folder);
  if (!branch || !base || branch.startsWith("agentpost/")) return undefined;
  const list = (...args: string[]) => (git(folder, ...args) ?? "").split("\0").filter(Boolean);
  const committed = list("-c", "core.quotePath=off", "diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`);
  const local = [...list("diff", "--name-only", "--no-renames", "-z", "HEAD"), ...list("ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/")];
  const paths = [...new Set([...committed, ...local])];
  if (!paths.length) return undefined;
  const root = git(folder, "rev-parse", "--show-toplevel") ?? folder;
  const times = local.map((p) => statSync(join(root, p), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  const commit = committed.length ? Number(git(folder, "log", "-1", "--format=%ct") ?? 0) * 1000 : 0;
  return { repo: repoName(folder), branch, paths: paths.sort().slice(0, MAX_PATHS), changed: Math.round(Math.max(commit, ...times)) };
}

/** The checkout itself and its other worktrees. */
export function checkouts(folder: string): string[] {
  const list = (git(folder, "worktree", "list", "--porcelain") ?? "").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  return list.length ? list : [folder];
}
