import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { listFolder, listShared, locate, readForSending, type FileRules } from "../src/client/files.ts";

const root = mkdtempSync(join(tmpdir(), "agentpost-files-"));
const folder = join(root, "shop");
const put = (path: string, text = "x") => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
};
mkdirSync(folder);
execFileSync("git", ["init", "-q"], { cwd: folder });
put(".gitignore", "local/\n*.override.yml\n.env*\nnode_modules/\n*.pem\nlink*\n");
put("local/app.json", "{}");
put("local/prod-db.json", "{}");
put("local/tokens.txt", "DB_PASSWORD=hunter2hunter2");
put("a.override.yml");
put(".env", "x");
put(".env.example", "API_KEY=");
put("server.pem");
put("node_modules/x/index.js");
put("src/a.ts");
writeFileSync(join(root, "outside.txt"), "x");
symlinkSync(join(root, "outside.txt"), join(folder, "link-out"));
symlinkSync(join(folder, "server.pem"), join(folder, "link-pem"));

const rules = (r: Partial<FileRules> = {}): FileRules => ({ folders: [folder], share: [], ask: [], never: [], ...r });
const decide = async (path: string, r?: Partial<FileRules>) => (await readForSending(locate(path, rules(r)), rules(r))).verdict.decision;

describe("files", () => {
  it.each([
    ["local/app.json", {}, "send"], ["a.override.yml", {}, "send"],
    [".env", {}, "ask"], ["server.pem", {}, "ask"], ["link-out", {}, "ask"], ["../outside.txt", {}, "ask"], ["src/a.ts", {}, "ask"],
    ["local/tokens.txt", {}, "ask"],
    ["local/prod-db.json", { ask: ["local/prod-*"] }, "ask"],
    ["local/prod-db.json", { ask: ["local/prod-*"], share: ["local/**"] }, "ask"],
    ["local/app.json", { share: ["*.override.yml"] }, "ask"], ["local/app.json", { share: ["local/**"] }, "send"],
    ["server.pem", { never: ["**/*.pem"], share: ["server.pem"] }, "never"], ["link-pem", { never: ["*.pem"] }, "never"],
    ["link-pem", { never: ["link-*"] }, "never"], ["nothing.pem", { never: ["*.pem"] }, "never"],
    [".env.example", { share: [".env*"] }, "ask"], [".env.example", { share: [".env.example"] }, "send"], [".env", { share: ["*"] }, "ask"],
  ] as [string, Partial<FileRules>, string][])("%s with %j: %s", async (path, r, want) => expect(await decide(path, r)).toBe(want));

  it("lists what can be found, without dependencies and tracked files", async () => {
    const list = await listFolder(folder, rules({ never: ["*.pem"] }));
    const by = Object.fromEntries(list.map((f) => [f.path, f.decision]));
    expect(by).toMatchObject({ "local/app.json": "send", ".env": "ask", "server.pem": "never" });
    expect(Object.keys(by).some((p) => p.includes("node_modules") || p === "src/a.ts")).toBe(false);
  });
  it("applies the rules before the limit, and says when names are left out", async () => {
    const many = join(root, "many");
    mkdirSync(join(many, "gen"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: many });
    writeFileSync(join(many, ".gitignore"), "gen/\n");
    const add = (name: string) => writeFileSync(join(many, "gen", name), "x");
    for (let i = 0; i < 2100; i++) add(`a${i}.pem`);
    for (let i = 0; i < 5000; i++) add(`f${i}.json`);
    const list = async () => {
      const { files, cut } = await listShared(rules({ folders: [many], never: ["*.pem"] }));
      return [files.filter((f) => f.decision !== "never").length, cut];
    };
    expect(await list()).toEqual([5000, false]);
    add("z.json");
    expect(await list()).toEqual([5000, true]);
  }, 30_000);
  it("explains missing files and folders", async () => {
    await expect(decide("nope.txt")).rejects.toThrow(/no such file/);
    await expect(decide("local")).rejects.toThrow(/not a file/);
  });
});
