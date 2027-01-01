// Personal settings: ~/.agentpost/config.toml, with overrides per project.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { parse, stringify } from "smol-toml";
import { z } from "zod";

export const home = () => process.env.AGENTPOST_HOME ?? join(homedir(), ".agentpost");
export const paths = () => {
  const dir = home();
  return {
    dir, config: join(dir, "config.toml"), credentials: join(dir, "credentials.json"),
    state: join(dir, "state.sqlite"), socket: join(dir, "daemon.sock"), log: join(dir, "daemon.log"), lock: join(dir, "client.lock"),
  };
};
export function ensureHome() {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
}

const Responder = z.strictObject({
  agent: z.enum(["claude", "codex", "opencode"]).default("claude"),
  /** Empty means a small, fast one of that agent, or the one set up in OpenCode. */
  model: z.string().default(""),
  instructions: z.string().default(""),
  turns_per_run: z.number().int().min(1).max(200).default(15),
  /** An MCP config file whose servers the responder may load. Their tools still need approval. */
  mcp_config: z.string().optional(),
});
const Approvals = z.strictObject({
  allow: z.array(z.string()).default([]),
  ask: z.array(z.string()).default([]),
  /** What may run without asking, in your own words. A small model decides about anything not on a list. */
  prompt: z.string().default(""),
  prompt_model: z.string().default(""),
});
const Files = z.strictObject({
  share: z.array(z.string()).default([]),
  ask: z.array(z.string()).default([]),
  never: z.array(z.string()).default([]),
});
/** A command the owner allows teammates to run as it is. Values come from a list, or must match an expression. */
const Action = z.strictObject({
  description: z.string().default(""),
  command: z.array(z.string()).min(1),
  parameters: z.record(z.string().regex(/^\w+$/), z.union([z.array(z.string()).min(1), z.string()])).default({}),
  seconds: z.number().positive().max(600).default(60),
}).superRefine((a, ctx) => {
  const used = new Set(a.command.flatMap((w) => [...w.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)));
  for (const u of used) if (!Object.hasOwn(a.parameters, u)) ctx.addIssue(`{${u}} is not listed in parameters`);
  if (/\{\w+\}/.test(a.command[0]!)) ctx.addIssue("the program itself cannot be a parameter");
  for (const [k, v] of Object.entries(a.parameters))
    if (typeof v === "string") try { new RegExp(v); } catch { ctx.addIssue(`parameter ${k} is not a valid expression`); }
});
export type Action = z.output<typeof Action>;
const Trust = z.enum(["normal", "ask", "never"]);
const ProjectConfig = z.strictObject({
  can_help_with: z.array(z.string()).default([]),
  actions: z.record(z.string().regex(/^[\w.-]+$/), Action).default({}),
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
  /** ask: nothing starts for this person without your OK. never: always declined. */
  trust: z.record(z.string(), Trust).default({}),
  projects: z.record(z.string(), ProjectConfig).default({}).superRefine((projects, ctx) => {
    const names = Object.keys(projects);
    for (const name of names) {
      const first = names.find((n) => sameName(n, name))!;
      if (first !== name) ctx.addIssue(`${JSON.stringify(first)} and ${JSON.stringify(name)} are the same project, because case is ignored. Join them into one.`);
    }
  }),
});
export type Config = z.output<typeof Config>;
export type ResponderConfig = z.output<typeof Responder>;

const readText = () => (existsSync(paths().config) ? readFileSync(paths().config, "utf8") : "");
export function loadConfig(read = readText): Config {
  const file = paths().config;
  let raw: unknown;
  try {
    raw = parse(read());
  } catch (e) {
    throw new Error(`${file} is not valid TOML: ${(e as Error).message}`);
  }
  const result = Config.safeParse(raw);
  if (!result.success) throw new Error(`${file}:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/**
 * For the running client, which reads the settings again and again. Once the file had something in it, a missing or
 * empty one is being written right now, or was lost. It must not replace the owner's rules with the defaults.
 */
export function configReader(): () => Config {
  let had = false;
  return () => {
    const text = readText();
    if (text.trim()) had = true;
    else if (had) throw new Error(`${paths().config} is missing or empty. To use the defaults, put only a comment in it, like: # defaults`);
    return loadConfig(() => text);
  };
}

/** Project names ignore case, as on the hub, which does so for ASCII letters only. */
export function sameName(a: string, b: string): boolean {
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return fold(a) === fold(b);
}
/** The name of the project's table in the settings, which may be spelled differently. */
const tableOf = (config: Config, project: string) => Object.keys(config.projects).find((p) => sameName(p, project));

