// Tools for responders whose agent cannot pause at a call. The agent's own tools are switched off and it gets these,
// which run in the client after the guard has decided. The names and inputs are those the guard knows.
import { execFile } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative } from "node:path";
import { Worker } from "node:worker_threads";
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
const LIST_MS = 10_000;

const cut = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(cut off here)` : text);

/** Carries out a call that the guard has allowed, with the input it returned. */
export async function perform(tool: string, input: Record<string, unknown>, folder: string, signal: AbortSignal, workspace?: string): Promise<string> {
  // A path from the guard is final. Looking at it again could lead to another file.
  const at = (path: unknown) => (typeof path === "string" && isAbsolute(path) ? path : targetOf(path, folder));
  switch (tool) {
    case "Read": return read(at(input.file_path), Number(input.offset ?? 1), Number(input.limit ?? 1000));
    case "Grep": return search(String(input.pattern), at(input.path), input.only === undefined ? undefined : String(input.only).trim(), [workspace, folder].flatMap((f) => (f ? [targetOf(f, "/")] : [])), signal);
    case "Glob": return list(String(input.pattern), at(input.path), signal);
    case "Bash": return (await runAction(["bash", "-c", String(input.command)], folder, 120, signal)).output;
    case "Edit": {
      const file = at(input.file_path);
      const data = readFileSync(file);
      if (!isUtf8(data)) return "Not changed: this file is not UTF-8 text.";
      const [text, from] = [data.toString("utf8"), String(input.old_string)];
      const found = from ? text.split(from).length - 1 : 0;
      if (found !== 1) return `Not changed: old_string is in the file ${found} times and must be there exactly once.`;
      writeFileSync(file, text.replace(from, () => String(input.new_string)));
      return "Changed.";
    }
    case "Write": {
      const file = at(input.file_path);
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

function search(pattern: string, target: string, only: string | undefined, roots: string[], signal: AbortSignal): Promise<string> {
  // Git resolves `..` in a pattern itself, which would lead out of the target.
  if (only?.split("/").includes("..")) return Promise.resolve("`only` cannot contain ..");
  const isFile = statSync(target, { throwIfNoEntry: false })?.isFile();
  // From the top of the project, because the exclusions only work for what is below.
  const cwd = roots.find((r) => inside(r, target) && (r !== target || !isFile)) ?? (isFile ? dirname(target) : target);
  const below = relative(cwd, target);
  const escaped = below.replace(/[*?[\]\\]/g, "\\$&");
  const where = only && !isFile ? `:(glob)${escaped && `${escaped}/`}**/${only.replace(/^\/+/, "")}` : below ? `:(literal)${below}` : ".";
  // Found secrets are left out, unless the owner has approved a search in just that place.
  const paths = [where, ...(looksSecretPath(target) ? [] : GIT_EXCLUSIONS)];
  return new Promise((resolve) =>
    execFile("git", ["grep", "--no-index", "--exclude-standard", "--no-color", "-nIE", "--max-count=50", "-e", pattern, "--", ...paths],
      { cwd, signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (e, out, err) => {
        const lines = out.split("\n").filter(Boolean).map((l) => l.slice(0, 400));
        if (lines.length) return resolve(cut(lines.slice(0, 300).join("\n") + (lines.length > 300 ? `\n(${lines.length - 300} more matches; narrow it down)` : "")));
        resolve(e && e.code !== 1 ? `The search failed: ${err.trim().slice(0, 300) || "it took too long"}` : "Nothing found.");
      }));
}

/** In a thread of its own, because some patterns take for ever, and that would hold up everything else. */
const LISTER = `
const { parentPort, workerData: { pattern, folder, max } } = require("node:worker_threads");
const { glob, realpath } = require("node:fs/promises");
const { basename, dirname, isAbsolute, join, relative } = require("node:path");
const inside = (path) => { const r = relative(folder, path); return !isAbsolute(r) && r.split("/")[0] !== ".."; };
(async () => {
  const found = new Set();
  for await (const path of glob(pattern, { cwd: folder, exclude: (p) => ["node_modules", ".git"].includes(basename(String(p))) })) {
    const full = join(folder, path);
    if (isAbsolute(path) || !inside(full)) continue;
    // A linked folder can be anywhere.
    if (full !== folder && !inside(await realpath(dirname(full)).catch(() => "/"))) continue;
    found.add(relative(folder, full) || ".");
    if (found.size > max) break;
  }
  parentPort.postMessage([...found]);
})();`;
async function list(pattern: string, folder: string, signal: AbortSignal): Promise<string> {
  const worker = new Worker(LISTER, { eval: true, workerData: { pattern, folder, max: MAX_FILES }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  let timer: NodeJS.Timeout | undefined, stop = () => {};
  try {
    const found = await new Promise<string[] | undefined>((resolve, reject) => {
      worker.once("message", resolve).once("error", reject);
      stop = () => resolve(undefined);
      timer = setTimeout(stop, LIST_MS);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
    if (!found) return "This took too long. Use a simpler pattern.";
    return found.length ? found.slice(0, MAX_FILES).sort().join("\n") + (found.length > MAX_FILES ? "\n(there are more; narrow it down)" : "") : "Nothing found.";
  } catch (e) {
    return `The listing failed: ${(e as Error).message.slice(0, 200)}`;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    await worker.terminate();
  }
}
