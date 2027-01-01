// What the command line programs and connections say when something is wrong.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { HubClient, checkAddress, login } from "../src/client/hub.ts";
import { serveLocal } from "../src/client/local.ts";
import { cliCommand } from "../src/client/self.ts";
import { admin, app, person, until, url, useHub } from "./support.ts";

const run = (command: string, args: string[], home: string) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
  const child = execFile(command, args, { env: { ...process.env, AGENTPOST_HOME: home } },
    (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out, err }));
  child.stdin!.end();
});

describe("command line", { timeout: 30_000 }, () => {
  let home: string, server: Server | undefined;
  let calls: { method: string; params: any }[];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agentpost-cli-"));
    calls = [];
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(home, { recursive: true, force: true });
    delete process.env.AGENTPOST_HOME;
  });
  const cli = (...args: string[]) => {
    const [command, ...rest] = cliCommand(...args);
    return run(command!, rest, join(home, "none"));
  };
  const hub = (...args: string[]) => run(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/hub/main.ts"), ...args], home);

  it("names an unknown option in one line", async () => {
    for (const r of [await cli("approve", "1", "--alway"), await hub("serve", "--prot")]) {
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^Unknown option '--(alway|prot)'\. See: agentpost(-hub)? --help\n$/);
    }
    expect((await cli("rules", "--remove")).err).toMatch(/^Option '--remove <value>' argument missing\. See: agentpost --help\n$/);
  });

  it("has --help and --version", async () => {
    for (const program of [cli, hub]) {
      expect(await program("--version")).toMatchObject({ code: 0, out: `${pkg.version}\n` });
      for (const flag of ["--help", "-h"]) expect(await program(flag)).toMatchObject({ code: 0, err: "" });
    }
    expect((await hub("--help")).out).toContain("agentpost-hub <command>");
    expect((await cli("say", "--help")).out).toContain("if you were asked: answer, counter, decline, clarify");
  });

  it("still refuses a call when the guard hook cannot be run", async () => {
    expect((await cli("hook", "guard", "--nope")).code).toBe(2);
    expect((await cli("hook", "prompt", "--nope")).code).toBe(1);
  });

  it("takes everything after the move, or after reopen's id, as text", async () => {
    process.env.AGENTPOST_HOME = home;
    server = await serveLocal(async (method, params) => {
      calls.push({ method, params });
      return { id: "abc12345", status: "closed", side: "receiver" };
    });
    const sent = async (...args: string[]) => {
      const [command, ...rest] = cliCommand(...args);
      expect(await run(command!, rest, home)).toMatchObject({ code: 0, err: "" });
      return calls.filter((c) => c.method !== "ping").at(-1)!.params;
    };
    expect(await sent("say", "abc", "answer", "-5 degrees")).toMatchObject({ id: "abc", move: "answer", text: "-5 degrees" });
    expect(await sent("say", "abc", "answer", "--thread", "is", "--project=x")).toMatchObject({ text: "--thread is --project=x" });
    expect(await sent("say", "abc", "answer", "--", "-5")).toMatchObject({ text: "-5" });
    expect(await sent("--project", "x", "say", "abc", "decline", "no")).toMatchObject({ move: "decline", text: "no" });
    expect(await sent("reopen", "abc", "-1", "is", "wrong")).toEqual({ id: "abc", text: "-1 is wrong" });
    expect(await sent("reopen", "abc")).toEqual({ id: "abc" });
    // A lone --help shows the help, and changes nothing.
    const before = calls.length;
    for (const args of [["reopen", "abc", "--help"], ["say", "abc", "answer", "-h"]]) {
      const [command, ...rest] = cliCommand(...args);
      expect((await run(command!, rest, home)).out).toContain("agentpost <command>");
    }
    expect(calls).toHaveLength(before);
    expect(await sent("reopen", "abc", "--", "--help")).toEqual({ id: "abc", text: "--help" });
  });

  it("explains an approval that is not a number, and the moves", async () => {
    process.env.AGENTPOST_HOME = home;
    server = await serveLocal(async () => ({ approvals: [] }));
    const local = (...args: string[]) => { const [command, ...rest] = cliCommand(...args); return run(command!, rest, home); };
    expect((await local("approve", "abc")).err).toBe('"abc" is not an approval number. To list what is waiting: agentpost approve\n');
    expect((await local("say", "abc")).err).toContain("if you asked: reply, drop (after a counter-proposal: accept, drop)");
  });

  it("says that nobody is signed in when there are no rules yet to read", async () => {
    expect(await cli("rules")).toMatchObject({ code: 1, err: expect.stringContaining("Not signed in. Run: agentpost login") });
  });
});

describe("connection errors", () => {
  useHub();
  afterEach(() => void vi.unstubAllGlobals());

  it("names the hub and why it cannot be reached", async () => {
    // Nothing listens on port 1.
    await expect(new HubClient("http://127.0.0.1:1", "t").me()).rejects.toThrow("Cannot reach the hub at http://127.0.0.1:1: ");
    const fails = (code: string) => vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed", { cause: { code } }); });
    const cases = { ECONNREFUSED: "refused", ENOTFOUND: "host name could not be found", DEPTH_ZERO_SELF_SIGNED_CERT: "certificate was not accepted", UND_ERR_CONNECT_TIMEOUT: "did not answer in time" };
    for (const [code, words] of Object.entries(cases)) {
      fails(code);
      await expect(login("https://hub.example.com", "invite_secret", "x")).rejects.toThrow(new RegExp(`https://hub\\.example\\.com: .*${words}`));
    }
    vi.stubGlobal("fetch", async () => { throw new DOMException("aborted", "TimeoutError"); });
    await expect(new HubClient("https://hub.example.com", "t").me()).rejects.toThrow("did not answer in time");
    // Fetch quotes a header it does not accept.
    vi.stubGlobal("fetch", async () => { throw new TypeError('"Bearer agentpost_secret" is an invalid header value'); });
    await expect(new HubClient("https://hub.example.com", "t").me()).rejects.toThrow(/^Cannot reach the hub at https:\/\/hub\.example\.com: the request could not be made\.$/);
  });

  it("explains a wrong address without repeating secrets", () => {
    const message = (address: string) => { try { checkAddress(address); return ""; } catch (e) { return (e as Error).message; } };
    expect(message("agentpost.example.com")).toBe("The hub address must start with https://. Did you mean https://agentpost.example.com ?");
    expect(message("localhost:8787")).toContain("http://localhost:8787");
    for (const secret of ["invite_Ab12-cd", "agentpost_Ab12"]) expect(message(secret)).toMatch(/https:\/\//);
    expect(message("invite_Ab12-cd")).not.toContain("Ab12");
    expect(message("https://ana:hunter2@hub.example.com")).toContain("https://hub.example.com/");
    for (const a of ["https://ana:hunter2@hub.example.com", "ana:hunter2@hub.example.com", "https://ana:hunter2@bad host"]) expect(message(a)).not.toContain("hunter2");
  });

  it("tells a revoked device to get a new invite", async () => {
    const ana = await person("ana");
    await until(() => ana.logs.includes("connected to the hub"));
    admin.revoke("ana", "laptop");
    app.server.closeAllConnections(); // the client reconnects, and is refused
    await expect(ana.hub.me()).rejects.toThrow(`Ask your admin for a new invite code, then run: agentpost login ${url} <invite code>`);
    await until(() => ana.notices.some((n) => n.startsWith("Signed out: ") && n.includes("new invite code")), 5);
    await expect(login(url, "invite_wrong", "x")).rejects.toThrow("This invite code is wrong");
  }, 10_000);
});
