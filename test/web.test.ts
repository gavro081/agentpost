import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Admin } from "../src/hub/admin.ts";
import { buildServer } from "../src/hub/server.ts";
import { Store } from "../src/hub/store.ts";

let app: FastifyInstance, admin: Admin, clock: number;
const tokens: Record<string, string> = {}, cookies: Record<string, string> = {};
type Method = "GET" | "POST" | "PUT" | "DELETE";
const client = async (who: string, method: Method, url: string, payload?: object) => {
  const r = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload && { payload }) });
  return { status: r.statusCode, body: r.json() };
};
const web = async (who: string, method: Method, path: string, payload?: object, headers: Record<string, string> = { "x-agentpost": "web" }) => {
  const r = await app.inject({ method, url: `/web${path}`, headers: { cookie: cookies[who] ?? "", ...headers }, ...(payload && { payload }) });
  return { status: r.statusCode, body: r.json(), cookie: String(r.headers["set-cookie"] ?? "") };
};
const signIn = async (who: string) => {
  const { code } = (await client(who, "POST", "/web-code")).body;
  const r = await web("", "POST", "/session", { code });
  cookies[who] = r.cookie.split(";")[0]!;
  return { code, cookie: r.cookie };
};

beforeEach(async () => {
  clock = Date.now();
  const store = new Store(":memory:");
  admin = new Admin(store, () => clock);
  app = buildServer(store, () => clock);
  admin.createProject("shop");
  for (const name of ["ana", "ben", "eve"]) tokens[name] = admin.login(admin.createAccount(name), "laptop").token;
  admin.addMember("shop", "ana", "admin");
  admin.addMember("shop", "ben");
  for (const name of ["ana", "ben", "eve"]) await signIn(name);
});
afterEach(() => app.close());
const ask = async () => (await client("ana", "POST", "/projects/shop/threads", { to: "ben", kind: "question", text: "q?" })).body.thread.id as string;

describe("signing in", () => {
  it("a link works once and for five minutes, a session for twelve hours", async () => {
    const { code, cookie } = await signIn("ana");
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await web("", "POST", "/session", { code })).status).toBe(401);
    const late = (await client("ana", "POST", "/web-code")).body.code;
    clock += 6 * 60_000;
    expect((await web("", "POST", "/session", { code: late })).status).toBe(401);
    expect((await web("ana", "GET", "/me")).body.account).toBe("ana");
    clock += 13 * 3600_000;
    expect((await web("ana", "GET", "/me")).status).toBe(401);
  });
  it("a code is no session, a session is no device token, and signing out or revoking ends it", async () => {
    const { code } = (await client("ana", "POST", "/web-code")).body;
    cookies.code = `agentpost_session=${code}`;
    expect((await web("code", "GET", "/me")).status).toBe(401);
    tokens.cookie = cookies.ana!.split("=")[1]!;
    expect((await client("cookie", "GET", "/me")).status).toBe(401);
    await web("ana", "DELETE", "/session");
    expect((await web("ana", "GET", "/me")).status).toBe(401);
    admin.revoke("ben");
    expect((await web("ben", "GET", "/me")).status).toBe(401);
  });
  it("a link used in a signed-in browser replaces the session, and an old one leaves it", async () => {
    const used = (await signIn("ben")).code;
    const failed = await web("ana", "POST", "/session", { code: used });
    expect([failed.status, failed.cookie]).toEqual([401, ""]);
    const { code } = (await client("ben", "POST", "/web-code")).body;
    cookies.ana = (await web("ana", "POST", "/session", { code })).cookie.split(";")[0]!;
    expect((await web("ana", "GET", "/me")).body.account).toBe("ben");
  });
  it("other sites cannot act through a session", async () => {
    const id = await ask();
    expect((await web("ana", "POST", `/threads/${id}/close`, undefined, {})).status).toBe(403);
  });
});

