import { expect, it } from "vitest";
import { startAgent } from "../src/client/adapters/process.ts";

it("stops an agent behind a wrapper that ignores signals", async () => {
  const stop = new AbortController();
  const { child } = startAgent("bash", ["-c", "trap '' TERM; bash -c \"trap '' TERM; sleep 30; sleep 30\"; sleep 30"], { cwd: "/", env: process.env, signal: stop.signal, input: "" });
  const started = Date.now();
  setTimeout(() => stop.abort(), 200);
  await new Promise((r) => child.on("close", r));
  expect(Date.now() - started).toBeLessThan(4000);
  expect(() => process.kill(-child.pid!, 0)).toThrow();
}, 10_000);
