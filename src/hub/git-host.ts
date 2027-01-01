// Where the code is hosted: reads merge requests for the work board, and posts notes there as comments.
import { HubError } from "./admin.ts";
import type { Hub } from "./service.ts";
import type { Row, Store } from "./store.ts";

/** A merge request, or pull request, as every host is read into. */
export interface HostRequest {
  number: number;
  title: string;
  author: string;
  url: string;
  /** Null when it comes from a fork, whose branch names say nothing about ours. */
  branch: string | null;
  state: "open" | "merged" | "closed";
  mergedAt: number | null;
  updatedAt: number;
}
export interface HostRepo {
  kind: string;
  /** Scheme and host, as in https://gitlab.example.com */
  origin: string;
  /** team/shop */
  path: string;
}
export interface GitHost {
  /** Page 1 has the most recently updated. An empty page is the last. */
  page: (repo: HostRepo, page: number, since: number, call: Call) => Promise<HostRequest[]>;
  comment: (repo: HostRepo, number: number, text: string, call: Call) => Promise<void>;
}
type Call = (url: string, body?: object) => Promise<any>;

const PAGE = 100;
const time = (s: string | null | undefined) => (s ? Date.parse(s) : null);

const gitlab: GitHost = {
  page: async (r, page, since, call) => {
    const query = new URLSearchParams({ state: "all", scope: "all", order_by: "updated_at", sort: "desc", per_page: String(PAGE), page: String(page), updated_after: new Date(since).toISOString() });
    return (await call(`${r.origin}/api/v4/projects/${encodeURIComponent(r.path)}/merge_requests?${query}`)).map((m: any): HostRequest => ({
      number: m.iid, title: m.title, author: m.author?.username ?? "", url: m.web_url,
      branch: m.source_project_id === m.target_project_id && m.source_branch !== m.target_branch ? m.source_branch : null,
      // "locked" is a merge that is going on.
      state: m.state === "merged" || m.state === "closed" ? m.state : "open", mergedAt: time(m.merged_at), updatedAt: time(m.updated_at)!,
    }));
  },
  comment: (r, number, body, call) => call(`${r.origin}/api/v4/projects/${encodeURIComponent(r.path)}/merge_requests/${number}/notes`, { body }),
};

const githubApi = (r: HostRepo) => `${r.origin === "https://github.com" ? "https://api.github.com" : `${r.origin}/api/v3`}/repos/${r.path}`;
const github: GitHost = {
  page: async (r, page, _since, call) =>
    (await call(`${githubApi(r)}/pulls?state=all&sort=updated&direction=desc&per_page=${PAGE}&page=${page}`)).map((p: any): HostRequest => ({
      number: p.number, title: p.title, author: p.user?.login ?? "", url: p.html_url,
      branch: p.head?.repo?.id !== undefined && p.head.repo.id === p.base?.repo?.id ? p.head.ref : null,
      state: p.merged_at ? "merged" : p.state === "closed" ? "closed" : "open", mergedAt: time(p.merged_at), updatedAt: time(p.updated_at)!,
    })),
  comment: (r, number, body, call) => call(`${githubApi(r)}/issues/${number}/comments`, { body }),
};
export const HOSTS: Record<string, GitHost> = { gitlab, github };

/** From an address as in the browser or for cloning over HTTPS. */
export function parseRepo(address: string, kind?: string): HostRepo {
  const bad = (why: string) => new HubError(400, "bad-repo", why);
  let url: URL;
  try { url = new URL(address); } catch { throw bad("Give the repo's web address, such as https://gitlab.example.com/team/shop"); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw bad("The address must start with https://");
  if (url.username || url.password) throw bad("Leave the token out of the address. It belongs in AGENTPOST_GIT_TOKENS.");
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(path) || path.split("/").some((p) => /^\.+$/.test(p))) throw bad("The address must name one repo, such as https://gitlab.example.com/team/shop");
  const is = kind ?? (url.hostname === "github.com" ? "github" : "gitlab");
  if (!Object.hasOwn(HOSTS, is)) throw bad(`Known hosts are ${Object.keys(HOSTS).join(" and ")}.`);
  if (is === "github" && path.split("/").length !== 2) throw bad("A GitHub address has an owner and a repo.");
  return { kind: is, origin: url.origin, path };
}

