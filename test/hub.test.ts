import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Admin } from "../src/hub/admin.ts";
import { buildServer } from "../src/hub/server.ts";
import { Store } from "../src/hub/store.ts";
import { LIMITS } from "../src/shared/rules.ts";

let store: Store, app: FastifyInstance, admin: Admin, clock: number;
const tokens: Record<string, string> = {};

const call = async (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json() };
};
const send = (who: string, to: string, text: string, extra = {}) =>
  call(who, "POST", "/projects/shop/threads", { to, text, kind: "question", ...extra });
const raw = (who: string, method: "GET" | "PUT" | "POST", url: string, payload?: Buffer) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/octet-stream" }, ...(payload && { payload }) });
const move = (who: string, id: string, m: string, by = "agent") => call(who, "POST", `/threads/${id}/moves`, { move: m, text: m, by });

beforeEach(() => {
  clock = 1_000_000;
  store = new Store(":memory:");
  admin = new Admin(store, () => clock);
  app = buildServer(store, () => clock);
  admin.createProject("shop");
  admin.createProject("other");
  for (const name of ["ana", "ben", "eve", "zed"]) {
    tokens[name] = admin.login(admin.createAccount(name), "laptop").token;
    admin.addMember(name === "eve" || name === "zed" ? "other" : "shop", name);
  }
});
afterEach(() => app.close());