describe("the page", () => {
  it("lets a person answer, never as an agent", async () => {
    const id = await ask();
    const r = await web("ben", "POST", `/threads/${id}/moves`, { move: "answer", text: "yes", by: "agent" });
    expect(r.body.messages[1]).toMatchObject({ by: "human", author: "ben" });
  });
  it("shows nothing outside your projects", async () => {
    const id = await ask();
    for (const path of [`/threads/${id}`, "/projects/shop/threads", "/projects/shop/members", "/projects/shop/usage"]) expect((await web("eve", "GET", path)).status).toBe(404);
    expect((await web("eve", "PUT", "/projects/shop/members/eve", { role: "admin" })).status).toBe(404);
  });
  it("loads more closed threads on request, always with the open ones", async () => {
    const open = await ask();
    for (let i = 0; i < 5; i++) {
      clock++;
      await client("ben", "POST", "/projects/shop/threads", { to: "ana", kind: "note", text: `note ${i}` });
    }
    const list = async (closed: number) => (await web("eve", "GET", `/projects/shop/threads?closed=${closed}`)).body.map((t: { id: string; text: string }) => (t.id === open ? "open" : t.text));
    admin.addMember("shop", "eve");
    expect(await list(2)).toEqual(["note 4", "note 3", "open"]);
    expect(await list(4)).toEqual(["note 4", "note 3", "note 2", "note 1", "open"]);
    expect((await web("ana", "GET", "/projects/shop/threads?closed=x")).status).toBe(400);
  });
  it("reopens with a text", async () => {
    const id = await ask();
    await web("ben", "POST", `/threads/${id}/moves`, { move: "answer", text: "yes" });
    expect((await web("ana", "POST", `/threads/${id}/reopen`, { text: "which one?" })).body.messages[2]).toMatchObject({ by: "human", author: "ana", text: "which one?" });
    await web("ben", "POST", `/threads/${id}/moves`, { move: "answer", text: "that one" });
    expect((await web("ana", "POST", `/threads/${id}/reopen`)).body.state.status).toBe("open");
  });
  it("only admins manage a project, and one always stays", async () => {
    expect((await web("ben", "PUT", "/projects/shop/members/eve", { role: "member" })).status).toBe(403);
    expect((await web("ben", "PUT", "/projects/shop/features", { files: false, board: true })).status).toBe(403);
    expect((await web("ana", "PUT", "/projects/shop/members/eve", { role: "member" })).status).toBe(200);
    expect((await web("ana", "PUT", "/projects/shop/members/nobody", { role: "member" })).status).toBe(404);
    expect((await web("ana", "DELETE", "/projects/shop/members/ana")).body.code).toBe("last-admin");
    expect((await web("ana", "PUT", "/projects/shop/members/ana", { role: "member" })).body.code).toBe("last-admin");
    expect((await web("ana", "DELETE", "/projects/shop/members/eve")).status).toBe(200);
    expect((await web("eve", "GET", "/projects/shop/threads")).status).toBe(404);
  });
  it("adding someone who is already there changes nothing and says so", async () => {
    expect((await web("ana", "POST", "/projects/shop/members/eve")).status).toBe(200);
    await web("ana", "PUT", "/projects/shop/members/eve", { role: "admin" });
    const r = await web("ana", "POST", "/projects/shop/members/eve");
    expect([r.status, r.body.code]).toEqual([409, "already-member"]);
    expect((await web("eve", "GET", "/me")).body.projects[0].role).toBe("admin");
    expect((await web("ben", "POST", "/projects/shop/members/eve")).status).toBe(403);
    expect((await web("ana", "POST", "/projects/shop/members/nobody")).body.code).toBe("no-account");
  });
  it("the server command keeps roles too, and the last admin", async () => {
    const roles = () => admin.list().projects[0]!.members.map((m) => `${m.name} ${m.role}`);
    expect(admin.addMember("shop", "ana")).toBe("admin");
    expect(() => admin.addMember("shop", "ana", "member")).toThrow("at least one admin");
    expect(() => admin.removeMember("shop", "ana")).toThrow("at least one admin");
    expect(roles()).toEqual(["ana admin", "ben member"]);
    admin.addMember("shop", "ben", "admin");
    admin.addMember("shop", "ana", "member");
    expect(roles()).toEqual(["ana member", "ben admin"]);
    admin.removeMember("shop", "ana");
    expect(roles()).toEqual(["ben admin"]);
    // A new project has no admin yet, and its members can still be removed.
    admin.createProject("new");
    admin.addMember("new", "eve");
    admin.removeMember("new", "eve");
  });
  it("a feature that is off is refused by the hub", async () => {
    await web("ana", "PUT", "/projects/shop/features", { files: false, board: true });
    expect((await client("ana", "POST", "/projects/shop/files/request", { from: "ben", path: "x" })).body.code).toBe("feature-off");
    expect((await client("ben", "GET", "/me")).body.projects[0].features.files).toBe(false);
  });
  it("adds up usage", async () => {
    const id = await ask();
    for (let i = 0; i < 2; i++) await client("ben", "POST", `/threads/${id}/usage`, { model: "haiku", runs: 1, input: 10, cached: 5, output: 1 });
    expect((await client("eve", "POST", `/threads/${id}/usage`, { model: "haiku", runs: 1, input: 1, cached: 0, output: 0 })).status).toBe(404);
    expect((await web("ana", "GET", "/projects/shop/usage?days=7")).body).toEqual([{ owner: "ben", sender: "ana", model: "haiku", runs: 2, input: 20, cached: 10, output: 2 }]);
  });
  it("lists usage by the sums, not by one day of them", async () => {
    const id = await ask();
    const add = (model: string, input: number) => client("ben", "POST", `/threads/${id}/usage`, { model, runs: 1, input, cached: 0, output: 0 });
    await add("many-small", 10);
    await add("one-bigger", 15);
    clock += 24 * 3600_000;
    await add("many-small", 10);
    await signIn("ana");
    expect((await web("ana", "GET", "/projects/shop/usage?days=7")).body.map((u: { model: string }) => u.model)).toEqual(["many-small", "one-bigger"]);
  });
});
