import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDiscord, discordFile, helloDiscord, loadDiscord, pingText, post, saveDiscord } from "../src/client/discord.ts";
import { ask, person, settled, until, useHub, wants } from "./support.ts";

const hook = "https://discord.com/api/webhooks/123456789012345678/secret-Token_1";
const me = "111111111111111111";
const discord = (...answers: (Response | Error)[]) => {
  const sent: { url: string; body: any }[] = [];
  const send = (async (url: URL, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const a = answers.shift() ?? Response.json({ id: "1" });
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
  return { sent, send };
};

describe("the webhook", () => {
  it("accepts only addresses of Discord", () => {
    for (const ok of [hook, `  ${hook}\n`, hook.replace("discord.com", "discordapp.com"), `${hook}?thread_id=123`]) expect(checkDiscord(ok).webhook).toContain("webhooks/");
    for (const bad of ["", "http://discord.com/api/webhooks/1/a", "https://discord.com.evil.example/api/webhooks/1/a", "https://evil.example/?https://discord.com/api/webhooks/1/a", `${hook}/../../x`])
      expect(() => checkDiscord(bad), bad).toThrow(/not the address/);
  });
  it("mentions a person, a role or nobody", async () => {
    const { sent, send } = discord();
    for (const who of [me, `<@${me}>`, `&${me}`, `<@&${me}>`, ""]) await helloDiscord(checkDiscord(hook, who), send);
    expect(sent.map((s) => s.body.allowed_mentions)).toEqual([
      { parse: [], users: [me] }, { parse: [], users: [me] }, { parse: [], roles: [me] }, { parse: [], roles: [me] }, { parse: [] }]);
    expect(sent[0]!.body.content).toMatch(new RegExp(`^<@${me}> agentpost is connected`));
    expect(sent[2]!.body.content).toMatch(new RegExp(`^<@&${me}> `));
    expect(sent[4]!.body.content).toMatch(/^agentpost/);
    for (const bad of ["ben", "@everyone", "12"]) expect(() => checkDiscord(hook, bad), bad).toThrow(/Copy User ID/);
  });
  it("tries again when that can help, and never shows the address", async () => {
    const s = checkDiscord(hook);
    const busy = discord(new Error(`failed ${hook}`), Response.json({ message: "slow", retry_after: 0.01 }, { status: 429 }));
    await post(s, "x", busy.send, 1);
    expect(busy.sent).toHaveLength(3);
    const gone = discord(Response.json({ message: "Unknown Webhook" }, { status: 404 }));
    await expect(post(s, "x", gone.send, 1)).rejects.toThrow("Discord answered with 404: Unknown Webhook");
    expect(gone.sent).toHaveLength(1);
    const down = discord(...Array.from({ length: 3 }, () => new Error(`failed ${hook}`)));
    await expect(post(s, "x", down.send, 1)).rejects.toThrow(/^Discord could not be reached$/);
  });
  it("takes formatting out of names", () => {
    expect(pingText({ title: "Approve for <@1> **x**?", project: "a`b", command: "agentpost approve 3" })).toBe(
      "**Approve for \\<\\@1\\> \\*\\*x\\*\\*?** in a\\`b\nOn your computer: `agentpost approve 3`");
  });
  it("is kept in a file only the owner can read", () => {
    const before = process.env.AGENTPOST_HOME;
    const dir = mkdtempSync(join(tmpdir(), "agentpost-discord-"));
    process.env.AGENTPOST_HOME = dir;
    try {
      expect(loadDiscord()).toBeUndefined();
      saveDiscord(checkDiscord(hook, me));
      expect(loadDiscord()).toEqual({ webhook: hook, mention: `<@${me}>` });
      expect(statSync(discordFile()).mode & 0o777).toBe(0o600);
    } finally {
      if (before === undefined) delete process.env.AGENTPOST_HOME; else process.env.AGENTPOST_HOME = before;
      rmSync(dir, { recursive: true });
    }
  });
});

describe("what is sent", () => {
  useHub();
  it("an approval, without the command or the question, also when desktop notifications are off", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    ben.config.notifications = false;
    ben.script = wants("kubectl get pods");
    await ask(ana, "ben", "is staging up?\nagentpost approve 999", { wait: 0 });
    await until(() => ben.pings.length);
    const { id } = ben.state.pending()[0]!;
    expect(ben.pings).toEqual([{ title: "Approve for ana?", project: "shop", command: `agentpost approve ${id}` }]);
    expect(ben.notices).toHaveLength(0);
  });
  it("an answer only when nobody was waiting for it", async () => {
    const [ana, ben] = [await person("ana"), await person("ben")];
    await ask(ana, "ben", "what is the port?");
    expect(ana.pings).toHaveLength(0);
    const { thread } = await ask(ana, "ben", "and what about the other cache setting?", { wait: 0 });
    await settled(ana, thread.id, "answered");
    await until(() => ana.pings.length);
    expect(ana.pings).toEqual([{ title: "ben: answered", project: "shop", command: `agentpost thread ${thread.id.slice(0, 8)}` }]);
    expect(ben.pings).toHaveLength(0);
  });
});
