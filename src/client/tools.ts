// Tools for responders whose agent cannot pause at a call. The agent's own tools are switched off and it gets these,
// which run in the client after the guard has decided. The names and inputs are those the guard knows.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { runAction } from "./actions.ts";
import { inside } from "./config.ts";
import { targetOf } from "./guard.ts";
import { GIT_EXCLUSIONS, looksSecretPath } from "./secrets.ts";

export const OWN_TOOLS: Record<string, string> = {
  read_file: "Read", search: "Grep", list_files: "Glob", run_command: "Bash", edit_file: "Edit", write_file: "Write",
  respond: "mcp__agentpost__respond", send: "mcp__agentpost__send",
};
const MAX_TEXT = 60_000;
const MAX_FILES = 300;
const SKIP = new Set(["node_modules", ".git"]);

const cut = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(cut off here)` : text);

/** Carries out a call that the guard has allowed, with the input it returned. */
export async function perform(tool: string, input: Record<string, unknown>, folder: string, signal: AbortSignal): Promise<string> {
  switch (tool) {
    case "Read": return read(targetOf(input.file_path, folder), Number(input.offset ?? 1), Number(input.limit ?? 1000));
    case "Grep": return search(String(input.pattern), targetOf(input.path, folder), input.only === undefined ? undefined : String(input.only), signal);
    case "Glob": return list(String(input.pattern), targetOf(input.path, folder));
    case "Bash": return (await runAction(["bash", "-c", String(input.command)], folder, 120, signal)).output;
    case "Edit": {
      const file = targetOf(input.file_path, folder);
      const [text, from] = [readFileSync(file, "utf8"), String(input.old_string)];
      const found = from ? text.split(from).length - 1 : 0;
      if (found !== 1) return `Not changed: old_string is in the file ${found} times and must be there exactly once.`;
      writeFileSync(file, text.replace(from, () => String(input.new_string)));
      return "Changed.";
    }
    case "Write": {
      const file = targetOf(input.file_path, folder);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(input.content));
      return "Written.";
    }
    default: throw new Error(`Unknown tool ${tool}.`);
  }
}

function read(file: string, offset: number, limit: number): string {
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info) return "There is no such file.";
  if (!info.isFile()) return "That is not a file. Use list_files.";
  if (info.size > 20 * 1024 * 1024) return "The file is too large to read. Use search.";
  const data = readFileSync(file);
  if (data.subarray(0, 8000).includes(0)) return "This is not a text file.";
  const lines = data.toString("utf8").split("\n");
  const part = lines.slice(offset - 1, offset - 1 + limit).map((l, i) => `${offset + i}\t${l.slice(0, 2000)}`).join("\n");
  const left = lines.length - (offset - 1 + limit);
  return cut(part) + (left > 0 ? `\n(${left} more lines)` : "");
}

function search(pattern: string, target: string, only: string | undefined, signal: AbortSignal): Promise<string> {
  const isFile = statSync(target, { throwIfNoEntry: false })?.isFile();
  const cwd = isFile ? dirname(target) : target;
  // Found secrets are left out, unless the owner has approved a search in just that place.
  const paths = [isFile ? `:(literal)${basename(target)}` : only ? `:(glob)**/${only.replace(/^\/+/, "")}` : ".", ...(looksSecretPath(target) ? [] : GIT_EXCLUSIONS)];
  return new Promise((resolve) =>
    execFile("git", ["grep", "--no-index", "--exclude-standard", "--no-color", "-nIE", "--max-count=50", "-e", pattern, "--", ...paths],
      { cwd, signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (e, out, err) => {
        const lines = out.split("\n").filter(Boolean).map((l) => l.slice(0, 400));
        if (lines.length) return resolve(cut(lines.slice(0, 300).join("\n") + (lines.length > 300 ? `\n(${lines.length - 300} more matches; narrow it down)` : "")));
        resolve(e && e.code !== 1 ? `The search failed: ${err.trim().slice(0, 300) || "it took too long"}` : "Nothing found.");
      }));
}

async function list(pattern: string, folder: string): Promise<string> {
  const found: string[] = [];
  for await (const path of glob(pattern, { cwd: folder, exclude: (p) => SKIP.has(basename(String(p))) })) {
    // Braces can hide a `..` from the guard.
    if (isAbsolute(path) || !inside(folder, join(folder, path))) continue;
    found.push(relative(folder, join(folder, path)) || ".");
    if (found.length > MAX_FILES) break;
  }
  return found.length ? found.slice(0, MAX_FILES).sort().join("\n") + (found.length > MAX_FILES ? "\n(there are more; narrow it down)" : "") : "Nothing found.";
}
