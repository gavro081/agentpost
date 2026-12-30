// Decides about every tool call a responder is about to make. Pure, apart from resolving links on disk.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { inside } from "./config.ts";
import { SEARCH_EXCLUSIONS, looksSecretPath } from "./secrets.ts";

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
}
export interface GuardRules {
  /** The project folder the responder works in. */
  folder: string;
  allow: readonly string[];
  ask: readonly string[];
}
export type Verdict =
  | { decision: "allow"; reason: string; updatedInput?: Record<string, unknown> }
  | { decision: "ask"; reason: string }
  /** Refused with advice, without disturbing the owner. */
  | { decision: "redirect"; reason: string };

const ask = (reason: string): Verdict => ({ decision: "ask", reason });
const allow = (reason: string, updatedInput?: Record<string, unknown>): Verdict => ({ decision: "allow", reason, ...(updatedInput && { updatedInput }) });

export function judge(call: ToolCall, rules: GuardRules): Verdict {
  const { tool, input } = call;
  if (tool.startsWith("mcp__agentpost__")) return allow("agentpost tool");
  if (tool === "Bash") return judgeCommand(String(input.command ?? ""), rules);
  if (rules.ask.some((p) => p === tool)) return ask("on your always-ask list");
  if (tool === "Read" || tool === "Grep" || tool === "Glob") return judgeRead(tool, input, rules);
  if (tool.startsWith("mcp__") && rules.allow.includes(tool)) return allow("on your list");
  return ask("not on your list");
}

function judgeRead(tool: string, input: Record<string, unknown>, rules: GuardRules): Verdict {
  const target = realPath(resolve(rules.folder, String((tool === "Read" ? input.file_path : input.path) ?? ".")));
  if (looksSecretPath(target)) return ask("this file looks like it contains secrets");
  if (!inside(realPath(rules.folder), target)) return ask("outside the project folder");
  const pattern = String((tool === "Glob" ? input.pattern : input.glob) ?? "");
  if (tool === "Glob" && (/^[/~]/.test(pattern) || pattern.split("/").includes(".."))) return ask("outside the project folder");
  // The exclusions come last, so they win over the agent's own glob.
  if (tool === "Grep") return allow("search", { ...input, glob: [pattern, ...SEARCH_EXCLUSIONS].filter(Boolean).join(" ") });
  return allow("project file");
}

/** Resolves links, also for a path whose last parts do not exist. */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

const FILE_COMMANDS = new Set(["cat", "head", "tail", "grep", "rg", "find", "ls", "tree", "less", "wc", "pwd", "cd"]);

function judgeCommand(command: string, rules: GuardRules): Verdict {
  const parts = splitCommand(command);
  // Anything we cannot read with certainty is never matched against a list.
  if (!parts) {
    const first = /^\s*(\S+)/.exec(command)?.[1] ?? "";
    return FILE_COMMANDS.has(first) ? USE_FILE_TOOLS : ask("contains shell syntax that cannot be checked");
  }
  if (parts.some((p) => rules.ask.some((r) => matches(r, p)))) return ask("on your always-ask list");
  const readsOnly = parts.every((p) => FILE_COMMANDS.has(p[0]!) || isReadOnlyGit(p));
  if (parts.some((p) => p.some(looksSecretPath))) return ask("touches a file that looks like it contains secrets");
  if (parts.every((p) => isReadOnlyGit(p) || rules.allow.some((r) => matches(r, p)))) return allow("on the automatic list");
  return readsOnly ? USE_FILE_TOOLS : ask("not on your list");
}
const USE_FILE_TOOLS: Verdict = {
  decision: "redirect",
  reason: "Use the Read, Grep and Glob tools to look at files, and run read-only git commands on their own. These need no approval.",
};

const GIT_READS = new Set(["status", "log", "diff", "show", "ls-files", "blame", "shortlog", "rev-parse"]);
function isReadOnlyGit(words: string[]): boolean {
  if (words[0] !== "git" || !GIT_READS.has(words[1] ?? "")) return false;
  return words.slice(2).every(
    (w) =>
      // Options that write files, run programs or read outside the repo. Git accepts shortened options.
      !/^--(ou|no-in|ext|textc|cont|show-si)/.test(w) && !/^-O/.test(w) &&
      !/^[/~]/.test(w) && !w.split(/[/:=]/).includes(".."),
  );
}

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
    } else if (/[$`\\<>(){}*?[\]!#~\r\0]/.test(c)) return undefined;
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

/** A pattern that allows exactly this command again, or undefined if that is not possible. */
export function exactPatterns(call: ToolCall): string[] | undefined {
  if (call.tool.startsWith("mcp__")) return [call.tool];
  if (call.tool !== "Bash") return undefined;
  const parts = splitCommand(String(call.input.command ?? ""));
  if (!parts || parts.some((p) => p.some((w) => w === "" || /[\s*]/.test(w)))) return undefined;
  return parts.filter((p) => !isReadOnlyGit(p)).map((p) => p.join(" "));
}
