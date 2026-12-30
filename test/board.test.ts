import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Admin } from "../src/hub/admin.ts";
import { Hub, type Caller } from "../src/hub/service.ts";
import { Store } from "../src/hub/store.ts";
import { SendBody, type WorkItem } from "../src/shared/api.ts";
import { currentWork } from "../src/client/work.ts";
import { ask, person, until, useHub, type Person } from "./support.ts";

const DAY = 24 * 3600_000;

describe("the hub's board", () => {
  let hub: Hub, admin: Admin, clock: number, c: Record<string, Caller>;
  const report = (who: string, branch: string, paths: string[], repo = "shop") => hub.board.report(c[who]!, "shop", { items: paths.length ? [{ repo, branch, paths, changed: clock }] : [] });
  const events = (who: string) => hub.events(c[who]!, 0).filter((e) => e.type === "overlap").length;
  beforeEach(() => {
    clock = 1_800_000_000_000;
    const store = new Store(":memory:");
    admin = new Admin(store, () => clock);
    hub = new Hub(store, () => clock);
    admin.createProject("shop");
    c = {};
    for (const n of ["ana", "ben", "eve"]) {
      c[n] = hub.authenticate(admin.login(admin.createAccount(n), "laptop").token)!;
      if (n !== "eve") admin.addMember("shop", n, n === "ana" ? "admin" : "member");
    }
  });

  it("warns both people once, and again only when files are added", () => {
    report("ana", "a", ["x.ts", "y.ts", "package-lock.json"]);
    report("ben", "b", ["z.ts", "package-lock.json"]);
    expect(events("ana")).toBe(0);
    report("ben", "b", ["y.ts"]);
    report("ben", "b", ["y.ts"]);
    expect([events("ana"), events("ben")]).toEqual([1, 1]);
    expect(hub.board.overlaps(c.ana!, "shop")[0]).toMatchObject({ mine: { person: "ana" }, theirs: { person: "ben" }, paths: ["y.ts"] });
    report("ben", "b", ["x.ts", "y.ts"]);
    expect(events("ana")).toBe(2);
    report("ben", "b", ["z.ts"]);
    expect(hub.board.overlaps(c.ana!, "shop")).toEqual([]);
  });
  it("does not warn for the same branch, another repo, old work or finished work", () => {
    report("ana", "a", ["x.ts"]);
    report("ben", "a", ["x.ts"]);
    report("ben", "b", ["x.ts"], "other");
    clock += 4 * DAY;
    report("ben", "c", ["x.ts"]);
    expect(events("ana")).toBe(0);
    expect(hub.board.list(c.ben!, "shop").find((w) => w.person === "ana")!.stale).toBe(true);
    report("ana", "a", ["x.ts"]);
    expect(events("ana")).toBe(1);
    const mine = hub.board.list(c.ana!, "shop").find((w) => w.person === "ana")!;
    hub.board.update(c.ana!, "shop", mine.id, { status: "done" });
    report("ana", "a", ["x.ts"]);
    expect(hub.board.overlaps(c.ana!, "shop")).toEqual([]);
  });
  it("drops undeclared work that is gone, and keeps declared work", () => {
    report("ana", "a", ["x.ts"]);
    report("ana", "a", []);
    expect(hub.board.list(c.ana!, "shop")).toEqual([]);
    const { item } = hub.board.start(c.ana!, "shop", { repo: "shop", branch: "a", goal: "faster cart", areas: [] });
    report("ana", "a", ["x.ts"]);
    report("ana", "a", []);
    expect(hub.board.list(c.ana!, "shop")).toMatchObject([{ id: item.id, goal: "faster cart" }]);
  });
  it("keeps work that another device still has, and gives no device or item an old number", () => {
    const code = admin.invite("ana");
    c.desk = hub.authenticate(admin.login(code, "desk").token)!;
    report("ana", "a", ["x.ts"]);
    report("desk", "a", ["x.ts"]);
    const { id } = hub.board.list(c.ana!, "shop")[0]!;
    report("ana", "a", []);
    expect(hub.board.list(c.ana!, "shop")).toHaveLength(1);
    hub.publishNames(c.desk, "shop", { files: [{ path: "a", size: 1, changed: 1, ask: false }] });
    const page = hub.webCaller(hub.webSession(hub.webCode(c.desk)));
    expect(page).toBeDefined();
    const [mine, old] = [hub.webSession(hub.webCode(c.ana!)), hub.webSession(hub.webCode(c.desk))];
    admin.revoke("ana", "desk");
    expect([hub.webCaller(mine), hub.webCaller(old)]).toEqual([expect.anything(), undefined]);
    admin.addMember("shop", "eve");
    c.eve = hub.authenticate(admin.login(admin.invite("eve"), "phone").token)!;
    expect(c.eve.device).toBeGreaterThan(c.desk.device);
    expect(hub.sharedNames(c.eve, "shop")).toEqual([]);
    report("eve", "e", []);
    expect(hub.board.list(c.ana!, "shop")).toHaveLength(1);
    report("ana", "a", ["x.ts"]);
    report("ana", "a", []);
    report("ana", "b", ["x.ts"]);
    expect(hub.board.list(c.ana!, "shop")[0]!.id).toBeGreaterThan(id);
  });
  it("start shows what others do in that repo", () => {
    hub.board.start(c.ana!, "shop", { repo: "shop", branch: "a", goal: "faster cart", areas: ["cart"] });
    const r = hub.board.start(c.ben!, "shop", { repo: "shop", branch: "b", goal: "cart speed", areas: [] });
    expect(r.others).toMatchObject([{ person: "ana", goal: "faster cart" }]);
  });
  it("only owners change their work, and only members see the board", () => {
    const { item } = hub.board.start(c.ana!, "shop", { repo: "shop", branch: "a", goal: "g", areas: [] });
    expect(() => hub.board.update(c.ben!, "shop", item.id, { goal: "x" })).toThrow(/no such work item/);
    for (const f of [() => hub.board.list(c.eve!, "shop"), () => hub.board.overlaps(c.eve!, "shop"), () => report("eve", "e", ["x"])]) expect(f).toThrow();
    hub.setFeatures(c.ana!, "shop", { files: true, board: false, host: true, comments: false });
    expect(() => hub.board.list(c.ana!, "shop")).toThrow(/switched off/);
  });
  it("a removed member's work is no longer shown and causes no warning", () => {
    report("ana", "a", ["x.ts"]);
    hub.removeMember(c.ana!, "shop", "ben");
    admin.addMember("shop", "ben");
    report("ben", "b", ["x.ts"]);
    hub.removeMember(c.ana!, "shop", "ben");
    expect(hub.board.list(c.ana!, "shop").map((w) => w.person)).toEqual(["ana"]);
    expect(hub.board.overlaps(c.ana!, "shop")).toEqual([]);
  });
  it("a note about work goes to its owner and stays attached", () => {
    const { item } = hub.board.start(c.ana!, "shop", { repo: "shop", branch: "a", goal: "g", areas: [] });
    const { thread } = hub.send(c.ben!, "shop", SendBody.parse({ kind: "note", text: "mind the cache", work: item.id }));
    expect(thread).toMatchObject({ to: "ana", work: { id: item.id, goal: "g", branch: "a" } });
    expect(hub.board.list(c.ana!, "shop")[0]!.notes).toEqual([thread.id]);
  });
});