describe("access", () => {
  it("an invite works once and expires", () => {
    const code = admin.invite("ana");
    admin.login(code, "desktop");
    expect(() => admin.login(code, "again")).toThrow(/used or expired/);
    const late = admin.invite("ana");
    clock += 8 * 24 * 3600 * 1000;
    expect(() => admin.login(late, "late")).toThrow(/expired/);
  });
  it("no or wrong token is refused", async () => {
    expect((await app.inject("/me")).statusCode).toBe(401);
    expect((await app.inject({ url: "/me", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
  });
  it("a revoked device is signed out", async () => {
    expect(admin.revoke("ana", "laptop")).toBe(1);
    expect((await call("ana", "GET", "/me")).status).toBe(401);
  });
  it("a device signs itself out, and another can take over its turn", async () => {
    tokens.ben2 = admin.login(admin.invite("ben"), "laptop").token;
    const id = (await send("ana", "ben", "q")).body.thread.id;
    await call("ben", "POST", `/threads/${id}/claim`);
    expect((await call("ben", "POST", "/sign-out")).status).toBe(200);
    expect((await call("ben", "GET", "/me")).status).toBe(401);
    expect((await call("ben2", "POST", `/threads/${id}/claim`)).body.claimed).toBe(true);
  });
  it("the same machine signed in again continues what the old device had", async () => {
    const report = (who: string, items: object[]) => call(who, "PUT", "/projects/shop/work", { items });
    const [ben2, desk] = [admin.login(admin.invite("ben"), "laptop").token, admin.login(admin.invite("ben"), "desk").token];
    Object.assign(tokens, { ben2, desk });
    const id = (await send("ana", "ben", "q")).body.thread.id;
    await call("ben", "POST", `/threads/${id}/claim`);
    const file = (await call("ben", "POST", "/projects/shop/files/request", { from: "ana", path: "a.json", reason: "" })).body.id;
    await report("ben", [{ repo: "shop", branch: "a", paths: ["x.ts"], changed: clock }]);
    expect((await call("ben", "POST", "/sign-out", { successor: ben2 })).status).toBe(200);
    expect((await call("desk", "POST", `/threads/${id}/claim`)).body.claimed).toBe(false);
    expect((await call("ben2", "POST", `/threads/${id}/claim`)).body.claimed).toBe(true);
    expect((await call("ben2", "GET", `/transfers/${file}`)).body.forThisDevice).toBe(true);
    // Undeclared work whose branch is gone is hidden, as if the old device had reported it.
    expect((await call("ana", "GET", "/projects/shop/work")).body).toHaveLength(1);
    await report("ben2", []);
    expect((await call("ana", "GET", "/projects/shop/work")).body).toEqual([]);
  });
  it("hands nothing over to another account", async () => {
    const id = (await send("ana", "ben", "q")).body.thread.id;
    await call("ben", "POST", `/threads/${id}/claim`);
    expect((await call("ben", "POST", "/sign-out", { successor: tokens.ana })).status).toBe(200);
    expect(store.one("SELECT claim_device FROM threads WHERE id = ?", id)!.claim_device).toBe(null);
    expect((await call("ana", "GET", "/me")).status).toBe(200);
  });
  it("someone outside the project sees and does nothing in it", async () => {
    const id = (await send("ana", "ben", "secret plan?")).body.thread.id;
    const attempts = await Promise.all([
      call("eve", "GET", `/threads/${id}`),
      call("eve", "GET", "/projects/shop/threads"),
      call("eve", "GET", "/projects/shop/members"),
      send("eve", "ben", "hi"),
      move("eve", id, "answer"),
      call("eve", "POST", `/threads/${id}/close`),
      call("eve", "POST", `/threads/${id}/reopen`),
      call("eve", "POST", `/threads/${id}/claim`),
      call("eve", "PUT", `/threads/${id}/activity`, { activity: "working" }),
      call("eve", "POST", "/projects/other/threads", { to: "zed", kind: "question", text: "x", parent: id }),
    ]);
    expect(attempts.map((a) => a.status)).toEqual([404, 404, 404, 404, 404, 404, 404, 404, 404, 404]);
    expect(JSON.stringify(attempts)).not.toContain("secret plan");
    // A thread that exists looks the same as one that does not.
    expect(attempts[0]!.body).toEqual((await call("eve", "GET", "/threads/nope")).body);
  });
  it("a removed member loses access to old threads", async () => {
    const id = (await send("ana", "ben", "q")).body.thread.id;
    admin.removeMember("shop", "ben");
    expect((await call("ben", "GET", `/threads/${id}`)).status).toBe(404);
    expect((await move("ben", id, "answer")).status).toBe(404);
  });
  it("another member can read and close, but not answer", async () => {
    admin.addMember("shop", "eve");
    const id = (await send("ana", "ben", "q")).body.thread.id;
    expect((await call("eve", "GET", `/threads/${id}`)).body.side).toBeNull();
    expect((await move("eve", id, "answer", "human")).status).toBe(403);
    expect((await call("eve", "POST", `/threads/${id}/close`)).body.status).toBe("closed");
  });
});

describe("threads", () => {
  it("ask and answer", async () => {
    const { thread } = (await send("ana", "ben", "Which env var?")).body;
    expect(thread).toMatchObject({ from: "ana", to: "ben", side: "sender", status: "queued, ben is offline" });
    const done = await call("ben", "POST", `/threads/${thread.id}/moves`, { move: "answer", text: "X", evidence: "a.ts:1" });
    expect(done.body).toMatchObject({ status: "answered", side: "receiver" });
    expect((await call("ana", "GET", `/threads/${thread.id}`)).body.messages[1]).toMatchObject({ author: "ben", text: "X", evidence: "a.ts:1" });
    expect((await move("ben", thread.id, "answer")).body.code).toBe("closed");
  });
  it("an agent told to keep chatting is stopped", async () => {
    const id = (await send("ana", "ben", "let us chat")).body.thread.id;
    let posted = 1;
    const refusals: string[] = [];
    for (let i = 0; i < 30; i++) {
      const [who, m] = i % 2 ? ["ana", "accept"] : ["ben", "counter"];
      const r = await move(who!, id, m!);
      if (r.status === 200) posted++;
      else refusals.push(r.body.code);
    }
    expect(posted).toBe(LIMITS.messages);
    expect(new Set(refusals)).toEqual(new Set(["waiting-on-human"]));
    // Opening more threads from inside this one does not help.
    expect((await send("ben", "ana", "new topic", { parent: id })).body.code).toBe("limit");
    expect((await call("ana", "GET", `/threads/${id}`)).body.status).toBe("limit reached, waiting for ana or ben");
    expect((await move("ana", id, "drop", "human")).body.status).toBe("dropped");
  });
  it("linked threads share the budget both ways", async () => {
    const id = (await send("ana", "ben", "q1")).body.thread.id;
    for (let i = 0; i < LIMITS.messages - 1; i++) expect((await send("ben", "ana", `sub ${i}`, { parent: id })).status).toBe(200);
    expect((await move("ben", id, "clarify")).body.status).toMatch(/^limit reached/);
  });
  it("an agent cannot get around the limit with new threads, a person can write", async () => {
    const codes = [];
    for (let i = 0; i < 14; i++) codes.push((await send("ana", "ben", `question ${i}`)).body.code);
    expect(codes.filter((c) => c === undefined)).toHaveLength(LIMITS.threadsPerHour);
    expect(codes.at(-1)).toBe("limit");
    expect((await send("ana", "ben", "from me", { by: "human" })).status).toBe(200);
    clock += 3600 * 1000;
    expect((await send("ana", "ben", "later")).status).toBe(200);
  });
  it("the same question returns the first thread, unless forced", async () => {
    const first = (await send("ana", "ben", "Which env var?")).body.thread.id;
    expect((await send("ana", "ben", "which  ENV var")).body).toMatchObject({ duplicate: true, thread: { id: first } });
    expect((await send("ana", "ben", "Which env var?", { force: true })).body.duplicate).toBe(false);
  });
  it("the same text about another repo or work item is not a duplicate", async () => {
    const work = async (branch: string) =>
      (await call("ben", "POST", "/projects/shop/work", { repo: "api", branch, goal: "g" })).body.item.id as number;
    const [one, two] = [await work("one"), await work("two")];
    const sent = async (extra: object) => (await send("ana", "ben", "mind the cache", { kind: "note", ...extra })).body;
    // Neither, a repo, another repo, and two work items in one repo.
    const cases = [{}, { repo: "api" }, { repo: "web" }, { repo: "api", work: one }, { repo: "api", work: two }];
    const ids: string[] = [];
    for (const about of cases) {
      const r = await sent(about);
      expect(r.duplicate).toBe(false);
      ids.push(r.thread.id);
    }
    for (const [i, about] of cases.entries()) expect(await sent(about)).toMatchObject({ duplicate: true, thread: { id: ids[i] } });
  });
  it("expires", async () => {
    const id = (await send("ana", "ben", "q")).body.thread.id;
    clock += LIMITS.agentWaitMs;
    expect((await call("ana", "GET", `/threads/${id}`)).body.status).toBe("expired");
    expect((await move("ben", id, "answer")).body.code).toBe("closed");
  });
  it("only one device claims a turn, until the claim runs out", async () => {
    tokens.ben2 = admin.login(admin.invite("ben"), "desktop").token;
    const id = (await send("ana", "ben", "q")).body.thread.id;
    const claim = async (who: string) => (await call(who, "POST", `/threads/${id}/claim`)).body.claimed;
    expect([await claim("ben"), await claim("ben2"), await claim("ben"), await claim("ana")]).toEqual([true, false, true, false]);
    expect((await call("ben2", "PUT", `/threads/${id}/activity`, { activity: "working" })).status).toBe(409);
    await call("ben", "PUT", `/threads/${id}/activity`, { activity: "working" });
    expect((await call("ana", "GET", `/threads/${id}`)).body.status).toBe("ben's agent is working on it");
    clock += 6 * 60 * 1000;
    expect(await claim("ben2")).toBe(true);
  });
  it("says what the agent is doing only while its client renews the claim", async () => {
    tokens.ben2 = admin.login(admin.invite("ben"), "desktop").token;
    const id = (await send("ana", "ben", "q")).body.thread.id;
    const status = async () => (await call("ana", "GET", `/threads/${id}`)).body.status;
    const renew = async () => {
      await call("ben", "POST", `/threads/${id}/claim`);
      await call("ben", "PUT", `/threads/${id}/activity`, { activity: "waiting for approval" });
    };
    // Once a minute for hours, as the client does.
    for (let i = 0; i < 180; i++) {
      await renew();
      clock += 60_000;
      expect(await status()).toBe("waiting for ben's approval");
    }
    clock += 5 * 60_000;
    expect(await status()).toBe("queued, ben is offline");
    expect((await call("ana", "GET", "/projects/shop/threads")).body[0].status).toBe("queued, ben is offline");
    // Another device that takes over has not done anything yet.
    await call("ben2", "POST", `/threads/${id}/claim`);
    expect(await status()).toBe("queued, ben is offline");
    clock += 6 * 60_000;
    await renew();
    expect(await status()).toBe("waiting for ben's approval");
  });
  it("lists every open thread, and the latest closed ones", async () => {
    const open = (await send("ana", "ben", "still open?")).body.thread.id;
    for (let i = 0; i < 210; i++) {
      clock++;
      expect((await send("ben", "ana", `note ${i}`, { kind: "note", by: "human" })).status).toBe(200);
    }
    const list = async (query: string) => (await call("ana", "GET", `/projects/shop/threads${query}`)).body as { id: string; text: string }[];
    expect((await list("")).map((t) => t.id)).toEqual([open]);
    const all = await list("?all");
    expect(all).toHaveLength(201);
    expect([all[0]!.text, all[199]!.text, all[200]!.id]).toEqual(["note 209", "note 10", open]);
  });
  it("reopening keeps what was wrong as a message of that person", async () => {
    const id = (await send("ana", "ben", "q")).body.thread.id;
    await move("ben", id, "answer");
    const reopen = (who: string, body?: object) => call(who, "POST", `/threads/${id}/reopen`, body);
    admin.addMember("shop", "eve");
    // It goes to ben's agent as part of ana's thread, so nobody else may write there.
    expect((await reopen("eve", { text: "do this" })).body.code).toBe("not-participant");
    expect((await reopen("ana", { text: "x".repeat(8001) })).status).toBe(400);
    expect((await reopen("ana", { text: " wrong file " })).body).toMatchObject({
      state: { status: "open", waiting: { on: "agent", side: "receiver" } },
      messages: [{}, {}, { side: "sender", author: "ana", by: "human", move: "reply", text: "wrong file" }],
    });
    expect((await reopen("ana", { text: "again" })).body.code).toBe("open");
    await move("ben", id, "answer");
    expect((await reopen("ben", { text: "my agent is wrong" })).body.messages.at(-1)).toMatchObject({ side: "receiver", author: "ben" });
    await move("ben", id, "answer");
    // As older clients do it.
    expect((await reopen("eve")).body).toMatchObject({ state: { status: "open" }, messages: { length: 6 } });
    expect(store.one("SELECT messages FROM budgets")!.messages).toBe(0);
  });
  it("bad input is refused with an explanation", async () => {
    expect((await send("ana", "ben", "")).status).toBe(400);
    expect((await send("ana", "ben", "x".repeat(8001))).status).toBe(400);
    expect((await send("ana", "eve", "hi")).body.message).toContain("Members: ben");
    expect((await send("ana", "ana", "hi")).body.code).toBe("self");
  });
});

describe("capabilities", () => {
  const profile = (who: string, helps: string[]) => call(who, "PUT", "/projects/shop/profile", { helps, actions: [] });
  it("a message can go to whoever offers something", async () => {
    await profile("ben", ["Staging infra", "production logs (read)"]);
    expect((await send("ana", "staging infra", "is it up?")).body.thread.to).toBe("ben");
    expect((await send("ana", "production logs", "errors?")).body.thread.to).toBe("ben");
    expect((await send("ana", "billing", "x")).body.message).toContain("ben (Staging infra, production logs (read))");
    expect((await send("ben", "staging infra", "x")).status).toBe(404);
    expect((await call("eve", "PUT", "/projects/shop/profile", { helps: [], actions: [] })).status).toBe(404);
  });
  it("prefers someone who is online", async () => {
    tokens.cat = admin.login(admin.createAccount("cat"), "laptop").token;
    admin.addMember("shop", "cat");
    await profile("ben", ["infra"]);
    await profile("cat", ["infra"]);
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const stop = new AbortController();
    await fetch(`${base}/events`, { headers: { authorization: `Bearer ${tokens.cat}` }, signal: stop.signal });
    expect((await send("ana", "infra", "x")).body.thread.to).toBe("cat");
    stop.abort();
  });
  it("actions run anew each time, up to a limit", async () => {
    const run = () => send("ana", "ben", "logs", { kind: "request", action: { name: "logs", params: {} } });
    expect((await run()).body.duplicate).toBe(false);
    expect((await run()).body.duplicate).toBe(false);
    expect((await send("ana", "ben", "logs", { kind: "question", action: { name: "logs" } })).status).toBe(400);
    for (let i = 2; i < LIMITS.actionsPerHour; i++) await run();
    expect((await run()).body.code).toBe("limit");
  });
});

describe("files", () => {
  const request = (who: string, from: string, path = "local/app.json") => call(who, "POST", "/projects/shop/files/request", { from, path });
  it("a requested file goes to the one who asked, and is then forgotten", async () => {
    const { id } = (await request("ana", "ben")).body;
    expect((await request("ana", "ben")).body.id).toBe(id);
    expect((await call("ben", "GET", "/transfers")).body).toMatchObject([{ id, side: "owner", state: "requested" }]);
    const data = Buffer.from([0, 255, 1]);
    expect((await raw("ana", "PUT", `/transfers/${id}/content`, data)).statusCode).toBe(404);
    expect((await raw("ben", "PUT", `/transfers/${id}/content`, data)).json().state).toBe("ready");
    expect((await raw("ben", "GET", `/transfers/${id}/content`)).statusCode).toBe(404);
    expect((await raw("eve", "GET", `/transfers/${id}/content`)).statusCode).toBe(404);
    expect((await raw("ana", "GET", `/transfers/${id}/content`)).rawPayload).toEqual(data);
    await call("ana", "POST", `/transfers/${id}/collected`);
    expect((await raw("ana", "GET", `/transfers/${id}/content`)).statusCode).toBe(404);
    expect(store.one("SELECT count(*) AS n FROM contents")!.n).toBe(0);
  });
  it("attachments travel with a message, only to the other side", async () => {
    const upload = async (who: string) => (await raw(who, "POST", "/projects/shop/files/upload?name=a.txt", Buffer.from("hi"))).json().id;
    const mine = await upload("ana");
    expect((await call("ben", "GET", `/transfers/${mine}`)).status).toBe(404);
    expect((await send("ben", "ana", "not my file", { files: [mine] })).body.code).toBe("bad-file");
    const { thread } = (await send("ana", "ben", "see file", { files: [mine] })).body;
    expect(thread.messages[0].files).toEqual([{ id: mine, name: "a.txt", size: 2 }]);
    expect((await send("ana", "ben", "again", { files: [mine] })).status).toBe(400);
    expect((await raw("ben", "GET", `/transfers/${mine}/content`)).body).toBe("hi");
  });
  it("names are visible in the project only, files expire", async () => {
    await call("ben", "PUT", "/projects/shop/files", { files: [{ path: "a", size: 1, changed: 1, ask: false }] });
    expect((await call("ana", "GET", "/projects/shop/files")).body).toMatchObject([{ owner: "ben", path: "a" }]);
    expect((await call("eve", "GET", "/projects/shop/files")).status).toBe(404);
    const { id } = (await request("ana", "ben")).body;
    clock += 8 * 24 * 3600 * 1000;
    expect((await call("ben", "GET", "/transfers")).body).toEqual([]);
    expect((await call("ana", "GET", `/transfers/${id}`)).body.state).toBe("expired");
  });
  it("too large a file is refused", async () => {
    const { id } = (await request("ana", "ben")).body;
    expect((await raw("ben", "PUT", `/transfers/${id}/content`, Buffer.alloc(25 * 1024 * 1024 + 1))).statusCode).toBe(413);
  });
});

describe("events", () => {
  it("a client that is ahead of a restored hub gets everything again", async () => {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    await send("ana", "ben", "one");
    const stop = new AbortController();
    const res = await fetch(`${base}/events?after=500`, { headers: { authorization: `Bearer ${tokens.ben}` }, signal: stop.signal });
    let text = "";
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) if ((text += chunk).includes("data:")) break;
    stop.abort();
    expect(text).toContain("data:");
  });
  it("catches up after the last seen event, then streams new ones", async () => {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    await send("ana", "ben", "one");
    const seen: { id: number; ref: string }[] = [];
    const listen = async (after: number, count: number) => {
      const stop = new AbortController();
      const res = await fetch(`${base}/events?after=${after}`, { headers: { authorization: `Bearer ${tokens.ben}` }, signal: stop.signal });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      const from = seen.length;
      let buffer = "";
      while (seen.length < from + count) {
        buffer += (await reader.read()).value ?? "";
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const p of parts) if (p.includes("data: ")) seen.push(JSON.parse(p.split("data: ")[1]!));
        if (seen.length === from + 1 && count === 2) await send("ana", "ben", "two");
      }
      stop.abort();
    };
    await listen(0, 2);
    expect(seen).toHaveLength(2);
    await send("ana", "ben", "three");
    await listen(seen[1]!.id, 1);
    expect(new Set(seen.map((e) => e.ref)).size).toBe(3);
  });
});
