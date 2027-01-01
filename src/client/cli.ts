#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { stringify } from "smol-toml";
import type { Me, Thread, ThreadSummary, Transfer, WorkItem } from "../shared/api.ts";
import { badArgs, version } from "../shared/program.ts";
import { allowedMoves, type Move, type Side } from "../shared/rules.ts";
import { claude } from "./adapters/claude.ts";
import { codexAdapter } from "./adapters/codex.ts";
import { opencodeAdapter } from "./adapters/opencode.ts";
import { Config, addFolder, ensureHome, git, loadConfig, loadCredentials, paths, projectOf, removeFolder, saveCredentials, type Credentials } from "./config.ts";
import { Daemon, describeCall, isThread, short } from "./daemon.ts";
import { checkDiscord, discordFile, helloDiscord, pingDiscord, saveDiscord } from "./discord.ts";
import type { FetchResult } from "./exchange.ts";
import { runHook } from "./hooks.ts";
import { HubClient, checkAddress, login, signOut } from "./hub.ts";
import { AlreadyRunning, NotRunning, callDaemon, claimClient, ensureDaemon, serveLocal, stopDaemon } from "./local.ts";
import { serveMcp } from "./mcp.ts";
import { desktopNotify } from "./notify.ts";
import { describeWork } from "./prompts.ts";
import { Slack, checkSlack, helloSlack, loadSlack, saveSlack, slackFile } from "./slack.ts";
import { quote, shellCommand } from "./self.ts";
import { hasService, installService, removeService } from "./service.ts";
import { State, type Approval } from "./state.ts";

/** What a person can say. Escalating is for agents: it hands the thread to a person. */
const moves = (side: Side, last?: Move) => allowedMoves(side, last).filter((m) => m !== "escalate").join(", ");
const MOVES = `if you were asked: ${moves("receiver")}
if you asked: ${moves("sender")} (after a counter-proposal: ${moves("sender", "counter")})`;

const HELP = `agentpost <command>

Set up
  login <hub address> <invite code>   sign in this machine
  logout                              sign out this machine, and stop the client
  add [folder] [--project <name>]     let your responder answer from this checkout
      --init                          also create the .agentpost.toml that names its project
  remove [folder] [--project <name>]  no longer answer from it
  setup                               how to connect your coding agent
  start | stop                        run or stop the client (other commands and agent sessions also start it)
  service install | remove            start the client when you sign in, so that questions do not wait

Day to day
  status                              open threads, approvals, requested files and your folders
  thread <id>                         a whole conversation
  approve [id] [--always [pattern]]   allow a waiting action, once or for good
  approve <id> --thread               also allow other commands until this question is answered
  refuse <id>                         do not allow it
  rules [--remove <pattern> --project <name>]   what you allowed for good
  available | hold | notify           let your agent answer, only collect, or only tell you
  say <id> <move> <text>              step in yourself; the moves are,
${MOVES.replace(/^/gm, " ".repeat(38))}
  close <id>                          end a conversation
  reopen <id> [text]                  restart it, and say what was wrong with the answer
  remember <id> | notes [--remove <n>]   answers of yours that your agent may reuse
  usage [days]                        responder runs and tokens, 30 days by default
  work                                what everyone is working on
  slack [off]                         decide about approvals in Slack
  discord [off]                       get a ping in a Discord channel when something needs you
  web                                 open the web page of your hub
  files                               what teammates can get from you, and what they got
  get <person> <path>                 get a file from a teammate

Settings: ${paths().config}`;

