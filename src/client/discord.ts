// Pings in a Discord channel through a webhook. This client posts them itself; the hub is not involved.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { home } from "./config.ts";

const Settings = z.strictObject({
  webhook: z.string().regex(/^https:\/\/((ptb|canary)\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+(\?thread_id=\d+)?$/,
    "This is not the address of a Discord webhook (https://discord.com/api/webhooks/...)"),
  /** `<@id>` for a person, `<@&id>` for a role. */
  mention: z.string().regex(/^<@&?\d{15,21}>$/, "Use the number from Copy User ID, or &number for a role").optional(),
});
export type DiscordSettings = z.output<typeof Settings>;
/** Who wrote, in which project, and what to run. Never what was written: a whole channel can read it. */
export interface Ping {
  title: string;
  project: string;
  command: string;
}

export const discordFile = () => join(home(), "discord.json");
export const loadDiscord = (): DiscordSettings | undefined =>
  existsSync(discordFile()) ? Settings.parse(JSON.parse(readFileSync(discordFile(), "utf8"))) : undefined;
export const saveDiscord = (s: DiscordSettings) => writeFileSync(discordFile(), JSON.stringify(s, null, 2), { mode: 0o600 });
/** From what someone typed: the address, and a number, `&number` for a role, a mention as Discord writes it, or nothing. */
export function checkDiscord(webhook: string, who = ""): DiscordSettings {
  const id = who.trim().replace(/^<?@?(&?\d+)>?$/, "$1");
  const r = Settings.safeParse({ webhook: webhook.trim(), ...(id && { mention: `<@${id}>` }) });
  if (!r.success) throw new Error(z.prettifyError(r.error));
  return r.data;
}

export const pingText = (p: Ping) => `**${plain(p.title)}** in ${plain(p.project)}\nOn your computer: \`${p.command.replaceAll("`", "")}\``;
export const helloDiscord = (s: DiscordSettings, send: typeof fetch = fetch) =>
  post(s, "agentpost is connected. It writes here when something needs you.", send);

const TRIES = 3;
/** Errors never contain the address, because whoever has it can post in the channel. */
export async function post(s: DiscordSettings, text: string, send: typeof fetch = fetch, pause = 2000) {
  const id = s.mention && /\d+/.exec(s.mention)![0];
  const url = new URL(s.webhook);
  url.searchParams.set("wait", "true"); // otherwise Discord does not say when it failed
  const body = JSON.stringify({
    content: `${s.mention ? `${s.mention} ` : ""}${text}`,
    // Only the one that was set up is pinged, whatever the text says.
    allowed_mentions: { parse: [], ...(id && { [s.mention!.includes("&") ? "roles" : "users"]: [id] }) },
    flags: 4, // no link previews
  });
  for (let n = 1; ; n++) {
    let problem: string, wait = pause * n;
    try {
      const res = await send(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body });
      if (res.ok) return void (await res.body?.cancel());
      const data = (await res.json().catch(() => ({}))) as { message?: string; retry_after?: number };
      problem = `Discord answered with ${res.status}${data.message ? `: ${data.message}` : ""}`;
      if (res.status === 429) wait = Math.min((Number(data.retry_after) || 1) * 1000, 60_000);
      else if (res.status < 500) n = TRIES;
    } catch {
      problem = "Discord could not be reached";
    }
    if (n >= TRIES) throw new Error(problem);
    await sleep(wait, undefined, { ref: false });
  }
}

/** Reads the settings every time, so a change needs no restart. */
export async function pingDiscord(p: Ping) {
  const settings = loadDiscord();
  if (settings) await post(settings, pingText(p));
}

/** No formatting, mentions or links, and nothing that hides or reorders text. */
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, "?").replace(/[\\*_~`|<>[\]()#:@-]/g, "\\$&").slice(0, 300);
