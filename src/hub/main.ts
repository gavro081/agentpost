#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { Admin } from "./admin.ts";
import { buildServer } from "./server.ts";
import { Store } from "./store.ts";

const HELP = `agentpost-hub <command>

  serve                                start the hub
  project-create <project>
  account-create <account>             prints a one-time invite code
  invite <account>                     a new invite code, for another device
  member-add <project> <account> [--admin]
  member-remove <project> <account>
  revoke <account> [device]            sign out one device, or all of them
  list                                 projects, members and devices

Settings: AGENTPOST_DB (default ./data/hub.sqlite), PORT (8787), HOST (127.0.0.1)`;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { admin: { type: "boolean", default: false } } });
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
const showInvite = (account: string, code: string) =>
  console.log(`Invite code for ${account} (works once, for 7 days):\n\n  ${code}\n`);

try {
  switch (command) {
    case "serve": {
      const app = buildServer(open());
      const address = await app.listen({ port: Number(process.env.PORT ?? 8787), host: process.env.HOST ?? "127.0.0.1" });
      console.log(`agentpost hub listening on ${address}`);
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => app.close().then(() => process.exit(0)));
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
      new Admin(open()).addMember(project!, account!, values.admin ? "admin" : "member");
      console.log(`${account} is now ${values.admin ? "an admin" : "a member"} of ${project}.`);
      break;
    }
    case "member-remove": {
      const [project, account] = need(a, b);
      new Admin(open()).removeMember(project!, account!);
      console.log(`Removed ${account} from ${project}.`);
      break;
    }
    case "revoke": {
      const [account] = need(a);
      console.log(`Signed out ${new Admin(open()).revoke(account!, b)} device(s) of ${account}.`);
      break;
    }
    case "list": {
      const { projects, accounts } = new Admin(open()).list();
      for (const p of projects) console.log(`project ${p.name}: ${p.members.map((m) => (m.role === "admin" ? `${m.name} (admin)` : m.name)).join(", ") || "no members"}`);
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
