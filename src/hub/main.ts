#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { badArgs, version } from "../shared/program.ts";
import { Admin } from "./admin.ts";
import { GitSync, parseRepo, parseTokens } from "./git-host.ts";
import { buildServer } from "./server.ts";
import { Hub } from "./service.ts";
import { Store } from "./store.ts";

const HELP = `agentpost-hub <command>

  serve                                start the hub
  project-create <project>
  account-create <account>             prints a one-time invite code
  invite <account>                     a new invite code, for another device
  member-add <project> <account> [--admin | --member]
                                       --admin or --member changes the role of someone already in it
  member-remove <project> <account>
  repo-add <project> <web address> [--kind gitlab|github]
                                       show its merge requests on the work board
  repo-remove <project> <repo>
  revoke <account> [device]            sign out one device, or all of them
  list                                 projects, members and devices

Settings: AGENTPOST_DB (default ./data/hub.sqlite), PORT (8787), HOST (127.0.0.1),
AGENTPOST_GIT_TOKENS (gitlab.example.com=token github.com=token)`;

const parse = () => {
  try {
    return parseArgs({ allowPositionals: true, options: {
      admin: { type: "boolean", default: false }, member: { type: "boolean", default: false }, kind: { type: "string" },
      help: { type: "boolean", short: "h", default: false }, version: { type: "boolean", default: false },
    } });
  } catch (e) {
    console.error(badArgs(e, "agentpost-hub").message);
    process.exit(1);
  }
};
const { positionals, values } = parse();
const [command, a, b] = positionals;
const need = (...args: (string | undefined)[]) => {
  if (args.some((x) => x === undefined)) {
    console.error(HELP);
    process.exit(2);
  }
  return args as string[];
};

const open = () => {
  const path = process.env.AGENTPOST_DB ?? "./data/hub.sqlite";
  mkdirSync(dirname(path), { recursive: true });
  return new Store(path);
};
const tokens = () => parseTokens(process.env.AGENTPOST_GIT_TOKENS ?? "");
const showInvite = (account: string, code: string) =>
  console.log(`Invite code for ${account} (works once, for 7 days):\n\n  ${code}\n`);

if (values.help || values.version) {
  console.log(values.help ? HELP : version());
  process.exit(0);
}

try {
  switch (command) {
    case "serve": {
      const store = open();
      const app = buildServer(store);
      let stopSync: () => Promise<void>, address: string;
      try {
        const sync = new GitSync(store, new Hub(store), { tokens: tokens(), log: (line) => console.log(line) });
        address = await app.listen({ port: Number(process.env.PORT ?? 8787), host: process.env.HOST ?? "127.0.0.1" });
        stopSync = sync.start();
      } catch (e) {
        await app.close();
        store.close();
        throw e;
      }
      let stopping: Promise<void> | undefined;
      const stop = () => (stopping ??= stopSync()
        .catch((e) => console.error((e as Error).message))
        .then(() => app.close())
        .then(() => store.close())
        .then(() => process.exit(0), (e) => {
          console.error((e as Error).message);
          process.exit(1);
        }));
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
      // Said last: whoever waits for this line may stop the hub at once.
      console.log(`agentpost hub listening on ${address}`);
      break;
    }
    case "project-create": {
      const [project] = need(a);
      new Admin(open()).createProject(project!);
      console.log(`Created project ${project}.`);
      break;
    }
    case "account-create": {
      const [account] = need(a);
      showInvite(account!, new Admin(open()).createAccount(account!));
      break;
    }
    case "invite": {
      const [account] = need(a);
      showInvite(account!, new Admin(open()).invite(account!));
      break;
    }
    case "member-add": {
      const [project, account] = need(a, b);
      if (values.admin && values.member) throw new Error("Use --admin or --member, not both.");
      const role = values.admin ? "admin" : values.member ? "member" : undefined;
      const before = new Admin(open()).addMember(project!, account!, role);
      const titled = (r: string) => (r === "admin" ? "an admin" : "a member");
      if (before === undefined || (role && role !== before)) console.log(`${account} is now ${titled(role ?? "member")} of ${project}.`);
      else console.log(`${account} is already ${titled(before)} of ${project}. Nothing changed.${role ? "" : ` To change the role, use ${before === "admin" ? "--member" : "--admin"}.`}`);
      break;
    }
    case "member-remove": {
      const [project, account] = need(a, b);
      new Admin(open()).removeMember(project!, account!);
      console.log(`Removed ${account} from ${project}.`);
      break;
    }
    case "repo-add": {
      const [project, address] = need(a, b);
      const repo = parseRepo(address!, values.kind);
      const store = open();
      await new GitSync(store, new Hub(store), { tokens: tokens() }).check(repo);
      console.log(`Added ${new Admin(store).addRepo(project!, repo)} to ${project}. Its merge requests appear on the board within a minute.`);
      break;
    }
    case "repo-remove": {
      const [project, name] = need(a, b);
      new Admin(open()).removeRepo(project!, name!);
      console.log(`Removed ${name} from ${project}.`);
      break;
    }
    case "revoke": {
      const [account] = need(a);
      console.log(`Signed out ${new Admin(open()).revoke(account!, b)} device(s) of ${account}.`);
      break;
    }
    case "list": {
      const { projects, accounts } = new Admin(open()).list();
      for (const p of projects) {
        console.log(`project ${p.name}: ${p.members.map((m) => (m.role === "admin" ? `${m.name} (admin)` : m.name)).join(", ") || "no members"}`);
        for (const r of p.repos) console.log(`  repo ${r.address}${r.problem ? `: ${r.problem}` : ""}`);
      }
      for (const x of accounts) console.log(`account ${x.name}: ${x.devices.join(", ") || "no devices"}`);
      break;
    }
    default:
      console.log(HELP);
      process.exitCode = command === undefined || command === "help" ? 0 : 2;
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
