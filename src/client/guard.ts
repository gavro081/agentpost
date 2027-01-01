// Decides about every tool call a responder is about to make. Pure, apart from resolving links on disk.
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { inside } from "./config.ts";
import { GIT_EXCLUSIONS, SEARCH_EXCLUSIONS, looksSecretPath } from "./secrets.ts";

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
}
export interface GuardRules {
  /** The project folder the responder works in. */
  folder: string;
  /** Files outside it that belong to the task, such as attachments. */
  readable?: readonly string[];
  /** Where the agent itself saved output of this run that was too long to show. */
  output?: string;
  /** A separate worktree, in which files may be changed. */
  workspace?: string;
  allow: readonly string[];
  ask: readonly string[];
}
export type Verdict =
  | { decision: "allow"; reason: string; updatedInput?: Record<string, unknown> }
  /** `unlisted`: no rule speaks against it, so the owner's approval prompt may decide. */
  | { decision: "ask"; reason: string; unlisted?: true }
  /** Refused with advice, without disturbing the owner. */
  | { decision: "redirect"; reason: string };

const ask = (reason: string): Verdict => ({ decision: "ask", reason });
const allow = (reason: string, updatedInput?: Record<string, unknown>): Verdict => ({ decision: "allow", reason, ...(updatedInput && { updatedInput }) });

export function judge(call: ToolCall, rules: GuardRules): Verdict {
  const { tool, input } = call;
  if (tool.startsWith("mcp__agentpost__")) return allow("agentpost tool");
  if (tool === "Bash") {
    const v = judgeCommand(String(input.command ?? ""), rules);
    return v.decision === "allow" && v.updatedInput ? { ...v, updatedInput: { ...input, ...v.updatedInput } } : v;
  }
  // Tools trim the path again, and would then open another file than the one that was checked.
  if (FILE_TOOLS.has(tool)) {
    const target = targetOf(input[pathKey(tool)], rules.folder);
    if (target !== target.trim()) return { decision: "redirect", reason: "Paths that end in a space are not supported." };
  }
  if (rules.ask.some((p) => p === tool)) return ask("on your always-ask list");
  if (tool === "Read" || tool === "Grep" || tool === "Glob") return judgeRead(tool, input, rules);
  if (tool === "Edit" || tool === "Write") return judgeWrite(tool, input, rules);
  if (tool.startsWith("mcp__") && rules.allow.includes(tool)) return allow("on your list");
  return UNLISTED;
}
const FILE_TOOLS = new Set(["Read", "Grep", "Glob", "Edit", "Write"]);
const pathKey = (tool: string) => (tool === "Grep" || tool === "Glob" ? "path" : "file_path");
/** `.git`, also with invisible characters that some file systems ignore. */
const inGit = (path: string) => path.split("/").some((p) => p.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "").toLowerCase() === ".git");
const UNLISTED: Verdict = { decision: "ask", reason: "not on your list", unlisted: true };

function judgeRead(tool: string, input: Record<string, unknown>, rules: GuardRules): Verdict {
  const key = pathKey(tool);
  const target = targetOf(input[key], rules.folder);
  if (tool === "Read" && rules.readable?.some((f) => realPath(f) === target)) return allow("attached to this thread", { ...input, [key]: target });
  if (looksSecretPath(target)) return ask("this file looks like it contains secrets");
  // It has already been allowed to see this. The folders next to it belong to other sessions.
  if (tool !== "Glob" && rules.output && target !== realPath(rules.output) && inside(realPath(rules.output), target))
    return allow("output of this run", { ...input, [key]: target });
  if (![rules.folder, rules.workspace].some((f) => f && inside(realPath(f), target))) return ask("outside the project folder");
  // The address of a remote can contain a password.
  if (tool !== "Glob" && inGit(relative(realPath(rules.folder), target))) return ask("reads git's own files");
  const pattern = String((tool === "Glob" ? input.pattern : input.only) ?? "").trim();
  if (/^[/~]/.test(pattern) || pattern.split(/[/{},]/).includes(".."))
    return { decision: "redirect", reason: "A pattern cannot leave its folder. Name the folder in `path` instead." };
  // What was checked is what runs: the tool gets the resolved path.
  const checked = input[key] === undefined ? input : { ...input, [key]: target };
  return allow("project file", tool === "Grep" ? skipSecrets(checked) : checked);
}

