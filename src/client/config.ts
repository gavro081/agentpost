// Personal settings: ~/.agentpost/config.toml, with overrides per project.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { parse, stringify } from "smol-toml";
import { z } from "zod";

export const home = () => process.env.AGENTPOST_HOME ?? join(homedir(), ".agentpost");
export const paths = () => {
  const dir = home();
  return {
    dir, config: join(dir, "config.toml"), credentials: join(dir, "credentials.json"),
    state: join(dir, "state.sqlite"), socket: join(dir, "daemon.sock"), log: join(dir, "daemon.log"),
  };
};
export function ensureHome() {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
}

const Responder = z.strictObject({
  agent: z.enum(["claude"]).default("claude"),
  model: z.string().default("haiku"),
  instructions: z.string().default(""),
  turns_per_run: z.number().int().min(1).max(200).default(15),
  /** An MCP config file whose servers the responder may load. Their tools still need approval. */
  mcp_config: z.string().optional(),
});
const Approvals = z.strictObject({
  allow: z.array(z.string()).default([]),
  ask: z.array(z.string()).default([]),
});
const Files = z.strictObject({
  share: z.array(z.string()).default([]),
  ask: z.array(z.string()).default([]),
  never: z.array(z.string()).default([]),
});
const ProjectConfig = z.strictObject({
  folders: z.array(z.string()).default([]),
  files: Files.prefault({}),
  responder: Responder.partial().optional(),
  approvals: Approvals.partial().optional(),
});
export const Config = z.strictObject({
  runs_per_day: z.number().int().min(0).default(40),
  wait_seconds: z.number().min(0).max(110).default(50),
  approval_hours: z.number().positive().default(8),
  notifications: z.boolean().default(true),
  responder: Responder.prefault({}),
  approvals: Approvals.prefault({}),
  projects: z.record(z.string(), ProjectConfig).default({}),
});
export type Config = z.output<typeof Config>;
export type ResponderConfig = z.output<typeof Responder>;

export function loadConfig(): Config {
  const file = paths().config;
  let raw: unknown = {};
  try {
    if (existsSync(file)) raw = parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} is not valid TOML: ${(e as Error).message}`);
  }
  const result = Config.safeParse(raw);
  if (!result.success) throw new Error(`${file}:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function forProject(config: Config, project: string) {
  const p = config.projects[project];
  const folders = (p?.folders ?? []).map(expand);
  return {
    folders,
    files: { share: [], ask: [], never: [], ...p?.files, folders },
    responder: { ...config.responder, ...p?.responder } as ResponderConfig,
    // Lists add up: a project can add rules but not lose the personal "ask" ones.
    allow: [...config.approvals.allow, ...(p?.approvals?.allow ?? [])],
    ask: [...config.approvals.ask, ...(p?.approvals?.ask ?? [])],
  };
}

const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

/** Adds a folder to a project while leaving the rest of the file, comments included, as it is. */
export function addFolder(project: string, folder: string) {
  const file = paths().config;
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const path = realpathSync(folder);
  const current = loadConfig().projects[project];
  if (current?.folders.map(expand).includes(path)) return;
  const folders = [...(current?.folders ?? []), path];
  const line = stringify({ folders }).trim();
  const header = `[projects.${/^[\w-]+$/.test(project) ? project : JSON.stringify(project)}]`;
  let next: string;
  if (!current) next = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${header}\n${line}\n`;
  else {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.trim() === header);
    if (at < 0) throw new Error(`Add ${path} to the folders of ${project} in ${file} by hand; its layout is unusual.`);
    const existing = lines.findIndex((l, i) => i > at && /^\s*folders\s*=\s*\[.*\]\s*$/.test(l));
    const nextTable = lines.findIndex((l, i) => i > at && /^\s*\[/.test(l));
    if (existing > 0 && (nextTable < 0 || existing < nextTable)) lines[existing] = line;
    else if (current.folders.length === 0) lines.splice(at + 1, 0, line);
    else throw new Error(`Add ${path} to the folders of ${project} in ${file} by hand; its layout is unusual.`);
    next = lines.join("\n");
  }
  const check = Config.parse(parse(next)).projects[project]?.folders;
  if (JSON.stringify(check) !== JSON.stringify(folders)) throw new Error(`Could not edit ${file} safely. Add ${path} by hand.`);
  ensureHome();
  writeFileSync(file, next, { mode: 0o600 });
}

export interface Credentials {
  hub: string;
  token: string;
  account: string;
}
export function loadCredentials(): Credentials {
  const { credentials } = paths();
  if (!existsSync(credentials)) throw new Error("Not signed in. Run: agentpost login <hub address> <invite code>");
  return JSON.parse(readFileSync(credentials, "utf8")) as Credentials;
}
export function saveCredentials(c: Credentials) {
  ensureHome();
  writeFileSync(paths().credentials, JSON.stringify(c, null, 2), { mode: 0o600 });
}

// ---- which project and repo a folder belongs to ----

export const inside = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

export function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}
/** The same for everyone's checkout: the name in the remote address, or else the folder name. */
export function repoName(folder: string): string {
  const remote = git(folder, "remote", "get-url", "origin");
  const base = (remote || git(folder, "rev-parse", "--show-toplevel") || folder).replace(/\/+$/, "").split(/[/:\\]/).pop()!;
  return base.replace(/\.git$/, "") || "repo";
}

/** From `.agentpost.toml` in the folder or above it, or else from the added folders. */
export function projectOf(cwd: string, config: Config): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, ".agentpost.toml");
    if (existsSync(file)) {
      const { project } = z.object({ project: z.string() }).parse(parse(readFileSync(file, "utf8")));
      return project;
    }
    if (dir === dirname(dir)) break;
  }
  return Object.keys(config.projects).find((p) => forProject(config, p).folders.some((f) => inside(f, resolve(cwd))));
}
