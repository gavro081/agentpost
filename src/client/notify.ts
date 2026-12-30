import { spawn } from "node:child_process";

export type Notify = (title: string, body: string) => void;

/** A desktop notification where possible. The text is passed as arguments and never through a shell. */
export const desktopNotify: Notify = (title, body) => {
  const [command, args] =
    process.platform === "darwin"
      ? ["osascript", ["-e", "on run a", "-e", "display notification (item 2 of a) with title (item 1 of a)", "-e", "end run", title, body]]
      : ["notify-send", ["--app-name=agentpost", "--", title, body]];
  spawn(command as string, args as string[], { stdio: "ignore" }).on("error", () => {}).unref();
};