describe("with clients", () => {
  useHub();
  const git = (p: Person, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: p.folder, encoding: "utf8" }).trim();
  const start = async (name: string, branch: string) => {
    const p = await person(name);
    git(p, "checkout", "-qb", "main");
    write(p, "src/a.ts", "1");
    git(p, "add", "-A");
    git(p, "commit", "-qm", "first");
    git(p, "checkout", "-qb", branch);
    return p;
  };
  const write = (p: Person, file: string, text: string) => {
    mkdirSync(dirname(join(p.folder, file)), { recursive: true });
    writeFileSync(join(p.folder, file), text);
  };
  const call = <T>(p: Person, method: string, params = {}) => p.daemon.handle(method, { cwd: p.folder, ...params }) as Promise<T>;

  it("finds committed, changed, deleted and new files, but no ignored ones", async () => {
    const p = await start("ana", "feature");
    expect(currentWork(p.folder)).toBeUndefined();
    write(p, "ü b.ts", "1");
    git(p, "add", "-A");
    git(p, "commit", "-qm", "second");
    write(p, ".gitignore", "tmp/\n");
    write(p, "tmp/x", "1");
    write(p, "new.ts", "1");
    execFileSync("rm", [join(p.folder, "src/a.ts")]);
    const work = currentWork(join(p.folder, "."))!;
    expect(work).toMatchObject({ repo: "shop", branch: "feature", paths: [".gitignore", "new.ts", "src/a.ts", "ü b.ts"] });
    expect(Math.abs(work.changed - Date.now())).toBeLessThan(10_000);
  });
  it("tells both sides about an overlap without anyone declaring work", async () => {
    const [ana, ben] = [await start("ana", "a"), await start("ben", "b")];
    write(ana, "src/a.ts", "2");
    write(ben, "src/a.ts", "3");
    for (const p of [ana, ben]) await p.daemon.checkAll();
    await until(() => ana.notices.find((n) => n.startsWith("ben changes the same files")));
    await until(() => ben.notices.find((n) => n.startsWith("ana changes the same files")));
    const news = await call<string>(ana, "next_turn", { session: "s", prompt: "go on" });
    expect(news).toMatch(/ben is changing the same files as you on another branch: src\/a\.ts/);
    expect(await call<string>(ana, "next_turn", { session: "s", prompt: "go on" })).toBe("");
  });
  it("declares, updates and finishes work, and reminds once per branch", async () => {
    const [ana, ben] = [await start("ana", "a"), await start("ben", "b")];
    const first = () => call<{ hold: boolean; text: string } | undefined>(ana, "editing");
    expect(await first()).toMatchObject({ hold: false, text: expect.stringMatching(/start_work/) });
    expect(await first()).toBeUndefined();
    await call(ana, "start_work", { goal: "faster cart" });
    const { others } = await call<{ others: WorkItem[] }>(ben, "start_work", { goal: "cart speed" });
    expect(others.map((w) => w.goal)).toEqual(["faster cart"]);
    expect(await call(ben, "editing")).toBeUndefined();
    git(ben, "checkout", "-qb", "b2");
    expect(await call(ben, "editing")).toMatchObject({ hold: true, text: expect.stringMatching(/ana.*faster cart/) });
    expect(await call(ben, "editing")).toBeUndefined();
    const { thread } = await ask(ben, undefined as never, "we both do this; shall I stop?", { work: others[0]!.id, wait: 0 });
    expect(thread).toMatchObject({ to: "ana", work: { branch: "a" } });
    await call(ana, "update_work", { status: "done" });
    expect((await call<WorkItem[]>(ben, "list_work")).map((w) => w.person)).toEqual(["ben"]);
  });
});