function judgeWrite(tool: string, input: Record<string, unknown>, rules: GuardRules): Verdict {
  const target = targetOf(input.file_path, rules.folder);
  if (!rules.workspace || !inside(realPath(rules.workspace), target)) return ask("changes a file outside the separate worktree");
  // `.git` decides which repository git works on and what it runs.
  if (inGit(target)) return ask("changes git's own files");
  if (looksSecretPath(target)) return ask("this file looks like it contains secrets");
  return allow(`${tool} in the separate worktree`, { ...input, file_path: target });
}

/** The exclusions come last, so they win over the agent's own glob. */
export const skipSecrets = (input: Record<string, unknown>) => ({ ...input, glob: [input.glob, ...SEARCH_EXCLUSIONS].filter(Boolean).join(" ") });

/** The file a tool will really open. Agents' tools trim the path and expand `~`. */
export const targetOf = (path: unknown, folder: string) =>
  realPath(resolve(folder, String(path ?? ".").trim().replace(/^~(?=$|\/)/, homedir())));

/** Resolves links, also for a path whose last parts do not exist. */
function realPath(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {}
  const parent = dirname(path);
  if (parent === path) return path;
  const at = join(realPath(parent, depth), basename(path));
  let link: string;
  try {
    link = readlinkSync(at);
  } catch {
    return at;
  }
  // A link to something that does not exist: writing to it would create that. Links in a circle lead nowhere.
  return depth > 30 ? "/" : realPath(resolve(dirname(at), link), depth + 1);
}

const FILE_COMMANDS = new Set(["cat", "head", "tail", "grep", "rg", "find", "ls", "tree", "less", "wc", "pwd", "cd"]);