const OPTIONS = {
  project: { type: "string" }, always: { type: "boolean", default: false }, thread: { type: "boolean", default: false }, remove: { type: "string" }, init: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false }, version: { type: "boolean", default: false },
} as const;
/** What follows `say <id> <move>` and `reopen <id>` is text, also when it starts with a dash. */
function parse(args: string[]) {
  const words = parseArgs({ args, options: OPTIONS, strict: false, tokens: true }).tokens.filter((t) => t.kind === "positional");
  const command = words[0]?.value;
  const last = words[command === "say" ? 2 : command === "reopen" ? 1 : -1];
  const end = last ? last.index + 1 : args.length;
  const text = args.slice(end);
  // Someone who asks for help must not send or reopen anything. As a text it can follow a `--`.
  if (text.length === 1 && /^(-h|--help)$/.test(text[0]!)) args = ["--help"];
  if (text[0] === "--") text.shift();
  try {
    const parsed = parseArgs({ args: args.slice(0, end), allowPositionals: true, options: OPTIONS });
    parsed.positionals.push(...text);
    return parsed;
  } catch (e) {
    // A guard hook that fails must refuse the call.
    if (command === "hook" && words[1]?.value === "guard") process.exitCode = 2;
    throw badArgs(e, "agentpost");
  }
}
const required = (value: string | undefined, usage: string): string => {
  if (value === undefined) throw new Error(`Usage: agentpost ${usage}`);
  return value;
};
const rpc = async <T>(method: string, params: object = {}): Promise<T> => {
  await ensureDaemon();
  return callDaemon<T>(method, params);
};
/** For settings the client only reads when it starts. Call it after saying that they are saved. */
async function restart(always = false, whileStopped?: () => Promise<void>) {
  try {
    if ((await stopDaemon().finally(whileStopped)) || always) await ensureDaemon();
  } catch (e) {
    throw new Error(`The settings are saved, but the client could not be started again: ${(e as Error).message}\nTo try again: agentpost start`);
  }
}
const savedCredentials = (): Credentials | undefined => {
  // One that cannot be read must not keep anyone from signing in or out.
  try { return loadCredentials(); } catch { return undefined; }
};
/** Text from others must not be able to control the terminal. */
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
/** For a sign-in that could not be ended from here. */
const byAdmin = (c?: Credentials) => `Whoever runs the hub can end it with: agentpost-hub revoke ${c ? quote(c.account) : "<account>"} ${quote(hostname())} (this ends every device of that account with this name)`;
const line = (t: ThreadSummary) => `  ${short(t.id)}  ${t.project}  ${t.from} → ${t.to}  [${t.status}]  ${clean(t.text).replace(/\s+/g, " ").slice(0, 80)}`;
const showApproval = (x: Approval) =>
  `  ${x.id}  for ${x.sender} in ${x.project}${isThread(x) ? `, thread ${short(x.thread)}` : ""}\n     wants to run: ${clean(describeCall(x))}\n     because they asked: ${clean(x.asked).replace(/\s+/g, " ").slice(0, 160)}\n     asks you because: ${x.reason}`;

/** A requested file that has not been sent yet. */
const showRequest = (t: Transfer, approvals: Approval[]) => {
  const path = clean(t.path).replace(/\s+/g, " ");
  if (t.side === "receiver") return `  ${t.project}  you asked ${t.owner} for ${path}: ${t.state === "asking" ? `waiting for ${t.owner}'s OK` : `waiting for ${t.owner}'s client`}`;
  const id = approvals.find((x) => x.thread === `file:${t.id}`)?.id;
  return `  ${t.project}  ${t.receiver} asks you for ${path}: ${id ? `waiting for your OK (agentpost approve ${id})` : t.state === "asking" ? "asked on another of your devices" : "not handled yet"}`;
};

