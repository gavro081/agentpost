// Talks to the hub. The client always connects out; nothing connects to this machine.
import { createHash } from "node:crypto";
import type {
  Activity, Availability, HubEvent, Me, Member, MoveInput, Overlap, Profile, ReportInput, SendInput, SendResult, SharedName, Thread, ThreadSummary, Transfer, Usage, WorkItem,
} from "../shared/api.ts";

export class HubRefusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Tokens travel with every request, so plain HTTP is only accepted to this machine (also through a tunnel). */
export function checkAddress(address: string): string {
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new Error("The hub address must start with https:// (http:// only works for localhost).");
  return url.href.replace(/\/+$/, "");
}

async function request<T>(base: string, token: string | undefined, method: string, path: string, body?: object): Promise<T> {
  const res = await raw(base, token, method, path, body);
  return (await res.json()) as T;
}
async function raw(base: string, token: string | undefined, method: string, path: string, body?: object): Promise<Response> {
  const file = body instanceof Uint8Array;
  const res = await fetch(base + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(path.includes("content") || file ? 5 * 60_000 : 20_000),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": file ? "application/octet-stream" : "application/json" }) },
    ...(body && { body: file ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }),
  });
  if (res.ok) return res;
  const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  throw new HubRefusal(res.status, data.code ?? "error", data.message ?? `The hub answered with ${res.status}.`);
}

export const login = (hub: string, code: string, device: string) =>
  request<{ token: string; account: string }>(checkAddress(hub), undefined, "POST", "/login", { code, device });

/**
 * Ends a sign-in on its hub. Returns why that did not work, or nothing: one that is already gone counts as ended.
 * `next` is the new sign-in of this machine. On the same hub it takes over what the old one was doing.
 */
export async function signOut(old: { hub: string; token: string }, next?: { hub: string; token: string }): Promise<string | undefined> {
  try {
    await new HubClient(old.hub, old.token).signOut(next?.hub === old.hub ? next.token : undefined);
  } catch (e) {
    if (!(e instanceof HubRefusal)) return `the hub could not be reached (${(e as Error).message})`;
    if (e.code === "unauthorized") return;
    return e.status === 404 ? "the hub has an older version, which cannot do this" : e.message;
  }
}

const enc = encodeURIComponent;

export class HubClient {
  readonly base: string;
  /** Differs for every sign-in, without giving away the token. */
  readonly signIn: string;
  private readonly token: string;
  constructor(base: string, token: string) {
    this.base = checkAddress(base);
    this.signIn = createHash("sha256").update(`${this.base} ${token}`).digest("hex").slice(0, 16);
    this.token = token;
  }
  private call<T>(method: string, path: string, body?: object) {
    return request<T>(this.base, this.token, method, path, body);
  }
  me = () => this.call<Me>("GET", "/me");
  signOut = (successor?: string) => this.call("POST", "/sign-out", { successor });
  setAvailability = (availability: Availability) => this.call<Me>("PUT", "/me/availability", { availability });
  members = (project: string) => this.call<Member[]>("GET", `/projects/${enc(project)}/members`);
  setProfile = (project: string, profile: Profile) => this.call("PUT", `/projects/${enc(project)}/profile`, profile);
  threads = (project: string, all = false) => this.call<ThreadSummary[]>("GET", `/projects/${enc(project)}/threads${all ? "?all" : ""}`);
  addUsage = (id: string, usage: Usage) => this.call("POST", `/threads/${enc(id)}/usage`, usage);
  webCode = async () => (await this.call<{ code: string }>("POST", "/web-code")).code;
  whoIs = async (project: string, to: string) => (await this.call<{ name: string }>("GET", `/projects/${enc(project)}/who?to=${enc(to)}`)).name;
  reportWork = (project: string, body: ReportInput) => this.call("PUT", `/projects/${enc(project)}/work`, body);
  startWork = (project: string, body: { repo: string; branch: string; goal: string; approach?: string; areas?: string[] }) =>
    this.call<{ item: WorkItem; others: WorkItem[] }>("POST", `/projects/${enc(project)}/work`, body);
  updateWork = (project: string, id: number, body: object) => this.call<WorkItem>("PATCH", `/projects/${enc(project)}/work/${id}`, body);
  work = (project: string) => this.call<WorkItem[]>("GET", `/projects/${enc(project)}/work`);
  overlaps = (project: string) => this.call<Overlap[]>("GET", `/projects/${enc(project)}/overlaps`);
  search = (project: string, text: string) => this.call<Thread[]>("POST", `/projects/${enc(project)}/search`, { text });
  thread = (id: string) => this.call<Thread>("GET", `/threads/${enc(id)}`);
  send = (project: string, body: SendInput) => this.call<SendResult>("POST", `/projects/${enc(project)}/threads`, body);
  move = (id: string, body: MoveInput) => this.call<Thread>("POST", `/threads/${enc(id)}/moves`, body);
  close = (id: string) => this.call<Thread>("POST", `/threads/${enc(id)}/close`);
  reopen = (id: string, text?: string) => this.call<Thread>("POST", `/threads/${enc(id)}/reopen`, text ? { text } : undefined);
  claim = async (id: string) => (await this.call<{ claimed: boolean }>("POST", `/threads/${enc(id)}/claim`)).claimed;
  setActivity = (id: string, activity: Activity) => this.call("PUT", `/threads/${enc(id)}/activity`, { activity });

  publishNames = (project: string, files: Omit<SharedName, "owner">[]) => this.call("PUT", `/projects/${enc(project)}/files`, { files });
  sharedNames = (project: string) => this.call<SharedName[]>("GET", `/projects/${enc(project)}/files`);
  requestFile = (project: string, body: { from: string; path: string; reason: string }) =>
    this.call<Transfer>("POST", `/projects/${enc(project)}/files/request`, body);
  upload = (project: string, name: string, data: Buffer) =>
    this.call<Transfer>("POST", `/projects/${enc(project)}/files/upload?name=${enc(name)}`, data);
  transfers = () => this.call<Transfer[]>("GET", "/transfers");
  transfer = (id: string) => this.call<Transfer>("GET", `/transfers/${enc(id)}`);
  updateFile = (id: string, body: { state: "asking" } | { state: "refused"; reason: string }) => this.call<Transfer>("PATCH", `/transfers/${enc(id)}`, body);
  sendFile = (id: string, data: Buffer) => this.call<Transfer>("PUT", `/transfers/${enc(id)}/content`, data);
  content = async (id: string) => Buffer.from(await (await raw(this.base, this.token, "GET", `/transfers/${enc(id)}/content`)).arrayBuffer());
  collected = async (id: string) => void (await this.call("POST", `/transfers/${enc(id)}/collected`));

  /** One connection. Ends when it drops; the caller reconnects from the last event it handled. */
  async *events(after: number, signal: AbortSignal, onOpen: () => void): AsyncGenerator<HubEvent> {
    const silence = new AbortController();
    // The hub sends something every 20 seconds. Longer silence means the network is gone, for example after sleep.
    let timer = setTimeout(() => silence.abort(), 45_000);
    try {
      const res = await fetch(`${this.base}/events?after=${after}`, {
        headers: { authorization: `Bearer ${this.token}` }, redirect: "error", signal: AbortSignal.any([signal, silence.signal]),
      });
      if (!res.ok) throw new HubRefusal(res.status, "events", `The hub refused the connection (${res.status}).`);
      onOpen();
      let buffer = "";
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(), 45_000);
        buffer += chunk;
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          const data = part.split("\n").find((l) => l.startsWith("data: "));
          if (data) yield JSON.parse(data.slice(6)) as HubEvent;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