function judgeCommand(command: string, rules: GuardRules): Verdict {
  const parts = splitCommand(command);
  // Anything we cannot read with certainty is never matched against a list.
  if (!parts) {
    const first = /^\s*(\S+)/.exec(command)?.[1] ?? "";
    return FILE_COMMANDS.has(first) ? USE_FILE_TOOLS : ask("contains shell syntax that cannot be checked");
  }
  if (parts.some((p) => rules.ask.some((r) => mentions(r, p)))) return ask("on your always-ask list");
  const git = parts.map((p) => harmless(p, rules.folder));
  if (parts.some((p) => p.some(looksSecretPath))) return ask("touches a file that looks like it contains secrets");
  if (parts.some((p, i) => git[i] === FOLLOW && !rules.allow.some((r) => matches(r, p)))) return LEAVE_OUT_FOLLOW;
  if (parts.every((p, i) => git[i] || rules.allow.some((r) => matches(r, p)))) {
    const rewritten = git.some((g, i) => g && g.join("\0") !== parts[i]!.join("\0") && !rules.allow.some((r) => matches(r, parts[i]!)));
    if (!rewritten) return allow("on the automatic list");
    return parts.length === 1 ? allow("read-only git", { command: git[0]!.map(quote).join(" ") }) : USE_FILE_TOOLS;
  }
  return parts.every((p, i) => FILE_COMMANDS.has(p[0]!) || git[i]) ? USE_FILE_TOOLS : UNLISTED;
}
const USE_FILE_TOOLS: Verdict = {
  decision: "redirect",
  reason: "Use the tools for reading, searching and listing files, and run read-only git commands on their own. These need no approval.",
};
const quote = (w: string) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`);

/**
 * `--follow` takes exactly one path, so the exclusions cannot be added. Without them it could print a secret file:
 * it goes on under whatever name the file had before.
 */
const FOLLOW: string[] = [];
const LEAVE_OUT_FOLLOW: Verdict = {
  decision: "redirect",
  reason: "git cannot use --follow together with -p here, because secret files have to be left out. Leave out --follow, or leave out -p and add --name-status to see the earlier names.",
};
// Git has many options that write files, run programs or read other places, so only known ones pass.
const COMMON = /^(--stat|--name-only|--name-status|--shortstat|--oneline|--no-color|--no-pager|-w|-b)$/;
const HISTORY = /^(-\d+|-n\d*|--max-count=\d+|--graph|--all|--decorate|--no-merges|--merges|--follow|--reverse|--first-parent|--(since|until|after|before|author|grep|format|pretty|date)=.*)$/s;
const PATCH = /^(-p|--patch|-U\d+|--unified=\d+)$/;
const GIT_READS: Record<string, RegExp[]> = {
  status: [COMMON, /^(-s|--short|--branch|--porcelain|-uno|-unormal|-uall)$/],
  log: [COMMON, HISTORY, PATCH],
  shortlog: [HISTORY, /^-[sne]+$/],
  show: [COMMON, PATCH, /^(--(format|pretty|date)=.*|-s|--no-patch)$/s],
  diff: [COMMON, PATCH, /^(--cached|--staged|--merge-base)$/],
  "ls-files": [/^(--cached|--others|--modified|--deleted|--exclude-standard|-[como]+)$/],
  blame: [/^(-w|-L\d+,\+?\d+|-L|-s|-e|--date=.*)$/s],
  "rev-parse": [/^(--short|--abbrev-ref|--show-toplevel|--verify|HEAD)$/],
};

/**
 * The command as it may run without asking, or undefined. Commands that print file contents are
 * limited to this folder and get exclusions for secret files, which may be committed.
 */
function readOnlyGit(words: string[], folder: string): string[] | undefined {
  // Naming the folder it runs in anyway changes nothing.
  if (words[0] === "git" && words[1] === "-C" && words[2]?.startsWith("/") && realPath(words[2]) === realPath(folder)) words = ["git", ...words.slice(3)];
  const [program, sub = "", ...rest] = words;
  const options = Object.hasOwn(GIT_READS, sub) ? GIT_READS[sub] : undefined;
  if (program !== "git" || !options) return undefined;
  const split = rest.indexOf("--");
  const before = split < 0 ? rest : rest.slice(0, split);
  const flags: string[] = [], refs: string[] = [], paths = split < 0 ? [] : rest.slice(split + 1);
  for (const w of before) {
    if (w.startsWith("-")) {
      if (!options.some((r) => r.test(w))) return undefined;
      flags.push(w);
    } else if (existsSync(join(folder, w))) paths.push(w);
    else refs.push(w);
  }
  const outside = (w: string) => /^[/~:]/.test(w) || w.split(/[/:]/).includes("..");
  // `x-g1a2b3c` can name any object, also the contents of a file.
  if (refs.some((w) => outside(w) || /-g[0-9a-f]+$/i.test(w)) || paths.some(outside)) return undefined;
  // A path is only safe if it stays in this folder after links are followed.
  if (paths.some((p) => !inside(realPath(folder), realPath(join(folder, p))))) return undefined;

  const printsContent = sub === "show" || sub === "diff" || (sub === "log" && flags.some((f) => PATCH.test(f)));
  if (!printsContent) return words;
  if (sub === "log" && flags.includes("--follow")) return FOLLOW;
  // `show HEAD:file` prints one file, whose name has been checked. It takes no exclusions.
  // In `HEAD^{/a:b}` and `HEAD:file..HEAD` the colon does not name one file, and git prints whole commits.
  if (refs.some((r) => r.includes(":")))
    return sub === "show" && refs.length === 1 && paths.length === 0 && /^[^{}:]+:/.test(refs[0]!) && !refs[0]!.includes("..") ? words : undefined;
  // An id, a tag or `id^{blob}` could be the contents of a secret file. This makes git insist on a commit.
  const commits = refs.map((r) => r.split(/(\.{2,3})/).map((x, i) => (i % 2 || !x ? x : x.replace(/(\^[!@]|\^-\d*)?$/, "^{commit}$1"))).join(""));
  return ["git", sub, ...flags, ...commits, "--", ...(paths.length ? paths : ["."]), ...GIT_EXCLUSIONS];
}

/** Sizes of files in this folder. Options that follow links or read names from a file are left out. */
function folderSize(words: string[], folder: string): string[] | undefined {
  const [program, ...rest] = words;
  if (program !== "du") return undefined;
  let options = true;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (options && w === "--") options = false;
    else if (options && w === "-d" && /^\d+$/.test(rest[i + 1] ?? "")) i++;
    else if (options && w.startsWith("-")) {
      if (!/^(-[shkmcax]+|-d\d+|--max-depth=\d+|--summarize|--human-readable|--total|--all)$/.test(w)) return undefined;
    } else if (!inside(realPath(folder), realPath(resolve(folder, w)))) return undefined;
  }
  return words;
}
/** The command as it may run without asking, or undefined. */
const harmless = (words: string[], folder: string) => readOnlyGit(words, folder) ?? folderSize(words, folder);

/**
 * Splits `a && b | c` into the words of each command. Returns undefined for anything that
 * expands, redirects or nests, because the words would then not be what really runs.
 */
export function splitCommand(command: string): string[][] | undefined {
  const parts: string[][] = [[]];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) parts.at(-1)!.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return undefined;
      word = (word ?? "") + command.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      const end = command.indexOf('"', i + 1);
      const inner = command.slice(i + 1, end);
      if (end < 0 || /[$`\\!]/.test(inner)) return undefined;
      word = (word ?? "") + inner;
      i = end;
    } else if (c === " " || c === "\t") endWord();
    else if (c === ";" || c === "|" || c === "&" || c === "\n") {
      endWord();
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||") i++;
      else if (c === "&" || two === "|&" || two === ";;") return undefined;
      parts.push([]);
    } else if (/[$`\\<>(){}*?[\]!\r\0]/.test(c) || (/[~#]/.test(c) && word === undefined)) return undefined;
    else word = (word ?? "") + c;
  }
  endWord();
  if (parts.length > 1 && parts.at(-1)!.length === 0) parts.pop();
  // An empty part is a syntax error, and `A=b cmd` changes what cmd does.
  return parts.every((p) => p.length > 0 && !/^\w+\+?=/.test(p[0]!)) ? parts : undefined;
}

/**
 * Compares word by word. `*` stands for one word, or part of one, and never for an option, so
 * `kubectl logs * -n staging` cannot be stretched with extra flags. A final `**` allows the rest.
 */
export function matches(pattern: string, words: readonly string[]): boolean {
  const want = pattern.trim().split(/\s+/);
  const open = want.at(-1) === "**";
  if (open) want.pop();
  if (want[0] === undefined || want[0] === "" || (open ? words.length < want.length : words.length !== want.length)) return false;
  return want.every((w, i) => {
    const word = words[i]!;
    if (w === word) return true;
    if (!w.includes("*") || (w.startsWith("*") && word.startsWith("-"))) return false;
    const source = w.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${source}$`, "s").test(word);
  });
}

/**
 * For the always-ask list, where missing something is worse than asking once too often: the words of
 * the pattern only have to appear in this order, with any options or words between them.
 */
export function mentions(pattern: string, words: readonly string[]): boolean {
  const want = pattern.trim().split(/\s+/).filter((w) => !/^\**$/.test(w));
  let i = 0;
  for (const word of [basename(words[0] ?? ""), ...words.slice(1)]) if (i < want.length && matches(want[i]!, [word])) i++;
  return want.length > 0 && i === want.length;
}

/** A pattern that allows exactly this command again, or undefined if that is not possible. */
export function exactPatterns(call: ToolCall, folder: string): string[] | undefined {
  if (call.tool.startsWith("mcp__")) return [call.tool];
  if (call.tool !== "Bash") return undefined;
  const parts = splitCommand(String(call.input.command ?? ""));
  if (!parts || parts.some((p) => p.some((w) => w === "" || /[\s*]/.test(w)))) return undefined;
  return parts.filter((p) => !harmless(p, folder)).map((p) => p.join(" "));
}
