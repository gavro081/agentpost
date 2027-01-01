import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { exactPatterns, judge, matches, splitCommand } from "../src/client/guard.ts";
import { SEARCH_EXCLUSIONS, findSecret, looksSecretPath } from "../src/client/secrets.ts";

// On macOS the temporary folder is itself behind a link.
const root = realpathSync(mkdtempSync(join(tmpdir(), "agentpost-guard-")));
const folder = join(root, "shop");
mkdirSync(join(folder, "src"), { recursive: true });
writeFileSync(join(folder, ".env"), "SECRETVALUE=1\n");
writeFileSync(join(folder, "src/a.ts"), "code\n");
mkdirSync(join(folder, "secrets"));
writeFileSync(join(folder, "secrets/prod.yaml"), "SECRETVALUE=2\n");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: folder, encoding: "utf8" });
git("init", "-q");
git("add", "-A", "-f");
git("commit", "-qm", "all");
writeFileSync(join(folder, ".env"), "SECRETVALUE=3\n");
writeFileSync(join(root, "outside.txt"), "x");
symlinkSync(join(root, "outside.txt"), join(folder, "link.txt"));
symlinkSync(join(folder, ".env"), join(folder, "harmless.txt"));

symlinkSync(join(root, "new-outside.txt"), join(folder, "dangling"));
symlinkSync("circle", join(folder, "circle"));
mkdirSync(join(folder, "inner"));

const rules = { folder, allow: ["kubectl logs * -n staging", "make test", "mcp__grafana__query"], ask: ["kubectl logs billing **"] };
const decide = (tool: string, input: Record<string, unknown>) => judge({ tool, input }, rules).decision;
const bash = (command: string) => decide("Bash", { command });