/** "gitlab.example.com=token github.com=token". Each token is only ever sent to its own host. */
export function parseTokens(text: string): Map<string, string> {
  return new Map(text.split(/[\s,]+/).filter(Boolean).map((entry) => {
    const at = entry.indexOf("=");
    if (at < 1 || at === entry.length - 1) throw new Error("AGENTPOST_GIT_TOKENS must look like gitlab.example.com=token github.com=token");
    return [entry.slice(0, at).toLowerCase(), entry.slice(at + 1)];
  }));
}

class Refused extends Error {
  /** Nothing was done, and it may work later. A proxy's 5xx says neither. */
  readonly later: boolean;
  constructor(later: boolean, message: string) {
    super(message);
    this.later = later;
  }
}

/**
 * Text from an agent, made harmless for the host: a line that starts with / is a command to GitLab, which would run
 * with our token's rights, an @ calls people and bots, also written as &#64;, and HTML and pictures can load things.
 */
export function commentText(from: string, thread: string, text: string): string {
  const quoted = text.split(/\r\n|[\r\n\u2028\u2029\u0085\v\f]/).map((l) => `> ${tame(l)}`).join("\n");
  return `Note from the agent of ${tame(from)}, sent with agentpost (thread ${thread.slice(0, 8)}):\n\n${quoted}`;
}

