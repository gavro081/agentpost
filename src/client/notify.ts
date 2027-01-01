import { execFile, spawn } from "node:child_process";

/** `done` gets what went wrong, or nothing once a notification could be shown. */
export type Notify = ((title: string, body: string, done?: (problem?: string) => void) => void) & {
  /** What is wrong, as far as that can be told without showing anything. */
  check?: () => Promise<string | undefined>;
};

const mac = process.platform === "darwin";
const program = mac ? "osascript" : "notify-send";
const NOT_SHOWN = "Desktop notifications are not shown:";
export const MISSING = `${NOT_SHOWN} ${program} was not found. ${mac ? "Use" : "Install libnotify-bin, or use"} agentpost discord.`;
const failed = (why: string) => `${NOT_SHOWN} ${program} failed (${why}). agentpost discord is another way to be told.`;

/** A desktop notification where possible. The text is passed as arguments and never through a shell. */
export const desktopNotify: Notify = (title, body, done) => {
  const args = mac
    ? ["-e", "on run a", "-e", "display notification (item 2 of a) with title (item 1 of a)", "-e", "end run", title, body]
    : ["--app-name=agentpost", "--", title, body];
  spawn(program, args, { stdio: "ignore" })
    .on("error", (e: NodeJS.ErrnoException) => done?.(e.code === "ENOENT" ? MISSING : failed(e.message)))
    // It can be installed and still fail, for example without a notification service.
    .on("exit", (code) => done?.(code ? failed(`exit code ${code}`) : undefined))
    .unref();
};
desktopNotify.check = () =>
  new Promise((done) => execFile(program, ["--version"], { timeout: 5000 }, (e) => done(e?.code === "ENOENT" ? MISSING : undefined)));