describe("commands", () => {
  it.each([
    "git show HEAD~1", "git status", "git log --oneline -5", "git diff main..feature -- src/a.ts", "git show HEAD:src/a.ts", "git status && git log",
    "kubectl logs web-1 -n staging", "make test", "git status; make test", "kubectl logs 'web-1' -n staging | make test",
  ])("runs: %s", (c) => expect(bash(c)).toBe("allow"));
  it("git -C only for the shared folder itself, with the same exclusions", () => {
    expect(judge({ tool: "Bash", input: { command: `git -C ${folder} diff` } }, rules)).toMatchObject({ decision: "allow", updatedInput: { command: expect.stringMatching(/^git diff .*env/) } });
    for (const c of [`git -C ${root} diff`, `git -C ${folder}/.. log`, `git -C ${folder} -C / log`, `git -C ${folder} push`]) expect(bash(c)).not.toBe("allow");
  });

  it.each([
    "git push", "git blame --con=/etc/hostname src/a.ts", "git blame -S/etc/hostname src/a.ts", "git blame --ignore-revs-file=/etc/hostname src/a.ts",
    "git blame --contents /etc/hostname src/a.ts", "git log -L1,2:.env", "git show :.env", "git show x-g1234567", "git diff :(top) x", "git show ':(glob).e?v'", "git log -Sfoo",
    "git ls-files --with-tree=x", "git show HEAD:src/a.ts HEAD:secrets/prod.yaml", "git diff HEAD:a HEAD:b", "git status --porcelain --git-dir=x",
    "git log --output=x", "git log --outp=x", "git diff --no-index /etc/passwd a", "git diff ../other", "git -C /x log",
    "git show HEAD:.env", "git grep -Ovim x", "git diff --ext-diff",
    "kubectl logs web-1 -n production", "kubectl logs web-1 -n staging --context prod", "kubectl logs --context=prod -n staging",
    "kubectl logs billing -n staging", "kubectl logs web-1 -n staging > /tmp/x", "kubectl logs $(id) -n staging",
    "kubectl logs `id` -n staging", "kubectl logs web-1 -n staging && rm -rf x", "make test & rm x", "make test\nrm x",
    "PATH=/evil make test", "make test $X", "make test ~/x", "make test x~", 'make "te$X"', "cat .env", "make test || kubectl delete pod x", "", ";",
    "cat <(rm x) && rm y".replace("cat ", "make "), "eval ls", "sh -c ls",
  ])("asks: %s", (c) => expect(bash(c)).toBe("ask"));

  it.each(["ls -la", "cat src/a.ts", "grep -ril cache . | head -50", "git ls-files; ls -A .", "cat src/*.ts", "find . -name '*.ts'"])(
    "points to the file tools: %s", (c) => expect(bash(c)).toBe("redirect"));

  it("never prints committed secrets, but still shows the code", () => {
    const blob = git("rev-parse", "HEAD:.env").trim();
    const commit = git("rev-parse", "HEAD").trim();
    const output = (command: string) => {
      const v = judge({ tool: "Bash", input: { command, description: "d" } }, rules);
      if (v.decision !== "allow") return v.decision;
      expect(v.updatedInput ?? { description: "d" }).toMatchObject({ description: "d" });
      try { return execSync(String(v.updatedInput?.command ?? command), { cwd: folder, encoding: "utf8", stdio: "pipe" }); } catch (e) { return String((e as { stdout: string }).stdout); }
    };
    for (const c of ["git log -p", "git show HEAD", "git show", `git show ${commit}`, `git show ${commit.slice(0, 8)}`, "git log -p -- '.e?v' src", "git show HEAD -- src"]) {
      expect(output(c), c).not.toContain("SECRETVALUE");
      expect(output(c), c).toContain("+code");
    }
    git("tag", "-f", "blobtag", blob);
    for (const c of ["git show 'HEAD^!'", "git show 'HEAD^{commit}'", "git show 'HEAD@{0}'"]) expect(output(c), c).toContain("+code");
    for (const c of [`git show '${blob}^{blob}'`, `git show '${blob}^{}'`, `git show '${blob}^{object}'`, `git show '${blob}^!'`, "git show blobtag", "git log -p blobtag", `git diff blobtag '${blob}^{blob}'`, "git show 'HEAD^{/a:b}'", "git show 'HEAD^{/all|a:b}'", "git show HEAD:src/a.ts..HEAD", "git show 'HEAD@{2020-01-01 10:00:00}'"])
      expect(output(c), c).not.toContain("SECRETVALUE");
    for (const c of [`git show ${blob}`, `git diff ${blob} ${blob}`, `git diff ${commit}..${blob}`, "git diff", "git show HEAD -- '.e?v'", "git show HEAD:secrets"])
      expect(output(c), c).not.toContain("SECRETVALUE");
    expect(output("git show HEAD:src/a.ts")).toBe("code\n");
    expect(output("git blame src/a.ts")).toContain("code");
  });
  it("does not follow renames while printing, which could reach a secret file", () => {
    const repo = join(root, "renamed");
    mkdirSync(repo);
    const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
    const commit = (file: string, text: string) => {
      writeFileSync(join(repo, file), text);
      run("add", "-A", "-f");
      run("commit", "-qm", file);
    };
    const filler = "a=1\nb=2\nc=3\nd=4\ne=5\n";
    run("init", "-q");
    commit(".env", `${filler}KEY=SECRETVALUE\n`);
    run("mv", ".env", "config.txt");
    commit("config.txt", `${filler}KEY=none\n`);
    // What --follow would print.
    expect(run("log", "-p", "--follow", "--", "config.txt")).toContain("+KEY=SECRETVALUE");
    const verdict = (command: string, allow: string[] = []) => judge({ tool: "Bash", input: { command } }, { folder: repo, allow, ask: [] });
    for (const c of ["git log -p --follow -- config.txt", "git log --follow -p config.txt", "git log --follow -U3 -- config.txt", `git -C ${repo} log --patch --follow -- config.txt`, "git status && git log -p --follow -- config.txt"])
      expect(verdict(c), c).toMatchObject({ decision: "redirect", reason: expect.stringMatching(/--follow/) });
    // What it points to runs, and does not show the secret.
    for (const c of ["git log -p -- config.txt", "git log --follow --name-status -- config.txt"]) {
      const v = verdict(c);
      expect(v.decision, c).toBe("allow");
      const command = String((v as { updatedInput?: { command: string } }).updatedInput?.command ?? c);
      expect(execSync(command, { cwd: repo, encoding: "utf8" }), c).not.toContain("SECRETVALUE");
    }
    expect(verdict("git log -p --follow -- config.txt", ["git log **"]).decision).toBe("allow");
    expect(verdict("git log -p --follow -- .env").decision).toBe("ask");
  });
  it("sizes, but only of this folder", () => {
    for (const c of ["du", "du -sh", `du -sh ${folder}`, `du -d 1 -h ${folder}`, "du -h -d1 src", "du --max-depth=1 .", "du -sh -- src", "du -sh src && git status"])
      expect(bash(c), c).toBe("allow");
    for (const c of ["du -sh ..", "du -sh /", "du -sh link.txt", `du -sh ${folder}/../`, `du -sh ${folder}-other`, "du -L .", "du -shL .", "du --files0-from=x", "du -X x", "du -d", "du -sh .env", "du -sh -- -L/../..", "/tmp/du -sh", "du -sh && make x"])
      expect(bash(c), c).toBe("ask");
    expect(judge({ tool: "Bash", input: { command: "du -sh" } }, { ...rules, ask: ["du **"] }).decision).toBe("ask");
    expect(exactPatterns({ tool: "Bash", input: { command: "du -sh && kubectl get pods" } }, folder)).toEqual(["kubectl get pods"]);
  });
  it("the always-ask list is hard to miss", () => {
    const strict = { folder, allow: ["kubectl **"], ask: ["kubectl delete *"] };
    for (const c of ["kubectl delete --all", "kubectl -n prod delete x", "/usr/bin/kubectl delete x", "kubectl delete", "kubectl get x && kubectl delete y"])
      expect(judge({ tool: "Bash", input: { command: c } }, strict).decision, c).toBe("ask");
    expect(judge({ tool: "Bash", input: { command: "kubectl get x" } }, strict).decision).toBe("allow");
  });
  it("splits and refuses what it cannot read", () => {
    expect(splitCommand("a 'b c' && d \"e f\" | g")).toEqual([["a", "b c"], ["d", "e f"], ["g"]]);
    for (const c of ["a 'b", 'a "b', "a (b)", "a {b,c}", "a \\; b", "a && && b", "a #b"]) expect(splitCommand(c)).toBeUndefined();
  });
  it("patterns match word by word", () => {
    expect(matches("deploy web-* staging", ["deploy", "web-1", "staging"])).toBe(true);
    expect(matches("deploy * staging", ["deploy", "a", "b", "staging"])).toBe(false);
    expect(matches("deploy **", ["deploy", "a", "--force"])).toBe(true);
    expect(matches("", ["rm"])).toBe(false);
    expect(matches("**", ["rm"])).toBe(false);
  });
  it("suggests the exact command for 'always'", () => {
    expect(exactPatterns({ tool: "Bash", input: { command: "git status && kubectl get pods" } }, folder)).toEqual(["kubectl get pods"]);
    expect(exactPatterns({ tool: "Bash", input: { command: "kubectl get $X" } }, folder)).toBeUndefined();
    expect(exactPatterns({ tool: "Bash", input: { command: "echo '*'" } }, folder)).toBeUndefined();
  });
});

