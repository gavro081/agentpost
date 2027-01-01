// When the client runs: real processes with a temporary home, a stand-in for Slack, and never the real systemd.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveCredentials } from "../src/client/config.ts";
import { callDaemon, serveLocal } from "../src/client/local.ts";
import { cliCommand } from "../src/client/self.ts";
import { plistText, unitText } from "../src/client/service.ts";
import { saveDiscord } from "../src/client/discord.ts";
import { saveSlack } from "../src/client/slack.ts";
import { State } from "../src/client/state.ts";
import { admin, root, url, useHub } from "./support.ts";

useHub();

const unit = () => join(root, "config", "systemd", "user", "agentpost.service");
let env: NodeJS.ProcessEnv;
/** Runs a command, and types one answer for each question it asks. */
const cli = (args: string[], answers: string[] = []) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const [command, ...rest] = cliCommand(...args);
  const child = spawn(command!, rest, { env, cwd: root });
  let out = "", err = "";
  child.stdout.on("data", (d) => {
    out += d;
    if (/: $/.test(String(d)) && answers.length) child.stdin.write(`${answers.shift()}\n`);
  });
  child.stderr.on("data", (d) => (err += d));
  child.on("close", (code) => resolve({ code, out, err }));
});
const running = () => callDaemon("ping", {}, 2000).then(() => true, () => false);
const signIn = () => saveCredentials({ hub: url, account: "ana", token: admin.login(admin.invite("ana"), "laptop").token });
const slack = { user: "U123", app_token: "xapp-1", bot_token: "xoxb-1" };

