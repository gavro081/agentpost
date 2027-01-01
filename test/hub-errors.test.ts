// Errors in the hub: none of them may stop it, and a hub that cannot start must end.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { State } from "../src/client/state.ts";
import { Admin } from "../src/hub/admin.ts";
import { GitSync } from "../src/hub/git-host.ts";
import { buildServer } from "../src/hub/server.ts";
import { Hub } from "../src/hub/service.ts";
import { Store } from "../src/hub/store.ts";

const full = () => { throw new Error("database or disk is full"); };
const until = async (f: () => unknown) => {
  for (let i = 0; i < 500 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(f()).toBeTruthy();
};

describe("a database error", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is not hidden when SQLite has already rolled back", () => {
    const store = new Store(":memory:");
    expect(() => store.transaction(() => {
      store.db.exec("ROLLBACK");
      full();
    })).toThrow("database or disk is full");
  });

  it("in the sweep is logged, and the next sweep runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(":memory:");
    const app = buildServer(store);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const run = vi.spyOn(store, "transaction").mockImplementation(full);
    vi.advanceTimersByTime(120_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith("Could not expire what is due: database or disk is full");
    await app.close();
  });

  it("in a stream's heartbeat closes only that stream", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(":memory:");
    const admin = new Admin(store);
    const { token } = admin.login(admin.createAccount("ana"), "laptop");
    const app = buildServer(store);
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${url}/events`, { headers: { authorization: `Bearer ${token}` } });
    vi.spyOn(store, "one").mockImplementationOnce(full);
    vi.advanceTimersByTime(20_000);
    expect(await res.text()).toBe(": connected\n\n");
    expect(log).toHaveBeenCalledWith("Closed an event stream: database or disk is full");
    await app.close();
  });

  it("while syncing with the Git hosts is logged, and the next round runs", async () => {
    const store = new Store(":memory:"), lines: string[] = [];
    const sync = new GitSync(store, new Hub(store), { tokens: new Map(), log: (l) => lines.push(l) });
    const read = vi.spyOn(store, "all").mockImplementation(full);
    const stop = sync.start(10);
    await until(() => read.mock.calls.length > 2);
    await stop();
    expect(lines[0]).toBe("Could not sync with the Git hosts: database or disk is full");
  });
});

describe("the hub process", () => {
  let dir: string, child: ChildProcess | undefined;
  const serve = (env: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), "agentpost-hub-"));
    child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/hub/main.ts", "serve"],
      { env: { PATH: process.env.PATH, AGENTPOST_DB: join(dir, "hub.sqlite"), HOST: "127.0.0.1", PORT: "0", ...env } });
    const p = { out: "", err: "", code: new Promise<number | null>((done) => child!.on("close", done)) };
    child.stdout!.on("data", (d) => (p.out += d));
    child.stderr!.on("data", (d) => (p.err += d));
    return p;
  };
  /** A database that was closed properly leaves no log beside it. */
  const closed = () => existsSync(join(dir, "hub.sqlite")) && !existsSync(join(dir, "hub.sqlite-wal"));
  afterEach(() => {
    child?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  it("ends with 1 when the port is taken", async () => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const p = serve({ PORT: String((other.address() as AddressInfo).port) });
    expect(await p.code).toBe(1);
    expect(p.err).toContain("EADDRINUSE");
    expect(closed()).toBe(true);
    other.close();
  }, 15_000);

  it("ends with 1 when the tokens are malformed, without printing them", async () => {
    const p = serve({ AGENTPOST_GIT_TOKENS: "glpat-secret" });
    expect(await p.code).toBe(1);
    expect(p.err).toContain("AGENTPOST_GIT_TOKENS must look like");
    expect(p.out + p.err).not.toContain("glpat-secret");
    expect(closed()).toBe(true);
  }, 15_000);

  it("closes the database when it is stopped", async () => {
    const p = serve({});
    await until(() => p.out.includes("listening"));
    child!.kill("SIGTERM");
    expect(await p.code).toBe(0);
    expect(closed()).toBe(true);
  }, 15_000);
});

it("the client lists its usage by the sums", () => {
  const state = new State(":memory:");
  const ran = (model: string, input: number) =>
    state.endRun(state.startRun({ thread: "t", sender: "ana", project: "shop", model, resumed: false }, 1), "done", 1, { input, cached: 0, output: 0 });
  ran("many-small", 10);
  ran("many-small", 10);
  ran("one-bigger", 15);
  expect(state.usageSince(0).map((u) => u.model)).toEqual(["many-small", "one-bigger"]);
});
