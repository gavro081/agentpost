// A separate worktree in which a responder may change files, so the owner's checkout stays as it is.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, home } from "./config.ts";

export interface Workspace {
  path: string;
  branch: string;
}
const of = (thread: string): Workspace => ({ path: join(home(), "worktrees", thread), branch: `agentpost/${thread.slice(0, 8)}` });
// Hooks of the repo are the owner's, for the owner's own commits.
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** Undefined when the folder is no git repo or has no commit yet. */
export function openWorkspace(folder: string, thread: string): Workspace | undefined {
  const w = of(thread);
  if (existsSync(join(w.path, ".git"))) return w;
  if (git(folder, "rev-parse", "--verify", "HEAD") === undefined) return undefined;
  mkdirSync(dirname(w.path), { recursive: true, mode: 0o700 });
  const known = git(folder, "rev-parse", "--verify", `refs/heads/${w.branch}`) !== undefined;
  const made = git(folder, ...NO_HOOKS, "worktree", "add", "--quiet", ...(known ? [w.path, w.branch] : ["-b", w.branch, w.path]));
  return made === undefined ? undefined : w;
}

/** Commits what was changed and removes the worktree. Returns the branch if there is something on it. */
export function closeWorkspace(folder: string, thread: string, title: string): string | undefined {
  const w = of(thread);
  if (!existsSync(w.path)) return undefined;
  if (git(w.path, "status", "--porcelain")) {
    git(w.path, "add", "-A");
    // Kept as it is if this fails, so that no work is lost.
    if (git(w.path, ...NO_HOOKS, "commit", "--quiet", "--no-verify", "-m", `agentpost: ${title.replace(/\s+/g, " ").slice(0, 60)}`) === undefined) return w.branch;
  }
  git(folder, "worktree", "remove", w.path);
  const changed = git(folder, "rev-list", "--count", `HEAD..${w.branch}`);
  if (changed !== "0") return w.branch;
  git(folder, "branch", "-d", w.branch);
  return undefined;
}
