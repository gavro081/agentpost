// A separate worktree in which a responder may change files, so the owner's checkout stays as it is.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { home, inside } from "./config.ts";
import { GENERATED } from "./files.ts";

export interface Workspace {
  path: string;
  branch: string;
}
/** Where the changes are. Both are missing when nothing was changed. */
export interface Leftover {
  branch?: string;
  /** The worktree, kept because something in it could not be put on the branch. */
  folder?: string;
}
const of = (thread: string): Workspace => ({ path: join(home(), "worktrees", thread), branch: `agentpost/${thread.slice(0, 8)}` });
/** Remembers the commit it started from, because the owner may switch branches meanwhile. */
const baseFile = (w: Workspace) => `${w.path}.base`;

const run = promisify(execFile);
/** Checkouts can be slow, and must not hold up the rest of the client. */
const git = (cwd: string, ...args: string[]): Promise<string | undefined> =>
  // Hooks of the repo are the owner's, for the owner's own commits.
  run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 }).then((r) => r.stdout.trim(), () => undefined);

export const hasWorkspace = (thread: string) => existsSync(of(thread).path);
/** The one that is open now. */
export const workspaceOf = (thread: string) => (hasWorkspace(thread) ? of(thread) : undefined);

/** Undefined when the folder is no git repo, has no commit yet, or cannot be checked out. */
export async function openWorkspace(folder: string, thread: string): Promise<Workspace | undefined> {
  const w = of(thread);
  if (existsSync(join(w.path, ".git"))) return w;
  const head = await git(folder, "rev-parse", "--verify", "HEAD");
  if (head === undefined) return undefined;
  mkdirSync(dirname(w.path), { recursive: true, mode: 0o700 });
  const known = (await git(folder, "rev-parse", "--verify", `refs/heads/${w.branch}`)) !== undefined;
  writeFileSync(baseFile(w), (known && (await git(folder, "merge-base", head, w.branch))) || head);
  const made = await git(folder, "worktree", "add", "--quiet", ...(known ? [w.path, w.branch] : ["-b", w.branch, w.path, head]));
  if (made !== undefined) return w;
  // Half a checkout, made just now.
  await git(folder, "worktree", "remove", "--force", w.path);
  await git(folder, "worktree", "prune");
  if (!known) await git(folder, "branch", "-D", w.branch);
  rmSync(baseFile(w), { force: true });
  return undefined;
}

/** Commits what was changed and removes the worktree. It stays when that would lose anything. */
export async function closeWorkspace(folder: string, thread: string, title: string): Promise<Leftover> {
  const w = of(thread);
  if (!existsSync(w.path)) return {};
  const kept: Leftover = { folder: w.path };
  if (!(await isOurs(folder, w.path))) return kept;
  const status = await git(w.path, "status", "--porcelain", "--untracked-files=all");
  if (status === undefined) return kept;
  if (status) {
    const identity = (await git(w.path, "config", "user.email")) ? [] : ["-c", "user.name=agentpost", "-c", "user.email=agentpost@localhost"];
    const message = `agentpost: ${title.replace(/\s+/g, " ").slice(0, 60)}`;
    if ((await git(w.path, "add", "-A")) === undefined) return kept;
    if ((await git(w.path, ...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message)) === undefined) return kept;
  }
  const base = existsSync(baseFile(w)) ? readFileSync(baseFile(w), "utf8") : "HEAD";
  const count = await git(folder, "rev-list", "--count", `${base}..${w.branch}`);
  const changes = count === "0" ? {} : { branch: w.branch };
  if (await cannotCommit(w.path)) return { ...changes, ...kept };
  if ((await git(folder, "worktree", "remove", w.path)) === undefined) return { ...changes, ...kept };
  rmSync(baseFile(w), { force: true });
  if (count === "0") await git(folder, "branch", "-D", w.branch);
  return changes;
}

/** Git runs what the settings of a repo say, so the worktree must still belong to the owner's repo. */
async function isOurs(folder: string, path: string): Promise<boolean> {
  const common = await git(folder, "rev-parse", "--git-common-dir");
  if (common === undefined) return false;
  try {
    const file = join(path, ".git");
    const dir = lstatSync(file).isFile() && /^gitdir: (.+)\n?$/.exec(readFileSync(file, "utf8"))?.[1];
    return Boolean(dir) && inside(realpathSync(join(resolve(folder, common), "worktrees")), realpathSync(resolve(path, dir as string)));
  } catch {
    return false;
  }
}

/** Ignored files, and files inside other repos, are not in the commit and would be deleted with the worktree. */
async function cannotCommit(path: string): Promise<boolean> {
  const skip = GENERATED.filter((g) => g !== ".git").map((g) => `:(exclude,glob)**/${g}/**`);
  const ignored = await git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--", ".", ...skip);
  const tracked = await git(path, "ls-files", "--stage", "-z");
  if (ignored === undefined || tracked === undefined || ignored !== "") return true;
  return tracked.split("\0").filter((l) => l.startsWith("160000 ")).some((l) => {
    const inner = join(path, l.slice(l.indexOf("\t") + 1));
    return existsSync(inner) && readdirSync(inner).length > 0;
  });
}