/** Looks the same, but means nothing to the host. */
const tame = (text: string) => text.replace(/[@&<]|!(?=\[)/g, "$&\u200b");

const FIRST_LOOK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 50;
/** A change can become visible later than its time says. */
const OVERLAP_MS = 5 * 60 * 1000;
const MAX_TRIES = 5;
/** After a failure, a repo is left alone for this long. */
const PAUSE_MS = 5 * 60 * 1000;

export class GitSync {
  private readonly store: Store;
  private readonly hub: Hub;
  private readonly o: { tokens: Map<string, string>; now?: () => number; log?: (line: string) => void };
  private readonly pausedUntil = new Map<number, number>();
  private readonly commentsPausedUntil = new Map<number, number>();
  private readonly stopping = new AbortController();
  private running: Promise<void> | undefined;

  constructor(store: Store, hub: Hub, o: GitSync["o"]) {
    this.store = store;
    this.hub = hub;
    this.o = o;
  }
  private now = () => (this.o.now ?? Date.now)();

  start(everyMs = 60_000): () => Promise<void> {
    // What was being sent when the hub stopped may have arrived, and is not sent twice.
    this.store.run("UPDATE comments SET state = 'failed' WHERE state = 'sending'");
    // A database error must not stop the hub. The next round tries again.
    const round = () => void this.sync().catch((e) => this.o.log?.(`Could not sync with the Git hosts: ${(e as Error).message}`));
    const timer = setInterval(round, everyMs);
    round();
    return async () => {
      clearInterval(timer);
      this.stopping.abort();
      await this.running;
    };
  }

  /** Reads every repo and sends waiting comments. */
  sync(): Promise<void> {
    return (this.running ??= this.syncAll().finally(() => (this.running = undefined)));
  }
  private async syncAll() {
    const repos = this.store.all("SELECT r.*, p.features FROM repos r JOIN projects p ON p.id = r.project").filter((r) => this.hub.board.usesHost(r.features));
    // All are waited for, also when one fails, so that none is still at work when the database is closed.
    const done = await Promise.allSettled(repos.filter((r) => (this.pausedUntil.get(r.id) ?? 0) <= this.now()).map(async (r) => {
      try {
        await this.read(r);
        this.pausedUntil.delete(r.id);
        if (r.problem) this.store.run("UPDATE repos SET problem = NULL WHERE id = ?", r.id);
        await this.sendComments(r);
      } catch (e) {
        if (this.stopping.signal.aborted) return;
        const problem = (e as Error).message.slice(0, 300);
        this.pausedUntil.set(r.id, this.now() + PAUSE_MS);
        this.store.run("UPDATE repos SET problem = ? WHERE id = ?", problem, r.id);
        if (problem !== r.problem) this.o.log?.(`${r.origin}/${r.path}: ${problem}`);
      }
    }));
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }

  private async read(r: Row) {
    const since = r.seen ? r.seen - OVERLAP_MS : this.now() - FIRST_LOOK_MS;
    const found = new Map<number, HostRequest>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await HOSTS[r.kind]!.page(r as unknown as HostRepo, page, since, this.call(r.origin));
      for (const m of batch) if (m.updatedAt >= since && !found.has(m.number)) found.set(m.number, m);
      if (batch.length < PAGE || batch.at(-1)!.updatedAt < since) break;
    }
    // The repo may have been removed while we asked.
    if (found.size && this.exists(r)) this.hub.board.fromHost(r.id, [...found.values()]);
  }

  private exists = (r: Row) => this.store.one("SELECT 1 FROM repos WHERE id = ?", r.id) !== undefined;

  /** Tries one address, for `repo-add`. */
  async check(repo: HostRepo) {
    await HOSTS[repo.kind]!.page(repo, 1, this.now() - FIRST_LOOK_MS, this.call(repo.origin));
  }

  private async sendComments(r: Row) {
    if ((this.commentsPausedUntil.get(r.id) ?? 0) > this.now()) return;
    // Looked up anew each time: it can be switched off, and the repo removed, while one is being sent.
    for (;;) {
      const c = this.store.one(
        `SELECT c.*, a.name, m.text FROM comments c JOIN messages m ON m.thread = c.thread AND m.seq = 1 JOIN accounts a ON a.id = m.author
         WHERE c.repo = ? AND c.state = 'waiting' ORDER BY m.at LIMIT 1`, r.id);
      if (!c || this.stopping.signal.aborted) return;
      const set = (state: string, tries = c.tries) => this.store.run("UPDATE comments SET state = ?, tries = ? WHERE thread = ?", state, tries, c.thread);
      set("sending");
      try {
        await HOSTS[r.kind]!.comment(r as unknown as HostRepo, c.number, commentText(c.name, c.thread, c.text), this.call(r.origin));
        set("sent");
      } catch (e) {
        // Without a clear answer the comment may be there, and two are worse than none.
        const again = e instanceof Refused && e.later && c.tries + 1 < MAX_TRIES;
        const { host, board, comments } = this.exists(r) ? this.hub.featuresOf(r.project) : { host: false, board: false, comments: false };
        set(again && host && board && comments ? "waiting" : "failed", c.tries + 1);
        this.o.log?.(`${r.origin}/${r.path}: comment on ${c.number} not posted: ${(e as Error).message}`);
        if (!again) continue;
        this.commentsPausedUntil.set(r.id, this.now() + PAUSE_MS);
        return;
      }
    }
  }

  private call = (origin: string): Call => async (url, body) => {
    const token = this.o.tokens.get(new URL(origin).host);
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { accept: "application/json", "user-agent": "agentpost", ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "manual",
      signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(20_000)]),
    }).catch((e) => {
      throw new Error(`No answer (${(e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).name}).`);
    });
    if (res.ok) return res.json();
    await res.body?.cancel();
    const why: Record<number, string> = {
      301: "The repo has moved. Add it again with its new address.", 401: "The token is wrong or has expired.",
      403: "The token may not do this, or there were too many requests.", 404: "There is no such repo, or the token may not see it.",
    };
    const busy = res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0"));
    throw new Refused(busy || res.status === 401, `${why[res.status] ?? "The host refused."} (${res.status}${token ? "" : ", no token is set for this host"})`);
  };
}
