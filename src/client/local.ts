// How the CLI, the MCP tools and the hooks reach the client program: a socket only this user can open.
import { chmodSync, existsSync, openSync, unlinkSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { ensureHome, loadConfig, loadCredentials, paths } from "./config.ts";
import { cliCommand } from "./self.ts";

/** What a handler can know about the one who called. */
export interface Reply {
  /** Aborted when the caller went away before the reply reached it. */
  gone: AbortSignal;
  /** Each is called once at the end, and told whether the reply was written to a caller that was still there. */
  after: ((delivered: boolean) => void)[];
}
export type Handler = (method: string, params: any, reply: Reply) => Promise<unknown>;

export class NotRunning extends Error {
  constructor() {
    super("The agentpost client is not running. Start it with: agentpost start");
  }
}

export class AlreadyRunning extends Error {
  constructor() {
    super("The agentpost client is already running.");
  }
}

export function callDaemon<T = any>(method: string, params: object = {}, timeoutMs = 130_000, socketPath = paths().socket, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: "POST", path: "/", timeout: timeoutMs, ...(signal && { signal }) }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => {
        try {
          const data = JSON.parse(body);
          if (res.statusCode === 200) resolve(data.result as T);
          else reject(Object.assign(new Error(data.message), { code: data.code }));
        } catch (e) {
          reject(e as Error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("The agentpost client did not answer in time.")));
    req.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new NotRunning() : e));
    req.end(JSON.stringify({ method, params }));
  });
}

/** One that does not answer in time counts as running too. */
const answers = () => callDaemon("ping", {}, 2000).then(() => true, (e) => !(e instanceof NotRunning));

/** Kept here, because the lock would end when this is garbage collected. */
let lock: DatabaseSync | undefined;
/**
 * Makes this process the only client, until it ends. Call it before touching the socket or the state.
 * The lock is an open transaction on an empty database: the system drops it however the process ends, and child
 * processes do not get it. The file itself means nothing and stays.
 */
export async function claimClient() {
  ensureHome();
  lock = new DatabaseSync(paths().lock);
  lock.exec("PRAGMA journal_mode = MEMORY"); // no journal file for a crash to leave behind
  for (let i = 0; ; i++) {
    try {
      // Not EXCLUSIVE: with that, two can block each other and both lose.
      lock.exec("BEGIN IMMEDIATE");
      break;
    } catch (e) {
      if ((e as { errcode?: number }).errcode !== 5) throw e; // 5 is SQLITE_BUSY
    }
    // The other one may still be starting, or may be about to end. Then this one is needed.
    if (i === 150 || (await answers())) throw new AlreadyRunning();
    await new Promise((r) => setTimeout(r, 100));
  }
  // Clients from before this lock only have the socket.
  if (await answers()) throw new AlreadyRunning();
}

export async function serveLocal(handler: Handler): Promise<Server> {
  ensureHome();
  const { socket } = paths();
  if (existsSync(socket)) {
    if (await answers()) throw new AlreadyRunning();
    unlinkSync(socket);
  }
  const server = createServer((req, res) => {
    let body = "";
    const gone = new AbortController();
    const after: Reply["after"] = [];
    const end = (delivered: boolean) => {
      for (const f of after.splice(0))
        try { f(delivered); } catch (e) { console.error(`after a reply: ${(e as Error).message}`); }
    };
    // "finish" does not come when the write failed. "close" always comes, and last.
    res.on("finish", () => end(true)).on("close", () => {
      if (!res.writableFinished) gone.abort();
      end(false);
    });
    req.setEncoding("utf8").on("data", (d) => (body += d)).on("end", async () => {
      try {
        const { method, params } = JSON.parse(body);
        const result = await handler(method, params, { gone: gone.signal, after });
        if (gone.signal.aborted) return end(false);
        res.end(JSON.stringify({ result: result ?? null }));
      } catch (e) {
        end(false);
        res.statusCode = 400;
        res.end(JSON.stringify({ message: (e as Error).message, code: (e as { code?: string }).code }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  chmodSync(socket, 0o600);
  return server;
}

const alive = () => callDaemon("ping", {}, 2000).then(() => true, (e) => { if (e instanceof NotRunning) return false; throw e; });

/** Starts the client in the background if it is not running yet. */
export async function ensureDaemon() {
  if (await alive()) return;
  // Their mistakes are shown here, and not only in the log.
  loadCredentials();
  loadConfig();
  const log = openSync(paths().log, "a", 0o600);
  const [command, ...args] = cliCommand("start");
  spawn(command!, args, { detached: true, stdio: ["ignore", log, log] }).unref();
  await untilRunning();
}
export async function untilRunning() {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await alive()) return;
  }
  throw new Error(`The agentpost client did not start. See ${paths().log}`);
}

/** Waits until the client is really gone, so that the next one does not run next to it. Says whether there was one. */
export async function stopDaemon(): Promise<boolean> {
  const pid = await callDaemon<number | null>("stop", {}, 5000).catch((e) => { if (e instanceof NotRunning) return undefined; throw e; });
  if (pid === undefined) return false;
  // It closes its socket first and then ends its agents. Clients from before this change do not tell their process number.
  const there = async () => { try { return pid === null ? await alive() : process.kill(pid, 0); } catch { return false; } };
  for (let i = 0; i < 150; i++) {
    if (!(await there())) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("The agentpost client was told to stop, but is still busy stopping.");
}