export function forProject(config: Config, project: string) {
  const table = tableOf(config, project);
  const p = table === undefined ? undefined : config.projects[table];
  const folders = (p?.folders ?? []).map(expand);
  return {
    folders,
    helps: p?.can_help_with ?? [],
    actions: p?.actions ?? {},
    files: { share: [], ask: [], never: [], ...p?.files, folders },
    responder: { ...config.responder, ...p?.responder } as ResponderConfig,
    // Lists add up: a project can add rules but not lose the personal "ask" ones.
    allow: [...config.approvals.allow, ...(p?.approvals?.allow ?? [])],
    ask: [...config.approvals.ask, ...(p?.approvals?.ask ?? [])],
    prompt: p?.approvals?.prompt ?? config.approvals.prompt,
    promptModel: p?.approvals?.prompt_model ?? config.approvals.prompt_model,
  };
}

export const trustIn = (config: Config, person: string) =>
  Object.entries(config.trust).find(([name]) => name.toLowerCase() === person.toLowerCase())?.[1] ?? "normal";

const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

/** Without links, also when it no longer exists. */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path === dirname(path) ? path : join(real(dirname(path)), basename(path));
  }
};

/** Adding one twice changes nothing. */
export function addFolder(project: string, folder: string) {
  const path = realpathSync(folder);
  // A second table for the same project would make the settings invalid.
  project = tableOf(loadConfig(), project) ?? project;
  const folders = loadConfig().projects[project]?.folders ?? [];
  if (!folders.map(expand).includes(path)) setFolders(project, [...folders, path], `Add ${path} to`);
}
/** Returns the projects that had it. The folder itself may be gone. */
export function removeFolder(folder: string, project?: string): string[] {
  const path = real(resolve(folder));
  const same = (f: string) => real(expand(f)) === path;
  const found = Object.entries(loadConfig().projects).filter(([name, p]) =>
    (project === undefined || name.toLowerCase() === project.toLowerCase()) && p.folders.some(same));
  for (const [name, { folders }] of found) setFolders(name, folders.filter((f) => !same(f)), `Remove ${path} from`);
  return found.map(([name]) => name);
}

/** One line of text values. What is before and after them stays. */
const FOLDERS = /^(\s*folders\s*=\s*)\[\s*(?:(?:"(?:[^"\\]|\\.)*"|'[^']*')\s*,?\s*)*\](\s*(?:#.*)?)$/;
/** Leaves the rest of the file, comments included, as it is. `what` begins the advice for when that is not possible. */
function setFolders(project: string, folders: string[], what: string) {
  const file = paths().config;
  const text = readText();
  const current = loadConfig().projects[project];
  const byHand = `${what} the folders of ${project} in ${file} by hand`;
  const line = stringify({ folders }).trim();
  const header = `[projects.${/^[\w-]+$/.test(project) ? project : JSON.stringify(project)}]`;
  let next: string;
  if (!current) next = `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${header}\n${line}\n`;
  else {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.trim() === header);
    if (at < 0) throw new Error(`${byHand}; its layout is unusual.`);
    const existing = lines.findIndex((l, i) => i > at && FOLDERS.test(l));
    const nextTable = lines.findIndex((l, i) => i > at && /^\s*\[/.test(l));
    if (existing > 0 && (nextTable < 0 || existing < nextTable))
      lines[existing] = lines[existing]!.replace(FOLDERS, (_, before, after) => before + line.slice(line.indexOf("[")) + after);
    else if (current.folders.length === 0) lines.splice(at + 1, 0, line);
    else throw new Error(`${byHand}; its layout is unusual.`);
    next = lines.join("\n");
  }
  const check = Config.parse(parse(next)).projects[project]?.folders;
  if (JSON.stringify(check) !== JSON.stringify(folders)) throw new Error(`The settings could not be changed safely. ${byHand}.`);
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
/** Git hosts ignore case in names, so two checkouts may spell the same repo differently. */
export const sameRepo = (folder: string, repo: string) => repoName(folder).toLowerCase() === repo.toLowerCase();

/** From `.agentpost.toml` in the folder or above it, or else from the added folders. */
export const projectOf = (cwd: string, config: Config): string | undefined => projectSource(cwd, config)?.project;
/** Also says which file the name comes from. */
export function projectSource(cwd: string, config: Config): { project: string; file: string } | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, ".agentpost.toml");
    if (existsSync(file)) {
      const { project } = z.object({ project: z.string() }).parse(parse(readFileSync(file, "utf8")));
      return { project, file };
    }
    if (dir === dirname(dir)) break;
  }
  const project = Object.keys(config.projects).find((p) => forProject(config, p).folders.some((f) => inside(f, resolve(cwd))));
  return project === undefined ? undefined : { project, file: paths().config };
}
