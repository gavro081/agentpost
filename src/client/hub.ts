// Talks to the hub. The client always connects out; nothing connects to this machine.
import type { Activity, Availability, HubEvent, Me, Member, MoveInput, SendInput, SendResult, Thread, ThreadSummary } from "../shared/api.ts";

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
  const res = await fetch(base + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  if (!res.ok) throw new HubRefusal(res.status, data.code ?? "error", data.message ?? `The hub answered with ${res.status}.`);
  return data as T;
}

export const login = (hub: string, code: string, device: string) =>
  request<{ token: string; account: string }>(checkAddress(hub), undefined, "POST", "/login", { code, device });

const enc = encodeURIComponent;

export class HubClient {
  private readonly base: string;
  private readonly token: string;
  constructor(base: string, token: string) {
    this.base = checkAddress(base);
    this.token = token;
  }
  private call<T>(method: string, path: string, body?: object) {
    return request<T>(this.base, this.token, method, path, body);
  }
  me = () => this.call<Me>("GET", "/me");
  setAvailability = (availability: Availability) => this.call<Me>("PUT", "/me/availability", { availability });
  members = (project: string) => this.call<Member[]>("GET", `/projects/${enc(project)}/members`);
  threads = (project: string, all = false) => this.call<ThreadSummary[]>("GET", `/projects/${enc(project)}/threads${all ? "?all" : ""}`);
  thread = (id: string) => this.call<Thread>("GET", `/threads/${enc(id)}`);
  send = (project: string, body: SendInput) => this.call<SendResult>("POST", `/projects/${enc(project)}/threads`, body);
  move = (id: string, body: MoveInput) => this.call<Thread>("POST", `/threads/${enc(id)}/moves`, body);
  close = (id: string) => this.call<Thread>("POST", `/threads/${enc(id)}/close`);
  reopen = (id: string) => this.call<Thread>("POST", `/threads/${enc(id)}/reopen`);
  claim = async (id: string) => (await this.call<{ claimed: boolean }>("POST", `/threads/${enc(id)}/claim`)).claimed;
  setActivity = (id: string, activity: Activity) => this.call("PUT", `/threads/${enc(id)}/activity`, { activity });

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
