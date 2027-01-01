import { fileURLToPath } from "node:url";

/** The command that runs this same installation, from source (.ts) or built (.js). */
export function cliCommand(...args: string[]): string[] {
  const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url));
  return [process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args];
}
export const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
export const shellCommand = (...args: string[]) => cliCommand(...args).map(quote).join(" ");