describe("files", () => {
  it("reads the saved output of its own run, and of no other", () => {
    const sessions = join(root, "sessions");
    for (const s of ["mine", "other"]) {
      mkdirSync(join(sessions, s, "tool-results"), { recursive: true });
      writeFileSync(join(sessions, s, "tool-results/a.txt"), "x");
    }
    const output = join(sessions, "mine/tool-results");
    symlinkSync(join(sessions, "other/tool-results/a.txt"), join(output, "link.txt"));
    const read = (tool: string, input: object, rest = {}) => judge({ tool, input: input as Record<string, unknown> }, { ...rules, output, ...rest }).decision;
    expect(read("Read", { file_path: join(output, "a.txt") })).toBe("allow");
    expect(read("Grep", { pattern: "x", path: join(output, "a.txt") })).toBe("allow");
    for (const f of [join(sessions, "other/tool-results/a.txt"), join(output, "../../other/tool-results/a.txt"), join(output, "link.txt"), join(sessions, "mine.jsonl"), join(sessions, "mine"), join(output, ".env")]) {
      expect(read("Read", { file_path: f }), f).toBe("ask");
      expect(read("Grep", { pattern: "x", path: f }), f).toBe("ask");
    }
    expect(read("Write", { file_path: join(output, "a.txt") }, { workspace: folder })).toBe("ask");
    expect(read("Read", { file_path: join(output, "a.txt") }, { ask: ["Read"] })).toBe("ask");
    expect(decide("Read", { file_path: join(output, "a.txt") })).toBe("ask");
  });
  it("reads project files, and asks for secrets, links out and other folders", () => {
    expect(decide("Read", { file_path: join(folder, "src/a.ts") })).toBe("allow");
    for (const f of [".env", "harmless.txt", "link.txt", "../outside.txt", "/etc/passwd", "new/../../outside.txt"])
      expect(decide("Read", { file_path: f }), f).toBe("ask");
  });
  it("searches always skip secret files, whatever glob is asked for", () => {
    const v = judge({ tool: "Grep", input: { pattern: "KEY", glob: ".env*" } }, rules);
    expect(v).toMatchObject({ decision: "allow", updatedInput: { pattern: "KEY", glob: expect.stringMatching(/^\.env\* !\*\*\/\.\[eE\]\[nN\]\[vV\]\* /) } });
    expect(decide("Grep", { pattern: "x", path: ".env" })).toBe("ask");
    for (const path of ["/etc", " /etc", "~", "~/.config"]) expect(decide("Grep", { pattern: "x", path }), path).toBe("ask");
    expect(judge({ tool: "Grep", input: { pattern: "x", path: " src" } }, rules)).toMatchObject({ updatedInput: { path: join(folder, "src") } });
    expect(decide("Glob", { pattern: "../**" })).toBe("redirect");
    expect(decide("Glob", { pattern: "**/*.ts" })).toBe("allow");
  });
  it("the exclusions ignore case", () => {
    const skipped = (path: string) => SEARCH_EXCLUSIONS.some((g) => matchesGlob(path, g.slice(1)));
    for (const p of [".env", ".ENV", "a/.Env.local", "PROD_SECRETS.yml", "a/SERVER.PEM", "ID_RSA", "Credentials.JSON", "SECRETS/a.txt", "x/.AWS/config", "My-Service-Account-1.json"]) {
      expect(skipped(p), p).toBe(true);
      expect(looksSecretPath(p), p).toBe(true);
    }
    for (const p of ["src/a.ts", "ENVIRONMENT.md", "src/Secretary.ts"]) expect(skipped(p), p).toBe(false);
  });
  it("asks for anything unknown", () => {
    expect(decide("Write", { file_path: "a" })).toBe("ask");
    expect(decide("WebFetch", { url: "x" })).toBe("ask");
    expect(decide("mcp__other__tool", {})).toBe("ask");
    expect(decide("mcp__grafana__query", {})).toBe("allow");
    expect(decide("mcp__agentpost__respond", {})).toBe("allow");
  });
});

