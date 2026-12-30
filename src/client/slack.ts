// Approvals by direct message in Slack. This client talks to Slack itself, so the hub can never approve anything.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { home } from "./config.ts";
import { findSecret } from "./secrets.ts";
import type { Chat, ChatOptions } from "./daemon.ts";
import type { Approval } from "./state.ts";

const Settings = z.strictObject({
  user: z.string().regex(/^[UW][A-Z0-9]+$/, "A member ID starts with U or W"),
  app_token: z.string().startsWith("xapp-"),
  bot_token: z.string().startsWith("xoxb-"),
});
export type SlackSettings = z.output<typeof Settings>;
export const slackFile = () => join(home(), "slack.json");
export const loadSlack = (): SlackSettings | undefined => (existsSync(slackFile()) ? checkSlack(JSON.parse(readFileSync(slackFile(), "utf8"))) : undefined);
export const checkSlack = (input: unknown): SlackSettings => {
  const r = Settings.safeParse(input);
  if (!r.success) throw new Error(z.prettifyError(r.error));
  return r.data;
};
export const saveSlack = (s: SlackSettings) => writeFileSync(slackFile(), JSON.stringify(s, null, 2), { mode: 0o600 });

export interface SlackOptions extends ChatOptions {
  settings: SlackSettings;
  api?: string;
}
/** Longer texts are cut by Slack, and nobody should approve what they cannot see in full. */
const MAX_TEXT = 2800;
const REFRESH_MS = 10 * 60_000;
const TICK_MS = 15_000;

export class Slack implements Chat {
  private readonly o: SlackOptions;
  private socket: WebSocket | undefined;
  private openedAt = 0;
  private lastTick = Date.now();
  private retry = 1000;
  private stopped = false;
  private wait: NodeJS.Timeout | undefined;
  private readonly timer: NodeJS.Timeout;

