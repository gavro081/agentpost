import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exactPatterns, judge, matches, splitCommand } from "../src/client/guard.ts";
import { findSecret, looksSecretPath } from "../src/client/secrets.ts";

const root = mkdtempSync(join(tmpdir(), "agentpost-guard-"));
const folder = join(root, "shop");
mkdirSync(join(folder, "src"), { recursive: true });
writeFileSync(join(folder, ".env"), "x");
writeFileSync(join(root, "outside.txt"), "x");
symlinkSync(join(root, "outside.txt"), join(folder, "link.txt"));
symlinkSync(join(folder, ".env"), join(folder, "harmless.txt"));

const rules = { folder, allow: ["kubectl logs * -n staging", "make test", "mcp__grafana__query"], ask: ["kubectl logs billing **"] };
const decide = (tool: string, input: Record<string, unknown>) => judge({ tool, input }, rules).decision;
const bash = (command: string) => decide("Bash", { command });

describe("commands", () => {
  it.each([
    "git status", "git log --oneline -5", "git diff main..feature -- src/a.ts", "git show HEAD:src/a.ts", "git status && git log",
    "kubectl logs web-1 -n staging", "make test", "git status; make test", "kubectl logs 'web-1' -n staging | make test",
  ])("runs: %s", (c) => expect(bash(c)).toBe("allow"));

  it.each([
    "git push", "git log --output=x", "git log --outp=x", "git diff --no-index /etc/passwd a", "git diff ../other", "git -C /x log",
    "git show HEAD:.env", "git grep -Ovim x", "git diff --ext-diff",
    "kubectl logs web-1 -n production", "kubectl logs web-1 -n staging --context prod", "kubectl logs --context=prod -n staging",
    "kubectl logs billing -n staging", "kubectl logs web-1 -n staging > /tmp/x", "kubectl logs $(id) -n staging",
    "kubectl logs `id` -n staging", "kubectl logs web-1 -n staging && rm -rf x", "make test & rm x", "make test\nrm x",
    "PATH=/evil make test", "make test $X", "make test ~/x", 'make "te$X"', "cat .env", "make test || kubectl delete pod x", "", ";",
    "cat <(rm x) && rm y".replace("cat ", "make "), "eval ls", "sh -c ls",
  ])("asks: %s", (c) => expect(bash(c)).toBe("ask"));

  it.each(["ls -la", "cat src/a.ts", "grep -ril cache . | head -50", "git ls-files; ls -A .", "cat src/*.ts", "find . -name '*.ts'"])(
    "points to the file tools: %s", (c) => expect(bash(c)).toBe("redirect"));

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
    expect(exactPatterns({ tool: "Bash", input: { command: "git status && kubectl get pods" } })).toEqual(["kubectl get pods"]);
    expect(exactPatterns({ tool: "Bash", input: { command: "kubectl get $X" } })).toBeUndefined();
    expect(exactPatterns({ tool: "Bash", input: { command: "echo '*'" } })).toBeUndefined();
  });
});

describe("files", () => {
  it("reads project files, and asks for secrets, links out and other folders", () => {
    expect(decide("Read", { file_path: join(folder, "src/a.ts") })).toBe("allow");
    for (const f of [".env", "harmless.txt", "link.txt", "../outside.txt", "/etc/passwd", "new/../../outside.txt"])
      expect(decide("Read", { file_path: f }), f).toBe("ask");
  });
  it("searches always skip secret files, whatever glob is asked for", () => {
    const v = judge({ tool: "Grep", input: { pattern: "KEY", glob: ".env*" } }, rules);
    expect(v).toMatchObject({ decision: "allow", updatedInput: { pattern: "KEY", glob: expect.stringMatching(/^\.env\* .*!\*\*\/\.env /) } });
    expect(decide("Grep", { pattern: "x", path: ".env" })).toBe("ask");
    expect(decide("Grep", { pattern: "x", path: "/etc" })).toBe("ask");
    expect(decide("Glob", { pattern: "../**" })).toBe("ask");
    expect(decide("Glob", { pattern: "**/*.ts" })).toBe("allow");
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
  it.each([".env", ".env.local", "prod.env", "a/b/server.key", "id_rsa", "~/.aws/config", "credentials.json", "terraform.tfstate", "HEAD:.env"])(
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
