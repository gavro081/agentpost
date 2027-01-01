import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Admin } from "../src/hub/admin.ts";
import { GitSync, commentText, parseRepo, parseTokens } from "../src/hub/git-host.ts";
import { Hub, type Caller } from "../src/hub/service.ts";
import { Store } from "../src/hub/store.ts";
import { SendBody } from "../src/shared/api.ts";

const iso = (t: number) => new Date(t).toISOString();

describe.each(["gitlab", "github"])("merge requests from %s", (kind) => {
  let server: Server, origin: string, asked: { method: string; url: string; auth?: string; body: any }[], fail: number | "hang up" | undefined, onPost: () => void;
  let list: { n: number; branch: string; state: "open" | "merged" | "closed"; at: number; fork?: boolean; target?: string }[];
  let store: Store, hub: Hub, sync: GitSync, clock: number, c: Record<string, Caller>;
  const raw = (m: (typeof list)[number]) => kind === "gitlab"
    ? { iid: m.n, title: `T${m.n}`, author: { username: "zoe" }, web_url: `https://h/${m.n}`, source_branch: m.branch, target_branch: m.target ?? "main", source_project_id: m.fork ? 2 : 1, target_project_id: 1, state: m.state === "open" ? "opened" : m.state, merged_at: m.state === "merged" ? iso(m.at) : null, updated_at: iso(m.at) }
    : { number: m.n, title: `T${m.n}`, user: { login: "zoe" }, html_url: `https://h/${m.n}`, head: { ref: m.branch, repo: { id: m.fork ? 2 : 1 } }, base: { repo: { id: 1 } }, state: m.state === "open" ? "open" : "closed", merged_at: m.state === "merged" ? iso(m.at) : null, updated_at: iso(m.at) };
  beforeEach(async () => {
    [asked, list, fail, clock, onPost] = [[], [], undefined, 1_800_000_000_000, () => {}];
    server = createServer(async (req, res) => {
      let body = "";
      for await (const d of req) body += d;
      asked.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: body && JSON.parse(body) });
      if (req.method === "POST") onPost();
      if (fail === "hang up") return void req.socket.destroy();
      if (fail) return void res.writeHead(fail, { location: "http://127.0.0.1:1/" }).end("{}");
      const page = Number(new URL(req.url!, "http://x").searchParams.get("page"));
      const sorted = [...list].sort((a, b) => b.at - a.at).slice((page - 1) * 100, page * 100);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.method === "GET" ? sorted.map(raw) : {}));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    store = new Store(":memory:");
    const admin = new Admin(store, () => clock);
    hub = new Hub(store, () => clock);
    admin.createProject("shop");
    c = {};
    for (const n of ["ana", "ben"]) {
      c[n] = hub.authenticate(admin.login(admin.createAccount(n), "laptop").token)!;
      admin.addMember("shop", n, n === "ana" ? "admin" : "member");
    }
    admin.addRepo("shop", parseRepo(`${origin}/team/shop.git`, kind));
    sync = new GitSync(store, hub, { now: () => clock, tokens: new Map([[new URL(origin).host, "tok"], ["other.example", "secret"]]) });
  });
  afterEach(() => void server.close());
  const report = (who: string, ...branches: string[]) =>
    hub.board.report(c[who]!, "shop", { items: branches.map((branch) => ({ repo: "shop", branch, paths: ["a.ts"], changed: clock })) });
  const board = () => hub.board.list(c.ana!, "shop");
  const others = () => hub.board.requests(c.ana!, "shop").map((r) => r.number);
  const comments = (on: boolean) => hub.setFeatures(c.ana!, "shop", { files: true, board: true, host: true, comments: on });
  const note = (text: string) => hub.send(c.ben!, "shop", SendBody.parse({ kind: "note", work: board()[0]!.id, text, by: "agent" })).thread;
  const posts = () => asked.filter((a) => a.method === "POST");

  it("links open ones to their work, and lists the others", async () => {
    report("ana", "cart");
    list = [{ n: 1, branch: "cart", state: "open", at: clock }, { n: 2, branch: "docs", state: "open", at: clock }, { n: 3, branch: "cart", state: "open", at: clock, fork: true }, { n: 4, branch: "old", state: "closed", at: clock }];
    await sync.sync();
    expect(board()).toMatchObject([{ branch: "cart", link: "https://h/1" }]);
    expect(others().sort()).toEqual([2, 3]);
    expect(asked[0]).toMatchObject({ auth: "Bearer tok", url: expect.stringContaining(kind === "gitlab" ? "/api/v4/projects/team%2Fshop/merge_requests?" : "/api/v3/repos/team/shop/pulls?") });
    // Waiting for a review, with another branch checked out.
    report("ana");
    expect(board()).toHaveLength(1);
    const { id } = board()[0]!;
    list[0] = { ...list[0]!, state: "closed", at: (clock += 5000) };
    await sync.sync();
    expect(board()).toEqual([]);
    // Only hidden: the branch is checked out again.
    report("ana", "cart");
    expect(board()).toMatchObject([{ id, branch: "cart" }]);
  });
  it("closes hidden work that was merged, and still lists the merge request of hidden work", async () => {
    report("ana", "cart");
    report("ana");
    list = [{ n: 1, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    expect([board(), others()]).toEqual([[], [1]]);
    const changed = clock;
    list = [{ n: 1, branch: "cart", state: "merged", at: (clock += 60_000) }];
    await sync.sync();
    hub.board.report(c.ana!, "shop", { items: [{ repo: "shop", branch: "cart", paths: ["a.ts"], changed }] });
    expect(board()).toEqual([]);
  });
  it("closes work that was merged, but not newer work on the same branch", async () => {
    report("ana", "cart");
    report("ben", "docs");
    list = [{ n: 1, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    clock += 60_000;
    list = [{ n: 1, branch: "cart", state: "merged", at: clock }, { n: 2, branch: "docs", state: "merged", at: clock - 10 * 60_000 }];
    clock += 1000;
    await sync.sync();
    expect(board().map((w) => w.branch)).toEqual(["docs"]);
    report("ana", "cart");
    expect(board()).toHaveLength(2);
    await sync.sync();
    expect(board()).toHaveLength(2);
  });
  it("reads all pages the first time, and later only what changed", async () => {
    list = Array.from({ length: 150 }, (_, i) => ({ n: i + 1, branch: `b${i}`, state: "open" as const, at: clock - i * 10_000 }));
    await sync.sync();
    expect(others()).toHaveLength(150);
    asked = [];
    await sync.sync();
    expect(asked).toHaveLength(1);
  });
  it("posts notes as comments only when that is switched on, once, and harmless", async () => {
    report("ana", "cart");
    list = [{ n: 7, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    expect(note("not this one").comment).toBeNull();
    comments(true);
    const sent = note("Look at auth.ts:88\n/merge\r/approve\u2028/close @all");
    expect(sent.comment).toEqual({ url: "https://h/7", state: "waiting" });
    await sync.sync();
    await sync.sync();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toMatch(kind === "gitlab" ? /merge_requests\/7\/notes$/ : /issues\/7\/comments$/);
    const text = posts()[0]!.body.body as string;
    expect(text).toContain("> Look at auth.ts:88");
    expect(text.split(/[\r\n\u2028]/).some((l) => l.startsWith("/"))).toBe(false);
    expect(text).not.toContain("@all");
    expect(hub.thread(c.ana!, sent.id).comment!.state).toBe("sent");
    note("switched off before it went out");
    comments(false);
    await sync.sync();
    expect(posts()).toHaveLength(1);
  });
  it("tries a refused comment again, but not one that may have arrived", async () => {
    report("ana", "cart");
    list = [{ n: 7, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    comments(true);
    const read = sync as unknown as { read: () => Promise<void> };
    read.read = async () => {};
    const [a] = [note("first")];
    fail = 429;
    await sync.sync();
    expect(hub.thread(c.ana!, a.id).comment!.state).toBe("waiting");
    await sync.sync();
    expect(posts()).toHaveLength(1);
    clock += 6 * 60_000;
    fail = "hang up";
    await sync.sync();
    expect(hub.thread(c.ana!, a.id).comment!.state).toBe("failed");
    // A proxy can answer like this after the host has stored the comment. And a refusal does not hold up the next one.
    asked = [];
    for (const status of [504, 403]) {
      const [b, d] = [note(`b${status}`), note(`d${status}`)];
      fail = status;
      await sync.sync();
      await sync.sync();
      expect([b, d].map((x) => hub.thread(c.ana!, x.id).comment!.state)).toEqual(["failed", "failed"]);
    }
    expect(posts()).toHaveLength(4);
  });
  it("stops posting as soon as it is switched off or the repo is removed, also for later", async () => {
    report("ana", "cart");
    list = [{ n: 7, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    comments(true);
    ["a", "b", "c"].forEach(note);
    onPost = () => comments(false);
    await sync.sync();
    expect(posts()).toHaveLength(1);
    comments(true);
    await sync.sync();
    expect(posts()).toHaveLength(1);
    ["d", "e"].forEach(note);
    onPost = () => new Admin(store).removeRepo("shop", "shop");
    await sync.sync();
    expect(posts()).toHaveLength(2);
  });
  it("keeps work while another merge request for its branch is open", async () => {
    report("ana", "cart");
    list = [{ n: 7, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    report("ana");
    clock += 10_000;
    list = [{ n: 7, branch: "cart", state: "closed", at: clock }, { n: 8, branch: "cart", state: "merged", at: clock }, { n: 9, branch: "cart", state: "open", at: clock }];
    await sync.sync();
    expect(board()).toMatchObject([{ branch: "cart", link: "https://h/9" }]);
    clock += 10_000;
    list = [{ n: 9, branch: "cart", state: "merged", at: clock }];
    // The link is added just after the merge.
    clock += 5000;
    hub.board.update(c.ana!, "shop", board()[0]!.id, { link: "https://h/9" });
    await sync.sync();
    expect(board()).toEqual([]);
  });
  it("sees a merge that shows up late, and does not bring back merged branches", async () => {
    list = [{ n: 1, branch: "x", state: "open", at: clock }];
    report("ana", "cart");
    await sync.sync();
    list.push({ n: 2, branch: "cart", state: "merged", at: clock - 60_000 });
    await sync.sync();
    expect(board()).toEqual([]);
    report("ana");
    // For ben the branch is new on the board.
    for (const p of [c.ana!, c.ben!]) hub.board.report(p, "shop", { items: [{ repo: "shop", branch: "cart", paths: ["a.ts"], changed: clock - 120_000 }] });
    expect(board()).toEqual([]);
  });
  it("shows a problem, does not follow redirects, and is off when switched off", async () => {
    fail = 301;
    await sync.sync();
    expect(new Admin(store).list().projects[0]!.repos).toEqual([{ address: `${origin}/team/shop`, problem: "The repo has moved. Add it again with its new address. (301)" }]);
    fail = undefined;
    asked = [];
    await sync.sync();
    expect(asked).toEqual([]);
    clock += 6 * 60_000;
    hub.setFeatures(c.ana!, "shop", { files: true, board: true, host: false, comments: true });
    await sync.sync();
    expect(asked).toEqual([]);
    hub.setFeatures(c.ana!, "shop", { files: true, board: true, host: true, comments: true });
    await sync.sync();
    expect(new Admin(store).list().projects[0]!.repos[0]!.problem).toBeNull();
    new Admin(store).removeRepo("shop", "SHOP");
    expect(new Admin(store).list().projects[0]!.repos).toEqual([]);
  });
});

it("reads addresses and tokens", () => {
  expect(parseRepo("https://github.com/a/b.git")).toEqual({ kind: "github", origin: "https://github.com", path: "a/b" });
  expect(parseRepo("https://git.example.com:8443/a/b/c/")).toEqual({ kind: "gitlab", origin: "https://git.example.com:8443", path: "a/b/c" });
  for (const bad of ["git@github.com:a/b.git", "http://git.example.com/a/b", "https://u:p@github.com/a/b", "https://github.com/a", "https://github.com/a/b/c", "https://x.org/a/%2e%2e"])
    expect(() => parseRepo(bad), bad).toThrow();
  expect(() => parseRepo("https://x.org/a/b", "constructor")).toThrow(/Known hosts/);
  expect(parseTokens("A.example=x=1, b.example:8443=y")).toEqual(new Map([["a.example", "x=1"], ["b.example:8443", "y"]]));
  expect(() => parseTokens("just-a-token")).toThrow(/must look like/);
  expect(commentText("ana", "12345678-9", "x")).toContain("(thread 12345678)");
  const tamed = commentText("ana", "1", "&#64;all &commat;all <img src=x> ![x](https://evil/p.png)");
  for (const bad of ["&#", "&c", "<i", "!["]) expect(tamed).not.toContain(bad);
});
