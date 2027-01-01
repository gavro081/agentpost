// When the client runs: real processes with a temporary home, a stand-in for Slack, and never the real systemd.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { saveCredentials } from "../src/client/config.ts";
import { callDaemon } from "../src/client/local.ts";
import { cliCommand } from "../src/client/self.ts";
import { plistText, unitText } from "../src/client/service.ts";
import { saveSlack } from "../src/client/slack.ts";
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