beforeEach(() => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  // Nothing may reach the real Slack, from the command or from the client it starts.
  const preload = join(root, "slack.mjs");
  writeFileSync(preload, `const real = fetch;
globalThis.fetch = async (u, o) => String(u).startsWith("https://slack.com/") ? Response.json({ ok: true, url: "ws://127.0.0.1:1", channel: "D1", ts: "1" }) : real(u, o);\n`);
  // Starts the client the way systemd would: with nothing but what the unit says.
  writeFileSync(join(bin, "systemctl"), `#!/bin/bash
echo "$*" >> '${root}/systemctl.log'
[ "$2" = restart ] || exit 0
value() { sed -n "s/^$1=//p" '${unit()}' | tr '\\n' ' '; }
eval "env -i HOME='${root}' $(value Environment) $(value ExecStart) >> '${root}/service.log' 2>&1 &"
`, { mode: 0o755 });
  env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--import ${preload}` };
});
afterEach(async () => void (await cli(["stop"])));

it("setting up Slack starts the client, and ending it starts it again", async () => {
  signIn();
  const r = await cli(["slack"], [slack.app_token, slack.bot_token, slack.user]);
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(r.out).toContain("Connected.");
  expect(await running()).toBe(true);
  expect(await cli(["slack", "off"])).toMatchObject({ code: 0, err: "" });
  expect(await running()).toBe(true);
  expect(readFileSync(join(root, "home", "daemon.log"), "utf8").match(/agentpost client for ana/g)).toHaveLength(2);
}, 30_000);
it("signing in again restarts a running client, and does not start one that was stopped", async () => {
  signIn();
  expect((await cli(["status"])).code).toBe(0);
  expect((await cli(["login", url, admin.invite("ben")])).out).toContain("Signed in as ben");
  expect(await running()).toBe(true);
  expect((await cli(["status"])).out).toMatch(/^ben,/);
  expect((await cli(["stop"])).out).toBe("Stopped.\n");
  expect((await cli(["login", url, admin.invite("ana")])).code).toBe(0);
  expect((await cli(["slack", "off"])).code).toBe(0);
  expect(await running()).toBe(false);
}, 30_000);
const devices = (name: string) => admin.list().accounts.find((x) => x.name === name)!.devices;
const credentials = () => join(root, "home", "credentials.json");
it("signing in again replaces this machine's device, and no other one with its name", async () => {
  await cli(["login", url, admin.invite("ana")]);
  const [name] = devices("ana");
  admin.login(admin.invite("ana"), name!); // another machine
  const old = readFileSync(credentials(), "utf8");
  expect((await cli(["login", url, "wrong"])).code).toBe(1);
  expect(readFileSync(credentials(), "utf8")).toBe(old);
  expect(await cli(["login", url, admin.invite("ana")])).toMatchObject({ code: 0, err: "", out: expect.not.stringContaining("Warning") });
  expect(devices("ana")).toEqual([name, name]);
  expect((await cli(["login", url, admin.invite("ben")])).out).not.toContain("Warning");
  expect([devices("ana"), devices("ben")]).toEqual([[name], [name]]);
  expect((await cli(["status"])).out).toMatch(/^ben,/);
}, 30_000);
it("signs in and out with a hub that cannot revoke, and says so", async () => {
  const old = createServer((req, res) => {
    res.statusCode = req.url === "/login" ? 200 : 404;
    res.end(JSON.stringify(req.url === "/login" ? { token: "t", account: "ana" } : { message: "Route not found", error: "Not Found", statusCode: 404 }));
  });
  await new Promise<void>((r) => old.listen(0, "127.0.0.1", r));
  const address = `http://127.0.0.1:${(old.address() as AddressInfo).port}`;
  try {
    expect((await cli(["login", address, "x"])).out).not.toContain("Warning");
    const again = await cli(["login", address, "x"]);
    expect(again).toMatchObject({ code: 0, err: "" });
    expect(again.out).toMatch(/still be valid: the hub has an older version.*\n.*agentpost-hub revoke ana .*sign in again/);
    expect((await cli(["logout"])).out).toMatch(/could not be revoked: the hub has an older version/);
    expect(existsSync(credentials())).toBe(false);
    await cli(["login", address, "x"]);
  } finally {
    old.close();
  }
  const r = await cli(["logout"]);
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(r.out).toMatch(/^Signed out ana\. The client/);
  expect(r.out).toMatch(/still accept the token.*could not be reached/);
  expect(existsSync(credentials())).toBe(false);
}, 30_000);
it("logout ends the device and the client, and keeps the rest", async () => {
  signIn();
  saveDiscord({ webhook: "https://discord.com/api/webhooks/1/x" });
  expect((await cli(["status"])).code).toBe(0);
  const r = await cli(["logout"]);
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(r.out).toContain("The hub no longer accepts this device.");
  expect(r.out).toContain(`still in ${join(root, "home")}.`);
  expect(r.out).toMatch(/tokens for Discord.*agentpost discord off/);
  expect(r.out).not.toContain("Warning");
  expect([devices("ana"), await running(), existsSync(credentials())]).toEqual([[], false, false]);
  expect(["state.sqlite", "discord.json"].every((f) => existsSync(join(root, "home", f)))).toBe(true);
  expect((await cli(["status"])).err).toMatch(/Not signed in/);
  expect((await cli(["logout"])).out).toBe("This machine is not signed in.\n");
  writeFileSync(credentials(), "{");
  expect((await cli(["logout"])).out).toMatch(/could not be read/);
  expect(existsSync(credentials())).toBe(false);
}, 30_000);
it("adds, lists and removes folders", async () => {
  signIn();
  const [repo, plain] = [join(root, "my repo"), join(root, "plain")];
  for (const d of [repo, plain]) mkdirSync(d);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const file = join(repo, ".agentpost.toml");
  expect(await cli(["add", join(root, "none")])).toMatchObject({ code: 1, err: `There is no folder ${join(root, "none")}.\n` });
  const first = await cli(["add", repo]);
  expect(first.out).toContain(`To create one: agentpost add --init '${repo}'\n`);
  expect(first.out).not.toContain("not in a git checkout");
  expect(existsSync(file)).toBe(false);
  const config = readFileSync(join(root, "home", "config.toml"), "utf8");
  expect((await cli(["add", repo, "--init"])).out).toContain(`Created ${file}`);
  expect(readFileSync(file, "utf8")).toBe('project = "shop"\n');
  expect(readFileSync(join(root, "home", "config.toml"), "utf8")).toBe(config);
  writeFileSync(file, 'project = "shop" # mine\n');
  expect((await cli(["add", repo, "--init"])).out).toContain("left as it is");
  expect(readFileSync(file, "utf8")).toContain("# mine");
  expect((await cli(["add", repo])).out).not.toContain("--init");
  expect((await cli(["add", plain])).out).toContain("Warning: this is not in a git checkout");
  rmSync(plain, { recursive: true });
  const list = (await cli(["status"])).out;
  expect(list).toContain(`Your folders:\n  shop: ${repo}\n  shop: ${plain}  (missing; to remove it: agentpost remove ${plain})\n`);
  expect(await cli(["remove", plain])).toMatchObject({ code: 0, err: "", out: `Your responder no longer answers questions about shop from ${plain}.\n` });
  const again = await cli(["remove", plain]);
  expect(again).toMatchObject({ code: 1, err: expect.stringContaining(`nothing was changed. These are:\n  shop: ${repo}\n`) });
  expect((await cli(["remove", repo])).out).toContain("No folder is left for shop");
  expect((await cli(["status"])).out).toContain("No folders added yet");
}, 30_000);
it("says that the settings are saved when the client does not start", async () => {
  const r = await cli(["slack"], [slack.app_token, slack.bot_token, slack.user]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("Connected.");
  expect(r.err).toMatch(/settings are saved, but the client could not be started again: Not signed in/);
  expect(existsSync(join(root, "home", "slack.json"))).toBe(true);
}, 30_000);
it("a second client ends at once and without an error, also with Slack", async () => {
  signIn();
  saveSlack(slack);
  expect((await cli(["status"])).code).toBe(0);
  expect(await cli(["start"])).toMatchObject({ code: 0, err: "The agentpost client is already running.\n" });
  expect(await running()).toBe(true);
}, 30_000);
it("only one of several clients that start at once after a crash stays, and the system frees its place", async () => {
  signIn();
  const [command, ...args] = cliCommand("start");
  for (let round = 0; round < 4; round++) {
    // From the second round on, the killed one has left its socket and its lock file behind.
    expect(existsSync(join(root, "home", "daemon.sock"))).toBe(round > 0);
    const ended: object[] = [];
    const clients = Array.from({ length: 6 }, () => {
      const child = spawn(command!, args, { env, cwd: root, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      return { child, end: new Promise<void>((r) => child.on("close", (code) => r(void ended.push({ code, err })))) };
    });
    try {
      await vi.waitFor(() => expect(ended).toHaveLength(5), { timeout: 10_000 });
      expect(ended).toEqual(Array(5).fill({ code: 0, err: "The agentpost client is already running.\n" }));
      expect(await running()).toBe(true);
    } finally {
      for (const c of clients) c.child.kill("SIGKILL");
      await Promise.all(clients.map((c) => c.end));
    }
  }
}, 50_000);
it("leaves a client from before the lock alone, and does not touch its state", async () => {
  signIn();
  const old = await serveLocal(async () => null);
  try {
    expect(await cli(["start"])).toMatchObject({ code: 0, err: "The agentpost client is already running.\n" });
    expect(existsSync(join(root, "home", "state.sqlite"))).toBe(false);
  } finally {
    old.close();
  }
}, 30_000);
it("leaves the state as it was when an update of it fails", () => {
  const file = join(root, "state.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE notes (mine TEXT)"); // in the way of the third step
  expect(() => new State(file)).toThrow("notes already exists");
  expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([{ name: "notes" }]);
  db.close();
});
it("shows a mistake in the settings at once, and does not start the client", async () => {
  signIn();
  const file = join(root, "home", "config.toml");
  writeFileSync(file, '[projects.shop]\nfolders = []\n\n[projects.shop]\ncan_help_with = ["staging"]\n');
  const r = await cli(["status"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain(`${file} is not valid TOML`);
  expect(r.err).toMatch(/^4: +\[projects\.shop\]/m);
  expect(existsSync(join(root, "home", "daemon.log"))).toBe(false);
  writeFileSync(file, "runs_per_day = 1\n");
  expect((await cli(["status"])).code).toBe(0);
}, 30_000);

it.runIf(process.platform === "linux")("the service takes over from a running client, and stays stopped after a stop", async () => {
  signIn();
  expect((await cli(["status"])).code).toBe(0);
  const r = await cli(["service", "install"]);
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(await running()).toBe(true);
  // The one that runs now was started by the service, with the recorded home folder.
  expect(readFileSync(join(root, "service.log"), "utf8")).toContain("agentpost client for ana");
  expect(readFileSync(unit(), "utf8")).toContain(`Environment="PATH=${env.PATH}"`);
  expect(readFileSync(unit(), "utf8")).not.toContain(JSON.parse(readFileSync(join(root, "home", "credentials.json"), "utf8")).token);
  const called = () => readFileSync(join(root, "systemctl.log"), "utf8").trim().split("\n").map((l) => l.replace("--user ", ""));
  expect(called().slice(1)).toEqual(["daemon-reload", "enable agentpost.service", "reset-failed agentpost.service", "restart agentpost.service"]);
  expect((await cli(["service", "remove"])).out).toContain("no longer starts");
  expect(called().slice(-2)).toEqual(["disable agentpost.service", "daemon-reload"]);
  expect(existsSync(unit())).toBe(false);
  expect(await running()).toBe(true);
  expect((await cli(["service", "remove"])).out).toContain("no service");
  expect((await cli(["stop"])).code).toBe(0);
  expect(await running()).toBe(false);
}, 30_000);
it.runIf(process.platform === "linux")("logout removes the service, but not one of another home folder", async () => {
  signIn();
  expect((await cli(["service", "install"])).code).toBe(0);
  const text = readFileSync(unit(), "utf8");
  writeFileSync(unit(), text.replaceAll(join(root, "home"), join(root, "other")));
  expect((await cli(["logout"])).out).not.toContain("service");
  expect(existsSync(unit())).toBe(true);
  writeFileSync(unit(), text);
  signIn();
  expect((await cli(["logout"])).out).toContain("Its service was removed too.");
  expect(existsSync(unit())).toBe(false);
  writeFileSync(unit(), text);
  signIn();
  writeFileSync(join(root, "bin", "systemctl"), "#!/bin/sh\necho 'no bus' >&2\nexit 1\n");
  expect((await cli(["logout"])).out).toMatch(/now fails whenever you sign in.*no bus\n.*agentpost service remove/);
  expect([existsSync(credentials()), await running()]).toEqual([false, false]);
}, 30_000);
it.runIf(process.platform === "linux")("installs nothing where systemd does not answer", async () => {
  signIn();
  writeFileSync(join(root, "bin", "systemctl"), "#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n");
  expect(await cli(["service", "install"])).toMatchObject({ code: 1, err: expect.stringMatching(/Nothing was installed.*Failed to connect to bus/) });
  env = { ...env, PATH: join(root, "empty") };
  expect(await cli(["service", "install"])).toMatchObject({ code: 1, err: expect.stringMatching(/Nothing was installed.*systemctl was not found/) });
  expect(existsSync(unit())).toBe(false);
}, 30_000);

const odd = { command: ["/opt/my node/100%/$x/node", "/a b/$HOME/50%/\"q\"\\cli.js", "start"], env: { PATH: '/usr/bin:/a b/100%/$x/"q"' }, log: "/h %/daemon.log" };
it("escapes paths in the unit, and restarts only after failures", () => {
  const text = unitText(odd);
  expect(text).toContain(String.raw`ExecStart="/opt/my node/100%%/$x/node" "/a b/$$HOME/50%%/\"q\"\\cli.js" "start"` + "\n");
  expect(text).toContain(String.raw`Environment="PATH=/usr/bin:/a b/100%%/$x/\"q\""` + "\n");
  expect(text).toContain("StandardOutput=append:/h %%/daemon.log\n");
  expect(text).toContain("Restart=on-failure\n");
});
it("escapes paths in the launchd file, and restarts only after failures", () => {
  const text = plistText({ ...odd, command: ["/a & b/<node>", "start"] });
  expect(text).toContain("<array><string>/a &amp; b/&lt;node&gt;</string><string>start</string></array>");
  expect(text).toContain("<key>SuccessfulExit</key><false/>");
});
