// Starts the client when the owner signs in: a systemd user unit on Linux, a launchd agent on macOS.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig, loadCredentials, paths } from "./config.ts";
import { stopDaemon, untilRunning } from "./local.ts";
import { cliCommand, shellCommand } from "./self.ts";

export interface ServiceOptions {
  command: string[];
  env: Record<string, string>;
  log: string;
}
const UNIT = "agentpost.service";
const LABEL = "agentpost.client";

// A normal stop, or finding a client that already runs, ends with code 0 and is left alone. Only failures are tried again.
export function unitText({ command: [program, ...args], env, log }: ServiceOptions): string {
  const percent = (s: string) => s.replaceAll("%", "%%");
  // systemd reads the same escapes as JSON.
  const quote = (s: string) => percent(JSON.stringify(s));
  return `[Unit]
Description=agentpost client
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
ExecStart=${[quote(program!), ...args.map((a) => quote(a).replaceAll("$", "$$$$"))].join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}\n`).join("")}Restart=on-failure
RestartSec=10
StandardOutput=append:${percent(log)}
StandardError=inherit

[Install]
WantedBy=default.target
`;
}

export function plistText({ command, env, log }: ServiceOptions): string {
  const string = (s: string) => `<string>${xml(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(LABEL)}
  <key>ProgramArguments</key><array>${command.map(string).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key>${string(v)}`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key>${string(log)}
  <key>StandardErrorPath</key>${string(log)}
</dict>
</plist>
`;
}
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function run(command: string, ...args: string[]) {
  const r = spawnSync(command, args, { encoding: "utf8" });
  if (r.error) throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? `${command} was not found. ${BY_HAND()}` : r.error.message);
  if (r.status !== 0) throw new Error(`"${[command, ...args].join(" ")}" failed: ${r.stderr.trim() || `exit code ${r.status}`}`);
}
const BY_HAND = () => `This needs Linux with systemd, or macOS. Elsewhere, let your system run this when you sign in:\n  ${shellCommand("start")}`;
const systemctl = (...args: string[]) => run("systemctl", "--user", ...args);

function serviceFile(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  if (process.platform === "linux") return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", UNIT);
  throw new Error(BY_HAND());
}

export async function installService() {
  const file = serviceFile();
  const mac = process.platform === "darwin";
  // Report what would make every start fail now, and not at the next sign-in.
  loadCredentials();
  loadConfig();
  if (!mac) {
    try {
      systemctl("show", "--property=Version");
    } catch (e) {
      throw new Error(`Nothing was installed, because systemd cannot be reached for your user. ${(e as Error).message}`);
    }
  }
  const { log, dir } = paths();
  // The service does not get the shell's PATH, and needs it to find git and the agents. Nothing else is recorded: it could be a secret.
  const env = { PATH: process.env.PATH ?? "", ...(process.env.AGENTPOST_HOME !== undefined && { AGENTPOST_HOME: resolve(dir) }) };
  closeSync(openSync(log, "a", 0o600)); // otherwise others could read it
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, (mac ? plistText : unitText)({ command: cliCommand("start"), env, log: resolve(log) }));
  // From now on the service runs the client.
  await stopDaemon();
  if (mac) {
    const domain = `gui/${process.getuid!()}`;
    spawnSync("launchctl", ["bootout", `${domain}/${LABEL}`]); // fails if there was none
    run("launchctl", "bootstrap", domain, file);
  } else {
    systemctl("daemon-reload");
    systemctl("enable", UNIT);
    spawnSync("systemctl", ["--user", "reset-failed", UNIT]); // forgets earlier failures, which could block the start
    systemctl("restart", UNIT);
  }
  await untilRunning();
}

/** Whether there is one for this home folder. Another one can belong to a client with other settings. */
export function hasService(): boolean {
  const mac = process.platform === "darwin";
  if ((!mac && process.platform !== "linux") || !existsSync(serviceFile())) return false;
  const log = resolve(paths().log);
  return readFileSync(serviceFile(), "utf8").includes(mac ? `<string>${xml(log)}</string>` : `append:${log.replaceAll("%", "%%")}\n`);
}
/** Leaves a running client alone. Says whether there was a service. */
export function removeService(): boolean {
  const file = serviceFile();
  if (!existsSync(file)) return false;
  const mac = process.platform === "darwin";
  if (!mac) systemctl("disable", UNIT);
  rmSync(file);
  if (!mac) systemctl("daemon-reload");
  return true;
}
