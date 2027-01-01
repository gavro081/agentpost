import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { describeCall } from "../src/client/daemon.ts";
import { Slack, checkSlack, helloSlack } from "../src/client/slack.ts";
import { State } from "../src/client/state.ts";
import { until } from "./support.ts";

/** Speaks as much of Slack's Web API and Socket Mode as the client uses. */
let server: Server, api: string, calls: { method: string; token: string; body: any }[], sockets: Duplex[], acks: string[], failing: string | undefined, limited: boolean, logs: string[], delay: number;
const settings = checkSlack({ user: "U123", app_token: "xapp-1", bot_token: "xoxb-1" });
const frame = (text: string) => {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
  return Buffer.concat([head, data]);
};
const emit = (message: object, socket = sockets.at(-1)!) => socket.write(frame(JSON.stringify(message)));

let state: State, slack: Slack, decided: [number, boolean][];
const start = () => new Slack({
  settings, state, describe: describeCall, log: (l) => void logs.push(l), api, waiting: () => state.pending(),
  decide: async (id, approve) => void (state.decide(id, approve ? "approved" : "refused"), decided.push([id, approve])),
});
beforeEach(async () => {
  [calls, sockets, acks, decided, failing, limited, logs, delay] = [[], [], [], [], undefined, false, [], 0];
  server = createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    const method = req.url!.slice("/api/".length);
    calls.push({ method, token: req.headers.authorization!.slice(7), body: JSON.parse(body) });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (limited && method === "chat.postMessage") return void res.writeHead(429, { "retry-after": "1" }).end(JSON.stringify({ ok: false, error: "ratelimited" }));
    const { port } = server.address() as AddressInfo;
    const extra = method === "apps.connections.open" ? { url: `ws://127.0.0.1:${port}/link` } : { channel: "D1", ts: `ts${calls.length}` };
    res.end(JSON.stringify(failing === method || (failing && failing === JSON.parse(body).ts) ? { ok: false, error: failing === method ? "invalid_auth" : "message_not_found" } : { ok: true, ...extra }));
  });
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("data", (d: Buffer) => {
      if ((d[0]! & 15) !== 1) return void socket.end();
      const mask = d.subarray(2, 6);
      acks.push(Buffer.from(d.subarray(6, 6 + (d[1]! & 127)).map((b, i) => b ^ mask[i % 4]!)).toString());
    });
    socket.on("error", () => {});
    sockets.push(socket);
    emit({ type: "hello", num_connections: 1 }, socket);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  state = new State(":memory:");
  slack = start();
  await until(() => sockets.length === 1);
});
afterEach(async () => {
  slack.stop();
  sockets.forEach((s) => s.destroy());
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const approval = (command = "kubectl get pods", created = 1000) => {
  state.addApproval({ id: "t1", from: "ana", project: "shop", text: "is <!channel> up?" }, `c${created}`, { tool: "Bash", input: { command } }, "not on your list", created);
  return state.approvalFor("t1", `c${created}`)!;
};
const posts = () => calls.filter((c) => c.method === "chat.postMessage");
const click = (ts: string, action = "approve", user = "U123") =>
  emit({ type: "interactive", envelope_id: "e1", payload: { type: "block_actions", user: { id: user }, channel: { id: "D1" }, container: { message_ts: ts }, actions: [{ action_id: action }] } });
const quiet = () => new Promise((r) => setTimeout(r, 100));

it("asks the owner, takes one click, and removes the buttons", async () => {
  const a = approval();
  await slack.ask(a);
  expect(posts()[0]).toMatchObject({ token: "xoxb-1", body: { channel: "U123" } });
  const text = JSON.stringify(posts()[0]!.body);
  expect(text).toContain("kubectl get pods");
  expect(text).not.toContain("mrkdwn");
  const { ts } = state.chatMessages()[0]!;
  click(ts);
  // The message is forgotten once Slack has confirmed the change.
  await until(() => state.chatMessages().length === 0);
  expect(decided).toEqual([[a.id, true]]);
  expect(acks.map((x) => JSON.parse(x))).toEqual([{ envelope_id: "e1" }]);
  expect(calls.at(-1)!.body).toMatchObject({ channel: "D1", ts });
  expect(JSON.stringify(calls.at(-1)!.body)).toContain("Approved");
});
it("ignores clicks of others", async () => {
  await slack.ask(approval());
  click(state.chatMessages()[0]!.ts, "approve", "U999");
  await quiet();
  expect(decided).toEqual([]);
});
it("an old message cannot approve a later call", async () => {
  const a = approval();
  await slack.ask(a);
  const { ts } = state.chatMessages()[0]!;
  state.dropApprovals("t1");
  const b = approval("kubectl delete ns staging", 2000);
  expect(b.id).not.toBe(a.id);
  click(ts);
  await until(() => calls.find((c) => c.method === "chat.update"));
  expect(decided).toEqual([]);
  expect(JSON.stringify(calls.find((c) => c.method === "chat.update")!.body)).toContain("No longer needed");
  // The later call gets a message of its own.
  await until(() => state.chatMessages().some((m) => m.approval === b.id));
  click("unknown");
  await until(() => posts().at(-1)!.body.text?.includes("already handled"));
  expect(decided).toEqual([]);
});
it("offers no buttons for what it cannot show", async () => {
  await slack.ask(approval("psql postgres://app:hunter2hunter2@db/x"));
  await slack.ask(approval(`echo ${"a".repeat(5000)} && rm x`, 2000));
  await slack.ask(approval("echo a\u202eb", 3000));
  const [secret, long, odd] = posts().map((p) => JSON.stringify(p.body));
  expect(secret).not.toContain("hunter2");
  for (const p of [secret, long]) expect(p).not.toContain('"actions"');
  expect(odd).toContain("echo a?b");
});
it("connects again when asked to, and after a lost connection", async () => {
  emit({ type: "disconnect", reason: "refresh_requested" });
  await until(() => sockets.length === 2);
  sockets[1]!.destroy();
  await until(() => sockets.length === 3);
  await slack.ask(approval());
  click(state.chatMessages()[0]!.ts, "refuse");
  await until(() => decided.length === 1);
  expect(decided[0]![1]).toBe(false);
});
it("reports wrong tokens during setup", async () => {
  failing = "chat.postMessage";
  await expect(helloSlack(settings, api)).rejects.toThrow(/invalid_auth/);
  expect(() => checkSlack({ user: "ana", app_token: "xapp-1", bot_token: "xoxb-1" })).toThrow(/member ID/);
});

it("does not offer to approve a question that is cut, and finds secrets in all of it", async () => {
  const start = (id: string, text: string) => {
    state.addApproval({ id, from: "ana", project: "shop", text }, "start", { tool: "start", input: {} }, "you want to be asked", 1000);
    return state.approvalFor(id, "start")!;
  };
  await slack.ask(start("t2", `${"look at this ".repeat(200)}AND THEN delete the staging namespace`));
  let sent = JSON.stringify(posts().at(-1)!.body);
  expect(sent).toContain("…");
  expect(sent).not.toContain('"approve"');
  await slack.ask(start("t3", `${"x ".repeat(295)}glpat-abcdefghijklmnopqrstuv`));
  sent = JSON.stringify(posts().at(-1)!.body);
  expect(sent).not.toContain("glpat");
  await slack.ask(start("t4", "is staging up?"));
  expect(JSON.stringify(posts().at(-1)!.body)).toContain('"approve"');
});
it("a message that is gone does not hold up the others", async () => {
  const [a, b] = [approval("make a", 1), approval("make b", 2)];
  await slack.ask(a);
  await slack.ask(b);
  failing = state.chatMessages()[0]!.ts;
  state.decide(a.id, "approved");
  state.decide(b.id, "approved");
  await slack.sync();
  expect(calls.filter((c) => c.method === "chat.update")).toHaveLength(2);
  expect(state.chatMessages()).toEqual([]);
});

it("sends an approval again that did not arrive, and only until it did", async () => {
  const a = approval();
  failing = "chat.postMessage";
  await expect(slack.ask(a)).rejects.toThrow("invalid_auth");
  await slack.sync();
  await slack.sync();
  expect(posts()).toHaveLength(3);
  expect(logs).toEqual(["slack: Slack: chat.postMessage failed: invalid_auth"]);
  failing = undefined;
  await slack.sync();
  await slack.sync();
  await slack.ask(a);
  expect(posts()).toHaveLength(4);
  // Also after a restart of the client.
  slack.stop();
  slack = start();
  await until(() => sockets.length === 2);
  await slack.sync();
  expect(posts()).toHaveLength(4);
  expect(state.approval(a.id)).toEqual(a);
  click(state.chatMessages()[0]!.ts);
  await until(() => decided.length);
  expect(decided).toEqual([[a.id, true]]);
});
it("overlapping attempts send one message", async () => {
  const a = approval();
  delay = 30;
  await Promise.all([slack.ask(a), slack.sync(), slack.sync()]);
  expect(posts()).toHaveLength(1);
  expect(state.chatMessages()).toHaveLength(1);
});
it("does not send what was decided, withdrawn or has expired meanwhile", async () => {
  const [a, b, c, d] = [approval("make a", 1), approval("make b", 2), approval("make c", 3), approval("make d", 4)];
  state.decide(a.id, "approved");
  state.decide(b.id, "expired");
  state.forgetApproval(c.id);
  for (const x of [a, b, c]) await slack.ask(x);
  state.withdrawApprovals(d.thread, []);
  await slack.ask(d);
  await slack.sync();
  expect(posts()).toEqual([]);
});
it("waits as long as Slack says after too many calls", async () => {
  limited = true;
  await expect(slack.ask(approval())).rejects.toThrow("too many calls");
  limited = false;
  await slack.sync();
  expect(posts()).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 1000));
  await slack.sync();
  expect(posts()).toHaveLength(2);
  expect(state.chatMessages()).toHaveLength(1);
});
