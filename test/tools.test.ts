import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { RunRequest } from "../src/client/adapters/adapter.ts";
import { perform } from "../src/client/tools.ts";
import { ask, person, read, root, settled, until, use, useHub, type Person } from "./support.ts";

describe("the client's own tools", () => {
  const folder = mkdtempSync(join(tmpdir(), "agentpost-tools-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const outside = join(folder, "..", `outside-${Date.now()}.txt`);
  mkdirSync(join(folder, "src/deep"), { recursive: true });
  writeFileSync(join(folder, "src/a.ts"), "one\nneedle here\nthree\n");
  writeFileSync(join(folder, "src/deep/b.js"), "needle too\n");
  writeFileSync(join(folder, ".env"), "needle=secret\n");
  writeFileSync(join(folder, "bin.dat"), Buffer.from([1, 0, 2]));
  symlinkSync(join(folder, ".env"), join(folder, "src/link.txt"));
  const go = (tool: string, input: object) => perform(tool, input as never, folder, new AbortController().signal);

  it("read, with line numbers and limits", async () => {
    expect(await go("Read", { file_path: "src/a.ts", offset: 2, limit: 1 })).toBe("2\tneedle here\n(2 more lines)");
    expect(await go("Read", { file_path: "nope" })).toMatch(/no such file/);
    expect(await go("Read", { file_path: "bin.dat" })).toMatch(/not a text file/);
  });
  it.each([["a plain folder", false], ["a repo", true]])("search without secrets, in %s", async (_, repo) => {
    if (repo) execFileSync("git", ["init", "-q"], { cwd: folder });
    const all = await go("Grep", { pattern: "needle" });
    expect(all.split("\n").sort()).toEqual(["src/a.ts:2:needle here", "src/deep/b.js:1:needle too"]);
    expect(await go("Grep", { pattern: "needle", only: "*.js" })).toBe("src/deep/b.js:1:needle too");
    expect(await go("Grep", { pattern: "needle", path: "src/a.ts" })).toBe("a.ts:2:needle here");
    expect(await go("Grep", { pattern: "needle", only: "{x,../.env}" })).not.toContain("secret");
    expect(await go("Grep", { pattern: "--open-files-in-pager=id" })).toBe("Nothing found.");
    expect(await go("Grep", { pattern: "(" })).toMatch(/failed/);
  });
  it("list files, never outside the folder", async () => {
    writeFileSync(outside, "x");
    expect(await go("Glob", { pattern: "**/*.{ts,js}" })).toBe("src/a.ts\nsrc/deep/b.js");
    expect(await go("Glob", { pattern: "{..,src}/*.txt" })).not.toContain("outside");
    rmSync(outside);
  });
  it("edit only what is there exactly once", async () => {
    writeFileSync(join(folder, "e.txt"), "a b a");
    expect(await go("Edit", { file_path: "e.txt", old_string: "a", new_string: "c" })).toMatch(/2 times/);
    expect(await go("Edit", { file_path: "e.txt", old_string: "b", new_string: "$&$1" })).toBe("Changed.");
    expect(readFileSync(join(folder, "e.txt"), "utf8")).toBe("a $&$1 a");
  });
});

describe("an agent that cannot pause", () => {
  useHub();
  const pair = async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.ownTools = true;
    return [ana, ben] as const;
  };
  const text = async (p: Person, r: RunRequest, tool: string, input: object) => {
    const a = await use(p, r, tool, input);
    return "text" in a ? a.text : "";
  };
  const answer = (p: Person, r: RunRequest, t: string, files?: string[]) => use(p, r, "respond", { move: "answer", text: t, evidence: "x", ...(files && { files }) });

  it("gets the guard's decisions, and answers", async () => {
    const [ana, ben] = await pair();
    writeFileSync(join(ben.folder, "a.txt"), "hello");
    const said: string[] = [];
    ben.script = async (r) => {
      said.push(await text(ben, r, "read_file", { file_path: "a.txt" }), await text(ben, r, "run_command", { command: "cat a.txt" }));
      await answer(ben, r, said[0]!);
    };
    const { thread } = await ask(ana, "ben", "what does a say?");
    expect(thread.messages.at(-1)!.text).toBe("1\thello");
    expect(said[1]).toMatch(/^Not allowed: Use the tools/);
  });
  it("stops while the owner decides, and continues with the result of exactly that command, run once", async () => {
    const [ana, ben] = await pair();
    const command = `echo x >> ${root}/count`;
    const later: string[] = [];
    ben.script = async (r) => {
      if (r.session) return void (await answer(ben, r, r.prompt!));
      expect(await text(ben, r, "run_command", { command: "touch /never/a" })).toMatch(/Stop now/);
      // It does not listen, and goes on.
      later.push(await text(ben, r, "run_command", { command: "git status" }), await text(ben, r, "respond", { move: "answer", text: "early", evidence: "x" }));
    };
    const { thread } = await ask(ana, "ben", "please", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await until(() => ben.notices.length);
    expect(later.every((t) => /Stop now/.test(t))).toBe(true);
    expect((await read(ana, thread.id)).messages).toHaveLength(1);
    expect(a.input).toEqual({ command: "touch /never/a" });
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    const t = await settled(ana, thread.id, "answered");
    expect(t.messages.at(-1)!.text).toMatch(/approved: touch \/never\/a[\s\S]*No such file/);
    expect(existsSync(command.split(" ").at(-1)!)).toBe(false);
  });
  it("does not run an approved command again when the run after it fails", async () => {
    const [ana, ben] = await pair();
    let runs = 0;
    ben.script = async (r) => {
      if (!r.session) return void (await text(ben, r, "run_command", { command: `tee -a ${root}/count` }));
      if (++runs === 1) return { outcome: "limit", retryAt: 0 };
      await answer(ben, r, r.prompt!);
    };
    writeFileSync(join(root, "count"), "");
    const { thread } = await ask(ana, "ben", "please", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await until(() => ben.notices.length);
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    await until(() => runs === 1);
    const { delete: _, ...saved } = JSON.parse(ben.state.get(`approved:${thread.id}`)!);
    expect(saved).toMatchObject({ id: a.id, prompt: expect.stringContaining("(no output)") });
    await until(async () => {
      (ben.daemon as unknown as { retryAt: Map<string, number> }).retryAt.clear();
      await ben.daemon.checkAll();
      return (await read(ana, thread.id)).status === "answered";
    });
  });
  it("is told about a refusal", async () => {
    const [ana, ben] = await pair();
    ben.script = async (r) => void (r.session ? await answer(ben, r, r.prompt!) : await text(ben, r, "read_file", { file_path: ".env" }));
    const { thread } = await ask(ana, "ben", "please", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await until(() => ben.notices.length);
    await ben.daemon.handle("approve", { id: a.id, approve: false });
    expect((await settled(ana, thread.id, "answered")).messages.at(-1)!.text).toMatch(/^Not allowed: Read .env\nThe owner refused/);
  });
  it("an answer with a sensitive file is sent once it is approved, without another run", async () => {
    const [ana, ben] = await pair();
    writeFileSync(join(ben.folder, ".env"), "A=1");
    ben.script = async (r) => void (await answer(ben, r, "here", [".env"]));
    const { thread } = await ask(ana, "ben", "please", { wait: 0 });
    const a = await until(() => ben.state.pending()[0]);
    await until(() => ben.notices.length);
    await ben.daemon.handle("approve", { id: a.id, approve: true });
    const t = await settled(ana, thread.id, "answered");
    expect(t.messages.at(-1)!.files).toHaveLength(1);
    expect(ben.runs).toHaveLength(1);
  });
  it("cannot go on for ever, name unknown tools or change files outside the worktree", async () => {
    const [ana, ben] = await pair();
    const said: string[] = [];
    ben.script = async (r) => {
      await expect(use(ben, r, "Bash", { command: "ls" })).rejects.toThrow(/no tool/);
      for (let i = 0; i < 40; i++) said.push(await text(ben, r, "list_files", { pattern: "*" }));
      await answer(ben, r, "done");
    };
    await ask(ana, "ben", "please");
    expect(said.at(-1)).toMatch(/Call respond now/);
    ben.script = async (r) => void said.push(await text(ben, r, "write_file", { file_path: "x.txt", content: "x" }));
    await ask(ana, "ben", "and now?", { wait: 0 });
    await until(() => ben.state.pending()[0]);
    expect(existsSync(join(ben.folder, "x.txt"))).toBe(false);
  });
  it("does not start when the guard test was not stopped", async () => {
    const [ana, ben] = await pair();
    ben.guardWorks = false;
    await ask(ana, "ben", "please", { wait: 0 });
    await until(() => ben.notices.find((n) => n.startsWith("Responders are switched off")));
    expect(ben.runs).toHaveLength(0);
  });
});