describe("secrets", () => {
  it.each([".env", ".env.local", "prod.env", "a/b/server.key", "id_rsa", "~/.aws/config", "credentials.json", "terraform.tfstate", ".git/config", "secrets/prod.yaml", "config/credentials/prod.yml", "secrets-prod.yaml", ".env-prod", ".vault_pass", "auth.json", "HEAD:.env"])(
    "path: %s", (p) => expect(looksSecretPath(p)).toBe(true));
  it.each(["src/env.ts", "environment.md", "keyboard.ts", "tokenizer.ts", "src/secretary.ts"])("not a secret path: %s", (p) =>
    expect(looksSecretPath(p)).toBe(false));
  it("text", () => {
    // Built from parts so that scanners do not mistake these for real ones.
    for (const t of [`AKIA${"A".repeat(16)}`, `ghp_${"a1".repeat(18)}`, "DB_PASSWORD=hunter2hunter2", "postgres://app:s3cret@db/x", `-----BEGIN RSA ${"PRIVATE"} KEY-----`])
      expect(findSecret(t), t).toBeDefined();
    for (const t of ["token: string", "password=<your password>", "API_KEY=$API_KEY", "set SHOP_CACHE=1", "https://a.b/c", "apiKey: process.env.KEY1234", "the token expires after 3600 seconds"])
      expect(findSecret(t), t).toBeUndefined();
  });
});

describe("paths that try to be something else", () => {
  const writing = { ...rules, workspace: folder };
  const write = (file_path: string) => judge({ tool: "Write", input: { file_path, content: "x" } }, writing).decision;
  it.each([".git /.", ".git\t/.", `${folder}/.git /.`, ".env\u00a0/.", "harmless.txt /."])("does not let %j be trimmed into another file", (p) => {
    expect(write(p)).toBe("redirect");
    expect(decide("Read", { file_path: p })).toBe("redirect");
  });
  it("sees through links to files that do not exist, and circles", () => {
    expect(write("dangling")).toBe("ask");
    expect(write("dangling/x")).toBe("ask");
    expect(write("circle")).toBe("ask");
    expect(write("inner/new/file.ts")).toBe("allow");
  });
  it.each([".git", ".GIT/config", "x/.g\u200cit/config", ".git/hooks/pre-commit"])("never writes %s by itself", (p) => expect(write(p)).toBe("ask"));
  it("asks before searching git's own files", () => {
    expect(decide("Grep", { pattern: "url", path: ".git" })).toBe("ask");
    expect(decide("Read", { file_path: ".git/logs/HEAD" })).toBe("ask");
  });
  it.each(["../x", "a/../../x", "{..,src}/*", "/etc/*", "~/x"])("keeps the pattern %s in its folder", (pattern) => {
    expect(decide("Glob", { pattern })).toBe("redirect");
    expect(decide("Grep", { pattern: "x", only: pattern })).toBe("redirect");
  });
});