async function start() {
  const credentials = loadCredentials();
  loadConfig(); // report mistakes in the settings right away
  const failed = (e: Error) => {
    console.error(e.message);
    // Not a failure, or a service would try again and again. Without the exit, a Slack connection would keep this one alive.
    process.exit(e instanceof AlreadyRunning ? 0 : 1);
  };
  await claimClient().catch(failed);
  const state = new State(paths().state);
  const slack = loadSlack();
  const daemon = new Daemon({
    hub: new HubClient(credentials.hub, credentials.token), account: credentials.account, state, adapter: (agent) => ({ claude, codex: codexAdapter, opencode: opencodeAdapter })[agent]!, notify: desktopNotify, ping: pingDiscord,
    ...(slack && { chat: (o) => new Slack({ ...o, settings: slack }) }),
  });
  const server = await serveLocal(daemon.handle).catch(failed);
  const stop = async () => {
    server.close();
    server.closeAllConnections();
    await daemon.stop();
    process.exit(0);
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
  console.log(`agentpost client for ${credentials.account}, hub ${credentials.hub}`);
  await daemon.run();
}

async function main() {
  const { positionals, values } = parse(process.argv.slice(2));
  const [command, a, ...rest] = positionals;
  if (values.help) return console.log(HELP);
  if (values.version) return console.log(version());
  switch (command) {
    case "mcp": return serveMcp();
    case "hook": return runHook(a);
    case "start": return start();
    case "stop": {
      if (!(await stopDaemon())) throw new NotRunning();
      return console.log("Stopped.");
    }
    case "service": {
      if (a === "install") {
        await installService();
        return console.log("The client is running, and starts again when you sign in.");
      }
      if (a !== "remove") throw new Error("Usage: agentpost service install | remove");
      return console.log(removeService() ? "The client no longer starts when you sign in. If it is running, it keeps running until you stop it." : "There is no service to remove.");
    }
    case "login": {
      const usage = "login <hub address> <invite code>";
      const hub = checkAddress(required(a, usage));
      const old = savedCredentials();
      const now = { hub, ...(await login(hub, required(rest[0], usage), hostname())) };
      const { account } = now;
      saveCredentials(now);
      console.log(`Signed in as ${account}.\nNext: run "agentpost add" in a checkout, and "agentpost setup" to connect your agent.`);
      // A running client still uses the old sign-in. That one ends only now, when nothing can go wrong with the new one.
      return restart(false, async () => {
        const problem = old && (await signOut(old, now));
        if (!problem) return;
        const both = old.hub === hub && old.account === account;
        console.log(`Warning: the earlier sign-in of this machine, ${old.account} on ${old.hub}, may still be valid: ${clean(problem)}.\n${byAdmin(old)}${both ? ". The new sign-in has the same name, so sign in again afterwards." : ""}`);
      });
    }
    case "logout": {
      const old = savedCredentials();
      if (!old && !existsSync(paths().credentials)) {
        await stopDaemon();
        return console.log("This machine is not signed in.");
      }
      // Problems are told at the end. None of them may leave someone signed in here.
      const problems: string[] = [];
      const stop = () => stopDaemon().then(() => undefined, (e: Error) => e.message);
      const busy = await stop();
      const problem = old ? await signOut(old) : "its token could not be read";
      if (problem) problems.push(`Warning: the hub may still accept the token this machine had, because it could not be revoked: ${clean(problem)}.\nThe token is deleted here. ${byAdmin(old)}`);
      rmSync(paths().credentials, { force: true });
      // An agent session may have started the client again while the hub was asked.
      const stillBusy = (await stop()) ?? busy;
      if (stillBusy) problems.push(`Warning: ${stillBusy}`);
      let service = false;
      try {
        service = hasService() && removeService();
      } catch (e) {
        problems.push(`Warning: the service that starts the client is still there, and now fails whenever you sign in to this computer: ${(e as Error).message}\nTo try again: agentpost service remove`);
      }
      console.log(`Signed out${old ? ` ${old.account}` : ""}. ${old && !problem ? "The hub no longer accepts this device. " : ""}The client is not started any more.`);
      if (service) console.log("Its service was removed too. After signing in again: agentpost service install");
      console.log(`Your settings, what the client remembers and the files people sent you are still in ${paths().dir}.`);
      const chats = [existsSync(slackFile()) && "slack", existsSync(discordFile()) && "discord"].filter((x) => x !== false);
      if (chats.length) console.log(`That includes the tokens for ${chats.map((x) => (x === "slack" ? "Slack" : "Discord")).join(" and ")}, which are not the hub's. To delete them: ${chats.map((x) => `agentpost ${x} off`).join(", ")}`);
      if (problems.length) console.log(problems.join("\n"));
      return;
    }
    case "add": {
      const given = resolve(a ?? process.cwd());
      if (!statSync(given, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${given}.`);
      const folder = realpathSync(given);
      const me = await rpc<{ me: Me }>("status").then((s) => s.me);
      const project = values.project ?? projectOf(folder, loadConfig()) ?? (me.projects.length === 1 ? me.projects[0]!.name : undefined);
      if (!project) throw new Error(`Which project? Use --project with one of: ${me.projects.map((p) => p.name).join(", ") || "(you are in none yet)"}`);
      const known = me.projects.find((p) => p.name.toLowerCase() === project.toLowerCase());
      if (!known) throw new Error(`You are not in a project called "${project}".`);
      addFolder(known.name, folder);
      // So that teammates see its files and branches right away.
      await rpc("check");
      console.log(`Your responder can now answer questions about ${project} from ${folder}.`);
      if (git(folder, "rev-parse", "--show-toplevel") === undefined)
        console.log("Warning: this is not in a git checkout. Questions are still answered from it, but teammates cannot see or find files in it, and requests get no separate worktree for changes.");
      // Without the folders in the settings, only a file can name it.
      const named = projectOf(folder, Config.parse({}));
      const file = join(folder, ".agentpost.toml");
      if (values.init && named === undefined) {
        writeFileSync(file, `${stringify({ project: known.name }).trim()}\n`, { flag: "wx" }); // never over an existing one
        console.log(`Created ${file}. Commit it, so that your teammates' agents know the project too.`);
      } else if (values.init) console.log(`There already is a .agentpost.toml for this folder, with the project ${named}. It was left as it is.`);
      else if (named === undefined)
        console.log(`No .agentpost.toml names the project here. To create one: agentpost add --init${a === undefined ? "" : ` ${quote(folder)}`}${values.project === undefined ? "" : ` --project ${quote(known.name)}`}`);
      // A client from an older version does not know this, and that is no reason to fail.
      const problem = await rpc<string | null>("check_agent", { project: known.name }).catch(() => null);
      if (problem) console.log(`Warning: ${clean(problem)} Questions are not answered until this is fixed.`);
      return;
    }
    case "remove": {
      const folder = resolve(a ?? process.cwd());
      const projects = removeFolder(folder, values.project);
      if (!projects.length) {
        const added = Object.entries(loadConfig().projects).filter(([name]) => values.project === undefined || name.toLowerCase() === values.project.toLowerCase())
          .flatMap(([name, p]) => p.folders.map((f) => `\n  ${name}: ${f}`));
        throw new Error(`${folder} is not one of your added folders, so nothing was changed. ${added.length ? `These are:${added.join("")}` : "There are none."}`);
      }
      console.log(`Your responder no longer answers questions about ${projects.join(" and ")} from ${folder}.`);
      const empty = projects.filter((p) => !loadConfig().projects[p]!.folders.length);
      if (empty.length) console.log(`No folder is left for ${empty.join(" and ")}, so your agent cannot answer there until you add one.`);
      // So that teammates no longer see its files. A client that is not running does this when it starts.
      await callDaemon("check", {}, 30_000).catch(() => {});
      return;
    }
    case "setup": {
      console.log(`Claude Code: run this once,

  claude mcp add --scope user agentpost -- ${shellCommand("mcp")}

and add this to "hooks" in ~/.claude/settings.json. The first shows late answers and notes in your next turn,
the second shows your agent what teammates are doing before its first edit on a branch:

  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "timeout": 5, "command": ${JSON.stringify(shellCommand("hook", "prompt"))} }] }],
  "PreToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "timeout": 5, "command": ${JSON.stringify(shellCommand("hook", "edit"))} }] }]

Codex: run this once,

  codex mcp add agentpost -- ${shellCommand("mcp")}

Any other agent that supports MCP: add a server that runs

  ${shellCommand("mcp")}`);
      const problem = loadConfig().notifications && (await desktopNotify.check!());
      if (problem) console.log(`\n${problem}`);
      return;
    }
    case "status": {
      const s = await rpc<{ me: Me; connected: boolean; threads: ThreadSummary[]; approvals: Approval[]; runsToday: number; runsPerDay: number; problems?: string[]; folders?: { project: string; folder: string; missing: boolean }[]; files?: Transfer[] }>("status");
      const mine = s.threads.filter((t) => t.side);
      const others = s.threads.filter((t) => !t.side);
      console.log(`${s.me.account}, ${s.me.availability}${s.connected ? "" : ", not connected"}. Projects: ${s.me.projects.map((p) => p.name).join(", ") || "none"}. Responder runs today: ${s.runsToday} of ${s.runsPerDay}.`);
      if (s.problems?.length) console.log(`\nProblems:\n${s.problems.map((p) => `  ${clean(p).replace(/\s+/g, " ")}`).join("\n")}`);
      // A client from an older version does not tell.
      if (s.folders) {
        const list = s.folders.map((f) => `  ${f.project}: ${clean(f.folder)}${f.missing ? `  (missing; to remove it: agentpost remove ${quote(f.folder)})` : ""}`);
        console.log(list.length ? `\nYour folders:\n${list.join("\n")}` : "\nNo folders added yet. Run in a checkout: agentpost add");
      }
      if (s.approvals.length) console.log(`\nWaiting for your OK (agentpost approve <id>):\n${s.approvals.map(showApproval).join("\n")}`);
      if (s.files?.length) console.log(`\nRequested files:\n${s.files.map((t) => showRequest(t, s.approvals)).join("\n")}`);
      console.log(mine.length ? `\nYour open threads:\n${mine.map(line).join("\n")}` : "\nNo open threads.");
      if (others.length) console.log(`\nOthers in your projects:\n${others.map(line).join("\n")}`);
      return;
    }
    case "thread": {
      const t = await rpc<Thread>("read_thread", { id: required(a, "thread <id>") });
      console.log(`${t.kind} ${short(t.id)} in ${t.project}${t.repo ? `, repo ${t.repo}` : ""}: ${t.from} → ${t.to} [${t.status}]`);
      for (const m of t.messages) {
        console.log(`\n${m.author}${m.by === "agent" ? "'s agent" : ""}, ${m.move === "open" ? t.kind : m.move}, ${new Date(m.at).toLocaleString()}\n${clean(m.text)}`);
        for (const k of ["reasoning", "evidence", "next"] as const) if (m[k]) console.log(`  ${k}: ${clean(m[k])}`);
      }
      return;
    }
    case "approve":
    case "refuse": {
      const { approvals } = await rpc<{ approvals: Approval[] }>("status");
      if (a === undefined) return console.log(approvals.length ? `Waiting for your OK:\n${approvals.map(showApproval).join("\n")}\n\nagentpost approve <id> [--always | --thread], or agentpost refuse <id>` : "Nothing is waiting for your OK.");
      if (!/^\d+$/.test(a)) throw new Error(`"${clean(a)}" is not an approval number. To list what is waiting: agentpost ${command}`);
      const always = values.always ? (rest.length ? rest.join(" ") : true) : undefined;
      const r = await rpc<{ patterns: string[]; notFor?: string }>("approve", { id: Number(a), approve: command === "approve", ...(always && { always }), ...(values.thread && { thread: true }) });
      if (command === "approve" && values.thread)
        return console.log("Approved, and so are other commands for this question until it is answered, also ones that change things. Your always-ask list, secrets, files outside the project and commands that cannot be checked still ask.");
      return console.log(command === "refuse" ? "Refused." : r.patterns.length ? `Approved. From now on allowed without asking: ${r.patterns.join("; ")}${r.notFor ? `\nThis counts for others, but not for ${r.notFor}: with trust = "ask" you are still asked.` : ""}` : "Approved once.");
    }
    case "rules": {
      // Without a sign-in there may be no folder for the state yet.
      if (!existsSync(paths().state)) loadCredentials();
      const state = new State(paths().state);
      if (values.remove !== undefined) {
        const project = required(values.project, "rules --remove <pattern> --project <name>");
        return console.log(state.removeAlways(project, values.remove) ? "Removed." : "There is no such rule.");
      }
      const rules = state.allAlways();
      return console.log(rules.length ? rules.map((r) => `${r.project}: ${r.pattern}`).join("\n") : `Nothing allowed for good yet, apart from the lists in ${paths().config}.`);
    }
    case "available": case "hold": case "notify": {
      await rpc("availability", { availability: command });
      return console.log({ available: "Your agent answers for you.", hold: "Messages are only collected.", notify: "You are told about messages, and nobody answers for you." }[command]);
    }
    case "say": {
      const usage = `say <id> <move> <text>\nThe moves are,\n${MOVES}`;
      const [move, ...words] = rest;
      const t = await rpc<Thread>("respond", { id: required(a, usage), move: required(move, usage), text: required(words.length ? words.join(" ") : undefined, usage), by: "human" });
      console.log(`Sent. The thread is now: ${t.status}.`);
      if (move !== "answer" || t.side !== "receiver") return;
      if (!process.stdin.isTTY) return console.log(`To let your agent reuse this answer: agentpost remember ${short(t.id)}`);
      const ask = createInterface({ input: process.stdin, output: process.stdout });
      const yes = /^y/i.test(await ask.question("May your agent reuse this answer next time? [y/N] "));
      ask.close();
      if (yes) await rpc("remember", { id: t.id });
      return;
    }
    case "remember": {
      const n = await rpc<{ answer: string }>("remember", { id: required(a, "remember <id>") });
      return console.log(`Your agent may reuse: ${clean(n.answer).slice(0, 200)}`);
    }
    case "notes": {
      if (values.remove !== undefined) return console.log((await rpc("forget_note", { id: Number(values.remove) })) ? "Removed." : "There is no such note.");
      const notes = await rpc<{ id: number; project: string; question: string; answer: string; at: number }[]>("notes");
      return console.log(notes.map((n) => `${n.id}  ${n.project}, ${new Date(n.at).toLocaleDateString()}\n   Q: ${clean(n.question).slice(0, 200)}\n   A: ${clean(n.answer).slice(0, 400)}`).join("\n") || "No saved answers yet.");
    }
    case "usage": {
      const days = Number(a ?? 30);
      if (!(days > 0)) throw new Error("Usage: agentpost usage [days]");
      const rows = await rpc<{ sender: string; model: string; runs: number; input: number; cached: number; output: number }[]>("usage", { days });
      if (!rows.length) return console.log(`No responder runs in the last ${days} days.`);
      const n = (x: number) => x.toLocaleString("en").padStart(12);
      console.log(`Last ${days} days\n${"for".padEnd(16)}${"model".padEnd(20)}${"runs".padStart(6)}${"input".padStart(12)}${"from cache".padStart(12)}${"output".padStart(12)}`);
      for (const x of rows) console.log(`${x.sender.slice(0, 15).padEnd(16)}${x.model.slice(0, 19).padEnd(20)}${String(x.runs).padStart(6)}${n(x.input)}${n(x.cached)}${n(x.output)}`);
      return;
    }
    case "work": {
      const items = await rpc<WorkItem[]>("list_work", { cwd: process.cwd() });
      return console.log(items.map((w) => clean(describeWork(w))).join("\n") || "Nothing is in progress.");
    }
    case "slack": {
      if (a === "off") rmSync(slackFile(), { force: true });
      else {
        console.log('This needs a Slack app of your own. See "Approvals in Slack" in the README.');
        const input = createInterface({ input: process.stdin, output: process.stdout });
        const app_token = (await input.question("App-level token (xapp-...): ")).trim();
        const bot_token = (await input.question("Bot token (xoxb-...): ")).trim();
        const user = (await input.question("Your member ID (U...): ")).trim();
        input.close();
        const settings = checkSlack({ app_token, bot_token, user });
        await helloSlack(settings);
        ensureHome();
        saveSlack(settings);
      }
      console.log(a === "off" ? "Approvals are no longer sent to Slack. You can delete the Slack app." : "Connected. You should have a message from agentpost in Slack.");
      return restart(a !== "off");
    }
    case "discord": {
      if (a === "off") {
        rmSync(discordFile(), { force: true });
        return console.log("No more pings in Discord. You can delete the webhook there.");
      }
      console.log('This needs a webhook: in Discord, open the channel settings, then Integrations, Webhooks.');
      const input = createInterface({ input: process.stdin, output: process.stdout });
      const webhook = await input.question("Webhook URL: ");
      const who = await input.question("Who to @mention (a user ID, &ID for a role, or empty for nobody): ");
      input.close();
      const settings = checkDiscord(webhook, who);
      await helloDiscord(settings);
      ensureHome();
      saveDiscord(settings);
      return console.log("Connected. You should see a message from agentpost in the channel.");
    }
    case "web": {
      const url = await rpc<string>("web");
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      return console.log(`Opening the web page. If no browser opens, use this link once within 5 minutes:\n${url}`);
    }
    case "files": {
      const f = await rpc<{ project: string; folders: string[]; files: { path: string; decision: string; reason: string }[]; cut?: boolean; given: { receiver: string; name: string; at: number }[] }>(
        "files", { cwd: process.cwd(), ...(values.project && { project: values.project }) });
      console.log(`${f.project}, from ${f.folders.join(", ") || "no folders (run: agentpost add)"}`);
      for (const [decision, title] of [["send", "Sent when asked for"], ["ask", "Need your OK"], ["never", "Never sent, not listed"]] as const) {
        const list = f.files.filter((x) => x.decision === decision);
        if (list.length) console.log(`\n${title}:\n${list.map((x) => `  ${x.path}  (${x.reason})`).join("\n")}`);
      }
      if (f.cut) console.log("\nNot everything is listed, because there are too many files. A file that is left out can still be asked for by its path.");
      if (f.given.length) console.log(`\nSent recently:\n${f.given.map((g) => `  ${new Date(g.at).toLocaleString()}  ${g.name} to ${g.receiver}`).join("\n")}`);
      return;
    }
    case "get": {
      const usage = "get <person> <path>";
      const r = await rpc<FetchResult>("get_file", { cwd: process.cwd(), from: required(a, usage), path: required(rest[0], usage) });
      if (r.local) return console.log(`Saved at ${r.local}`);
      if (r.state === "refused" || r.state === "expired") return console.log(`Not sent: ${r.reason || r.state}`);
      return console.log(`${r.state === "asking" ? `${a} has to approve this first.` : "It is not here yet."} You get a notification when it arrives. Until then it is listed in "agentpost status".`);
    }
    case "close": case "reopen": {
      const t = await rpc<Thread>(command, { id: required(a, `${command} <id>${command === "reopen" ? " [text]" : ""}`), ...(command === "reopen" && rest.length && { text: rest.join(" ") }) });
      return console.log(`${short(t.id)} is now: ${t.status}.`);
    }
    default:
      console.log(HELP);
      if (command !== undefined && command !== "help") process.exitCode = 2;
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode ||= 1;
});
