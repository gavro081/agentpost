import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { GuardAnswer } from "../src/client/daemon.ts";
import { receivedPath, type FetchResult } from "../src/client/exchange.ts";
import { serveLocal } from "../src/client/local.ts";
import { cliCommand } from "../src/client/self.ts";
import type { SharedName } from "../src/shared/api.ts";
import { admin, ask, person, read, settled, until, useHub, type Person } from "./support.ts";

useHub();

const put = (p: Person, path: string, text: string) => {
  const file = join(p.folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const pair = async () => {
  const [ana, ben] = [await person("ana"), await person("ben")];
  put(ben, ".gitignore", "local/\n.env\n");
  put(ben, "local/app.json", '{"port":1}');
  put(ben, ".env", "KEY=value");
  return [ana, ben] as const;
};
const get = (p: Person, path: string, wait = 3) => p.daemon.handle("get_file", { cwd: p.folder, from: "ben", path, wait }) as Promise<FetchResult>;
/** What `owner` shares, as `p` sees it, once it was published. */
const shared = (p: Person, owner: Person, search?: string) =>
  until(async () => {
    await owner.daemon.checkAll();
    const { names } = (await p.daemon.handle("get_file", { cwd: p.folder, search })) as { names: SharedName[] };
    return names.length ? names : undefined;
  });
const turn = (p: Person) => p.daemon.handle("next_turn", { cwd: p.folder, session: "x", prompt: "hi" }) as Promise<string>;

describe("fetching files", () => {
  it("a config file arrives without anyone being asked, outside the repo", async () => {
    const [ana, ben] = await pair();
    expect(await shared(ana, ben, "app")).toMatchObject([{ owner: "ben", path: "local/app.json", ask: false }]);
    const r = await get(ana, "local/app.json");
    expect(readFileSync(r.local!, "utf8")).toBe('{"port":1}');
    expect(r.local).toContain("/received/shop/ben/local/app.json");
    expect(statSync(r.local!).mode & 0o077).toBe(0);
    expect(ben.runs).toHaveLength(0);
    expect(ben.notices).toHaveLength(0);
    expect(await turn(ana)).toBe("");
  });
  it("a file with a secret waits for the owner, and is told in a later turn", async () => {
    const [ana, ben] = await pair();
    put(ben, "local/tokens.txt", "DB_PASSWORD=hunter2hunter2");
    for (const path of [".env", "local/tokens.txt"]) {
      expect(await get(ana, path, 0.3)).toMatchObject({ state: "asking" });
      const a = await until(() => ben.state.pending()[0]);
      expect(a).toMatchObject({ tool: "get_file", sender: "ana" });
      await ben.daemon.handle("approve", { id: a.id, approve: true });
      await until(async () => (await turn(ana)).includes(path));
    }
    // The OK covers these contents, not later ones.
    expect((await get(ana, ".env")).state).toBe("collected");
    put(ben, ".env", "KEY=other");
    expect((await get(ana, ".env", 0.3)).state).toBe("asking");
    await ben.daemon.handle("approve", { id: ben.state.pending()[0]!.id, approve: false });
    await until(async () => /did not send ".env"/.test(await turn(ana)));
  });
  it("the command line says that an OK is needed, and status lists the request on both sides", async () => {
    const [ana, ben] = await pair();
    admin.createAccount("cat");
    admin.addMember("shop", "cat");
    const cat = await person("cat");
    ana.config.wait_seconds = 0.5;
    const cli = async (p: Person, ...args: string[]) => {
      const server = await serveLocal(p.daemon.handle);
      try {
        const [command, ...rest] = cliCommand(...args);
        return (await promisify(execFile)(command!, rest, { cwd: p.folder })).stdout;
      } finally {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    };
    expect(await cli(ana, "get", "ben", ".env")).toContain("ben has to approve this first.");
    const { id } = await until(() => ben.state.pending()[0]);
    expect(await cli(ana, "status")).toContain("shop  you asked ben for .env: waiting for ben's OK");
    const owner = await cli(ben, "status");
    expect(owner).toContain(`shop  ana asks you for .env: waiting for your OK (agentpost approve ${id})`);
    expect(owner).toContain(`${id}  for ana in shop\n`);
    expect(owner).not.toContain("thread file");
    expect(await cli(cat, "status")).not.toContain(".env");
    await ben.daemon.handle("approve", { id, approve: false });
    await until(async () => !(await cli(ana, "status")).includes(".env"));
  }, 30_000);
  it("the spelling of the project name does not matter, and a wrong name is explained", async () => {
    const [ana, ben] = await pair();
    writeFileSync(join(ana.folder, ".agentpost.toml"), 'project = "Shop"\n');
    ben.config = { ...ben.config, projects: { SHOP: ben.config.projects.shop! } };
    expect(await shared(ana, ben, "app")).toMatchObject([{ path: "local/app.json" }]);
    expect(await get(ana, ".env", 0.3)).toMatchObject({ state: "asking" });
    const a = await until(() => ben.state.pending()[0]);
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    // Told in a later turn, although it is saved under the hub's spelling.
    await until(async () => (await turn(ana)).includes(".env"));
    writeFileSync(join(ana.folder, ".agentpost.toml"), 'project = "shpo"\n');
    await expect(get(ana, ".env")).rejects.toThrow(`You are not in a project called "shpo". The name comes from ${join(ana.folder, ".agentpost.toml")}. Your projects: shop.`);
  });
  it("never means never, and missing files are explained", async () => {
    const [ana, ben] = await pair();
    ben.config.projects.shop!.files.never = ["local/**"];
    expect((await shared(ana, ben)).map((n) => n.path)).toEqual([".env"]);
    expect(await get(ana, "local/app.json")).toMatchObject({ state: "refused", reason: "The owner does not share this file." });
    expect((await get(ana, "nope.txt")).reason).toMatch(/no such file/);
  });
  it("waits for a machine that is off", async () => {
    const ana = await person("ana");
    expect((await get(ana, "local/app.json", 0.1)).state).toBe("requested");
    const ben = await person("ben");
    put(ben, ".gitignore", "local/");
    // The request may be handled before the file above exists; then it is refused and asked again.
    put(ben, "local/app.json", "x");
    await until(async () => (await turn(ana)) !== "");
  });
  it("the one who fetched a file hears once about a change", async () => {
    const [ana, ben] = await pair();
    await get(ana, "local/app.json");
    const file = put(ben, "local/app.json", '{"port":2}');
    // As if fetched an hour ago and changed since.
    const g = ben.state.givenSince(0)[0]!;
    ben.state.addGiven(g, Date.now() - 3600_000);
    utimesSync(file, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    await ben.daemon.checkAll();
    const seen = await until(async () => (await turn(ana)) || undefined);
    expect(seen).toContain('"local/app.json" that you got from me has changed');
    await ben.daemon.checkAll();
    expect(await turn(ana)).toBe("");
  });
  it("a file name cannot choose where it is saved", () => {
    const at = (path: string) => receivedPath({ id: "t", project: "../p", owner: "..", path, thread: null });
    for (const p of ["../../etc/passwd", "/etc/passwd", "a/../../../b", "..\\..\\x", "~/x"]) {
      expect(at(p), p).toMatch(/\/received\//);
      expect(at(p).split("/")).not.toContain("..");
    }
  });
});

describe("attachments", () => {
  it("travel with a question, and the responder may read them", async () => {
    const [ana, ben] = await pair();
    put(ana, ".gitignore", "mine/");
    put(ana, "mine/log.txt", "boom");
    let seen: GuardAnswer | undefined;
    ben.script = async (r, d) => {
      const local = /saved at (\S+)/.exec(r.prompt!)![1]!;
      seen = (await d.handle("guard", { run: r.run, call: "1", tool: "Read", input: { file_path: local } })) as GuardAnswer;
      await d.handle("respond", { run: r.run, move: "answer", text: readFileSync(local, "utf8"), evidence: "x", files: ["local/app.json"] });
    };
    const { thread } = await ask(ana, "ben", "what is wrong here?", { files: ["mine/log.txt"] });
    expect(seen).toMatchObject({ decision: "allow" });
    const answer = thread.messages.at(-1)!;
    expect(answer.text).toBe("boom");
    expect(readFileSync(answer.files![0]!.local!, "utf8")).toBe('{"port":1}');
  });
  it("your own agent needs your OK for a sensitive file", async () => {
    const [, ben] = await pair();
    const send = () => ben.daemon.handle("send", { cwd: ben.folder, to: "ana", kind: "note", text: "here", files: [".env"] });
    await expect(send()).rejects.toThrow(/agentpost approve 1/);
    await expect(send()).rejects.toThrow(/agentpost approve 1/);
    await ben.daemon.handle("approve", { id: 1, approve: true });
    await send();
    put(ben, ".env", "KEY=changed");
    await expect(send()).rejects.toThrow(/agentpost approve 2/);
  });
  it("a responder that attaches a sensitive file is paused first", async () => {
    const [ana, ben] = await pair();
    ben.script = async (r, d) => {
      const input = { move: "answer", text: "see file", evidence: "x", files: [".env"] };
      const g = (await d.handle("guard", { run: r.run, call: "c1", tool: "mcp__agentpost__respond", input })) as GuardAnswer;
      if (g.decision === "defer") {
        await expect(d.handle("respond", { run: r.run, ...input })).rejects.toThrow(/OK/);
        return { outcome: "paused", pausedAt: "c1" };
      }
      await d.handle("respond", { run: r.run, ...input });
    };
    const { thread } = await ask(ana, "ben", "can I have your env?", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    expect(a.reason).toMatch(/\.env.*secret/);
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    await settled(ana, thread.id, "answered");
    const file = await until(async () => (await read(ana, thread.id)).messages.at(-1)!.files![0]!.local);
    expect(readFileSync(file, "utf8")).toBe("KEY=value");
  });
});