  constructor(options: SlackOptions) {
    this.o = options;
    // A computer that slept has a connection that looks open but is dead.
    this.timer = setInterval(() => {
      const slept = Date.now() - this.lastTick > 3 * TICK_MS;
      this.lastTick = Date.now();
      if (this.socket && (slept || Date.now() - this.openedAt > REFRESH_MS)) void this.connect();
    }, TICK_MS);
    void this.connect();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.wait);
    this.socket?.close();
  }

  /** Sends one approval with two buttons. */
  async ask(a: Approval) {
    const what = visible(this.o.describe(a));
    const why = visible(`Because they asked: ${a.asked.replace(/\s+/g, " ").slice(0, 600)}\nAsks you because: ${a.reason}`);
    const secret = findSecret(`${what}\n${why}`);
    const title = visible(`${a.sender} in ${a.project} needs your OK`).slice(0, 140);
    const complete = !secret && what.length <= MAX_TEXT;
    const body = secret ? `The details are not shown here, because they seem to contain ${secret}.` : complete ? what : `${what.slice(0, 1000)}…`;
    const blocks: object[] = [
      { type: "header", text: plain(title) },
      { type: "section", text: plain(body) },
      ...(secret ? [] : [{ type: "context", elements: [plain(why.slice(0, 1900))] }]),
      complete
        ? { type: "actions", elements: [button("approve", "Approve once", "primary"), button("refuse", "Refuse", "danger")] }
        : { type: "context", elements: [plain(`Decide on your computer: agentpost approve ${a.id}`)] },
    ];
    const sent = await this.call<{ channel: string; ts: string }>("chat.postMessage", { channel: this.o.settings.user, text: plainText(title), blocks });
    this.o.state.addChatMessage({ channel: sent.channel, ts: sent.ts, approval: a.id, created: a.created, title: `${title}: ${body.slice(0, 300)}` });
  }
  /** Takes the buttons away from messages about approvals that were decided or withdrawn. */
  async sync() {
    for (const m of this.o.state.chatMessages()) {
      const a = this.current(m);
      if (a?.status === "pending") continue;
      await this.close(m, a ? { approved: "Approved", refused: "Refused", expired: "Nobody answered in time" }[a.status] : "No longer needed");
    }
  }

  /** Ids of approvals can be used again, so the time must match as well. */
  private current(m: { approval: number; created: number }): Approval | undefined {
    const a = this.o.state.approval(m.approval);
    return a?.created === m.created ? a : undefined;
  }
  private async close(m: { channel: string; ts: string; title: string }, result: string) {
    await this.call("chat.update", {
      channel: m.channel, ts: m.ts, text: result, blocks: [{ type: "section", text: plain(m.title) }, { type: "context", elements: [plain(result)] }],
    });
    this.o.state.removeChatMessage(m.ts);
  }

  private async clicked(p: any) {
    if (p?.type !== "block_actions" || p.user?.id !== this.o.settings.user) return;
    const action = p.actions?.[0]?.action_id;
    const ts = p.container?.message_ts ?? p.message?.ts;
    if (action !== "approve" && action !== "refuse") return;
    const m = this.o.state.chatMessages().find((x) => x.ts === ts);
    if (!m) {
      // Slack gives each click to one connection only, whichever that is.
      await this.call("chat.postMessage", { channel: this.o.settings.user, text: "This was already handled, or it belongs to another of your computers. Use a separate Slack app for each computer." });
      return;
    }
    if (this.current(m)?.status === "pending") await this.o.decide(m.approval, action === "approve");
    await this.sync();
  }

  private async connect() {
    clearTimeout(this.wait);
    if (this.stopped) return;
    this.openedAt = Date.now();
    try {
      const { url } = await this.call<{ url: string }>("apps.connections.open", {}, this.o.settings.app_token);
      if (this.stopped) return;
      const next = new WebSocket(url);
      const before = this.socket;
      this.socket = next;
      next.onmessage = (e) => {
        let m;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        if (m.envelope_id) next.send(JSON.stringify({ envelope_id: m.envelope_id }));
        if (m.type === "hello") {
          this.retry = 1000;
          before?.close();
        } else if (m.type === "disconnect") {
          if (m.reason === "link_disabled") this.retry = 5 * 60_000;
          if (this.socket === next) m.reason === "link_disabled" ? next.close() : void this.connect();
        } else if (m.type === "interactive") void this.clicked(m.payload).catch((err) => this.o.log(`slack: ${(err as Error).message}`));
      };
      next.onerror = () => {};
      next.onclose = () => {
        before?.close();
        if (this.socket === next) this.again();
      };
    } catch (e) {
      this.o.log(`slack: ${(e as Error).message}`);
      this.again();
    }
  }
  private again() {
    if (this.stopped) return;
    clearTimeout(this.wait);
    this.wait = setTimeout(() => void this.connect(), this.retry);
    this.retry = Math.min(this.retry * 2, 5 * 60_000);
  }

  private call = <T>(method: string, body: object, token = this.o.settings.bot_token) => callSlack<T>(method, body, token, this.o.api);
}

async function callSlack<T>(method: string, body: object, token: string, api = "https://slack.com/api"): Promise<T> {
  const res = await fetch(`${api}/${method}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({ ok: false, error: `status ${res.status}` }))) as { ok: boolean; error?: string };
  if (!data.ok) throw new Error(`Slack: ${method} failed: ${data.error}`);
  return data as T;
}
/** Checks both tokens and the member ID, before anything is saved. */
export async function helloSlack(s: SlackSettings, api?: string) {
  await callSlack("apps.connections.open", {}, s.app_token, api);
  await callSlack("chat.postMessage", { channel: s.user, text: "agentpost is connected. Approvals will appear here." }, s.bot_token, api);
}

/** Plain text, so nothing in it can become a link, a mention or formatting. */
const plain = (text: string) => ({ type: "plain_text", text, emoji: false });
const plainText = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const button = (id: string, text: string, style: string) => ({ type: "button", action_id: id, text: plain(text), style });
/** Characters that hide or reorder text would let a command look like another one. */
const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : "?"));
