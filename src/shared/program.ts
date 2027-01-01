// What both command line programs need.
import { readFileSync } from "node:fs";

/** package.json is two folders up from here, in the source, the built package and the Docker image alike. */
export const version = (): string => JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/** parseArgs explains itself at length, and one line is enough. */
export const badArgs = (e: unknown, program: string) =>
  new Error(`${(e as Error).message.split(/\.\s|\n/)[0]!.replace(/\.$/, "")}. See: ${program} --help`);
