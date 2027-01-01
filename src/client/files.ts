// Which files may leave this machine, and which need the owner's OK.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import createMatcher from "ignore";
import { inside } from "./config.ts";
import { findSecret, looksSecretPath } from "./secrets.ts";

export const MAX_FILE = 25 * 1024 * 1024;
/** What the hub accepts per project. */
export const MAX_NAMES = 5000;
export const GENERATED = ["node_modules", ".git", "dist", "build", "out", "target", ".venv", "venv", "__pycache__", ".next", ".cache", ".gradle", "vendor", "coverage", ".turbo", ".pytest_cache"];

export interface FileRules {
  folders: readonly string[];
  share: readonly string[];
  ask: readonly string[];
  never: readonly string[];
}
export type FileVerdict = { decision: "send" | "ask" | "never"; reason: string };

/** `.gitignore` style, so `*.pem` matches in every folder. */
const matchesAny = (patterns: readonly string[], path: string) =>
  patterns.length > 0 && createMatcher({ allowRelativePaths: true }).add(patterns as string[]).ignores(path);
const slashes = (p: string) => p.split(sep).join("/");

/** Finds what a teammate means by `path`: relative to one of the folders, or absolute. */
export function locate(path: string, rules: FileRules): string {
  const expanded = path.replace(/^~(?=$|\/)/, homedir());
  const candidates = [
    ...rules.folders.map((f) => resolve(f, expanded)),
    // A name that several folders have is published with the folder in front.
    ...rules.folders.filter((f) => expanded.startsWith(`${basename(f)}/`)).map((f) => resolve(dirname(f), expanded)),
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0] ?? resolve(expanded);
}

/**
 * The strictest rule wins. `ignored` tells whether git ignores the file.
 * Both the given path and the real one are checked, so a link cannot get around a rule.
 */
export function judgeFile(path: string, rules: FileRules, ignored: boolean, content?: Buffer): FileVerdict {
  const real = existsSync(path) ? realpathSync(path) : resolve(path);
  const folders = rules.folders.map((f) => (existsSync(f) ? realpathSync(f) : resolve(f)));
  const names = rules.folders.flatMap((given, i) =>
    [[given, resolve(path)], [folders[i]!, real]].filter(([f, p]) => inside(f!, p!) && f !== p).map(([f, p]) => slashes(relative(f!, p!))));
  const relevant = names.length ? names : [slashes(real).replace(/^\/+/, "")];

  if (relevant.some((n) => matchesAny(rules.never, n))) return { decision: "never", reason: "on the owner's never list" };
  const home = folders.find((f) => inside(f, real) && f !== real);
  if (!home) return { decision: "ask", reason: "outside the shared folders" };
  const name = slashes(relative(home, real));
  if (relevant.some((n) => matchesAny(rules.ask, n))) return { decision: "ask", reason: "on the owner's ask list" };
  // Only naming one exact file switches the secret check off; a wildcard does not.
  const exact = rules.share.some((p) => !/[*?[\]!]/.test(p) && p.replace(/^\//, "") === name);
  if (exact) return { decision: "send", reason: "shared by name" };
  if (relevant.some(looksSecretPath)) return { decision: "ask", reason: "looks like it contains a secret" };
  const secret = content && findSecret(content.toString("utf8"));
  if (secret) return { decision: "ask", reason: `seems to contain ${secret}` };
  if (rules.share.length > 0)
    return matchesAny(rules.share, name) ? { decision: "send", reason: "on the share list" } : { decision: "ask", reason: "not on the share list" };
  return ignored ? { decision: "send", reason: "in a shared folder" } : { decision: "ask", reason: "not ignored by git" };
}

export interface SharedFile {
  path: string;
  size: number;
  changed: number;
  /** True when fetching it needs the owner's OK. */
  ask: boolean;
}

const run = promisify(execFile);
const git = (folder: string, ...args: string[]) =>
  run("git", args, { cwd: folder, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }).then((r) => r.stdout, () => "");

/** The files in one folder that teammates can find: ignored by git, or shared by a pattern. */
export async function listFolder(folder: string, rules: FileRules): Promise<(SharedFile & { reason: string; decision: FileVerdict["decision"] })[]> {
  const skip = GENERATED.map((g) => `:(exclude,glob)**/${g}/**`);
  const ignored = new Set((await git(folder, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ".", ...skip)).split("\0").filter(Boolean));
  const others = rules.share.length
    ? (await git(folder, "ls-files", "-z", "--others", "--exclude-standard", "--", ".", ...skip)).split("\0").filter((p) => p && matchesAny(rules.share, p))
    : [];
  const result = [];
  // The rules come before the limit, so that files which are never sent take nobody's place.
  // One more than fits shows that something was left out.
  let offered = 0, never = 0, seen = 0;
  for (const path of [...ignored, ...others].sort()) {
    if (offered > MAX_NAMES) break;
    // The client has other things to answer while it goes through a large folder.
    if (++seen % 1000 === 0) await new Promise(setImmediate);
    const full = join(folder, path);
    const info = statSync(full, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > MAX_FILE) continue;
    const { decision, reason } = judgeFile(full, rules, ignored.has(path));
    if (decision !== "never") offered++;
    else if (never++ > MAX_NAMES) continue;
    result.push({ path: slashes(path), size: info.size, changed: Math.round(info.mtimeMs), ask: decision !== "send", decision, reason });
  }
  return result;
}

/**
 * The files of all folders. Where two folders have the same name in them, later ones get the folder in front.
 * `cut` says that there are more than are listed.
 */
export async function listShared(rules: FileRules) {
  const seen = new Set<string>();
  const result = [];
  for (const folder of rules.folders)
    for (const f of await listFolder(folder, rules)) {
      const path = seen.has(f.path) ? `${basename(folder)}/${f.path}` : f.path;
      if (seen.has(path)) continue;
      seen.add(path);
      result.push({ ...f, path });
    }
  const offered = result.filter((f) => f.decision !== "never"), never = result.filter((f) => f.decision === "never");
  return { files: [...offered.slice(0, MAX_NAMES), ...never.slice(0, MAX_NAMES)], cut: offered.length > MAX_NAMES || never.length > MAX_NAMES };
}

export async function isIgnored(path: string, folder: string): Promise<boolean> {
  return run("git", ["check-ignore", "-q", "--", path], { cwd: folder, timeout: 10_000 }).then(() => true, () => false);
}

/** Reads a file to send it, with the verdict based on exactly the bytes that will be sent. */
export async function readForSending(path: string, rules: FileRules): Promise<{ verdict: FileVerdict; data: Buffer; real: string }> {
  const info = statSync(path, { throwIfNoEntry: false });
  // The never list comes first, so that a refusal does not reveal whether the file exists.
  const early = judgeFile(path, rules, false);
  if (early.decision === "never") return { verdict: early, data: Buffer.alloc(0), real: path };
  if (!info) throw new Error("There is no such file.");
  if (!info.isFile()) throw new Error("That is not a file. Ask for the files in it one by one.");
  if (info.size > MAX_FILE) throw new Error(`The file is larger than ${MAX_FILE / 1024 / 1024} MB.`);
  const real = realpathSync(path);
  let data: Buffer;
  try {
    data = readFileSync(real);
  } catch {
    throw new Error("The file cannot be read.");
  }
  const folder = rules.folders.find((f) => existsSync(f) && inside(realpathSync(f), real));
  return { verdict: judgeFile(path, rules, folder !== undefined && (await isIgnored(real, folder)), data), data, real };
}
