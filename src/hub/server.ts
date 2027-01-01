import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ActivityBody, AvailabilityBody, FeaturesBody, FileRequestBody, FileUpdateBody, LoginBody, MoveBody, ProfileBody, ReopenBody, ReportBody, SendBody, SharedNamesBody, SignOutBody, StartWorkBody, UpdateWorkBody, UploadQuery, UsageBody,
} from "../shared/api.ts";
import { RuleError } from "../shared/rules.ts";
import { Admin, HubError } from "./admin.ts";
import { Hub, WEB_SESSION_MS, type Caller } from "./service.ts";
import type { Store } from "./store.ts";
import { servePage } from "./page.ts";

const HEARTBEAT_MS = 20_000;
const SWEEP_MS = 60_000;
/** How many closed threads a list has if the caller does not say. */
const CLOSED_THREADS = 200;
const MAX_FILE = 25 * 1024 * 1024;

declare module "fastify" {
  interface FastifyRequest {
    caller: Caller;
  }
}

const bytes = (body: unknown): Buffer => {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (!Buffer.isBuffer(body)) throw new HubError(400, "bad-request", "Send the file as application/octet-stream.");
  return body;
};

export function buildServer(store: Store, now: () => number = Date.now): FastifyInstance {
  const app = Fastify({ bodyLimit: 256 * 1024, forceCloseConnections: true });
  const hub = new Hub(store, now);
  const admin = new Admin(store, now);
  const token = (req: FastifyRequest) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const project = (req: FastifyRequest) => (req.params as { project: string }).project;

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof HubError) return reply.code(e.status).send({ code: e.code, message: e.message });
    if (e instanceof RuleError) return reply.code(409).send({ code: e.code, message: e.message });
    if (e instanceof z.ZodError) return reply.code(400).send({ code: "bad-request", message: z.prettifyError(e) });
    const status = (e as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ code: "bad-request", message: (e as Error).message });
    console.error(e);
    return reply.code(500).send({ code: "internal", message: "The hub had an internal error." });
  });

  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get("/health", () => ({ ok: true }));
  app.post("/login", (req) => {
    const { code, device } = LoginBody.parse(req.body);
    return admin.login(code, device);
  });

  const streams = new Set<() => void>();

  app.register(async (api) => {
    api.addHook("onRequest", async (req) => {
      const caller = hub.authenticate(token(req));
      if (!caller) throw new HubError(401, "unauthorized", "This device is not signed in, or no longer. Ask your admin for a new invite code, then run `agentpost login`.");
      req.caller = caller;
    });

    api.get("/me", (req) => hub.me(req.caller));
    api.post("/sign-out", (req) => {
      const { successor } = SignOutBody.parse(req.body ?? {});
      const next = successor === undefined ? undefined : hub.authenticate(successor);
      // Another account gets nothing of this one.
      admin.signOut(req.caller.device, next?.account === req.caller.account ? next.device : undefined);
      return { ok: true };
    });
    api.put("/me/availability", (req) => {
      hub.setAvailability(req.caller, AvailabilityBody.parse(req.body).availability);
      return hub.me(req.caller);
    });
    api.get("/projects/:project/members", (req) => hub.members(req.caller, project(req)));
    api.put("/projects/:project/profile", (req) => {
      hub.setProfile(req.caller, project(req), ProfileBody.parse(req.body));
      return { ok: true };
    });
    api.get("/projects/:project/threads", (req) =>
      hub.threads(req.caller, project(req), (req.query as { all?: string }).all === undefined ? 0 : CLOSED_THREADS));
    api.post("/projects/:project/search", (req) =>
      hub.search(req.caller, project(req), z.strictObject({ text: z.string().max(8000) }).parse(req.body).text));
    api.post("/projects/:project/threads", (req) => hub.send(req.caller, project(req), SendBody.parse(req.body)));
    api.get("/threads/:id", (req) => hub.thread(req.caller, id(req)));
    api.post("/threads/:id/moves", (req) => hub.move(req.caller, id(req), MoveBody.parse(req.body)));
    api.post("/threads/:id/close", (req) => hub.close(req.caller, id(req)));
    api.post("/threads/:id/reopen", (req) => hub.reopen(req.caller, id(req), ReopenBody.parse(req.body ?? {}).text));
    api.post("/threads/:id/claim", (req) => ({ claimed: hub.claim(req.caller, id(req)) }));
    api.put("/threads/:id/activity", (req) => {
      hub.setActivity(req.caller, id(req), ActivityBody.parse(req.body).activity);
      return { ok: true };
    });

    api.post("/web-code", (req) => ({ code: hub.webCode(req.caller) }));
    api.post("/threads/:id/usage", (req) => {
      hub.addUsage(req.caller, id(req), UsageBody.parse(req.body));
      return { ok: true };
    });

    api.get("/projects/:project/who", (req) =>
      ({ name: hub.whoIs(req.caller, project(req), z.object({ to: z.string().min(1).max(200) }).parse(req.query).to) }));
    api.put("/projects/:project/work", { bodyLimit: 2 * 1024 * 1024 }, (req) => {
      hub.board.report(req.caller, project(req), ReportBody.parse(req.body));
      return { ok: true };
    });
    api.post("/projects/:project/work", (req) => hub.board.start(req.caller, project(req), StartWorkBody.parse(req.body)));
    api.patch("/projects/:project/work/:id", (req) => hub.board.update(req.caller, project(req), Number(id(req)), UpdateWorkBody.parse(req.body)));
    api.get("/projects/:project/work", (req) => hub.board.list(req.caller, project(req)));
    api.get("/projects/:project/overlaps", (req) => hub.board.overlaps(req.caller, project(req)));

    api.put("/projects/:project/files", { bodyLimit: 2 * 1024 * 1024 }, (req) => {
      hub.publishNames(req.caller, project(req), SharedNamesBody.parse(req.body));
      return { ok: true };
    });
    api.get("/projects/:project/files", (req) => hub.sharedNames(req.caller, project(req)));
    api.post("/projects/:project/files/request", (req) => hub.requestFile(req.caller, project(req), FileRequestBody.parse(req.body)));
    api.post("/projects/:project/files/upload", { bodyLimit: MAX_FILE }, (req) =>
      hub.upload(req.caller, project(req), UploadQuery.parse(req.query).name, bytes(req.body)));
    api.get("/transfers", (req) => hub.openTransfers(req.caller));
    api.get("/transfers/:id", (req) => hub.transfer(req.caller, id(req)));
    api.patch("/transfers/:id", (req) => hub.updateFile(req.caller, id(req), FileUpdateBody.parse(req.body)));
    api.put("/transfers/:id/content", { bodyLimit: MAX_FILE }, (req) => hub.sendFile(req.caller, id(req), bytes(req.body)));
    api.get("/transfers/:id/content", (req, reply) => reply.type("application/octet-stream").send(hub.content(req.caller, id(req))));
    api.post("/transfers/:id/collected", (req) => {
      hub.collected(req.caller, id(req));
      return { ok: true };
    });

    api.get("/events", (req, reply) => {
      const { after } = z.object({ after: z.coerce.number().int().min(0).default(0) }).parse(req.query);
      const { caller } = req;
      const key = token(req);
      // After restoring an older database, a client may be ahead of us. It then gets everything again.
      let last = after > hub.lastEvent() ? 0 : after;
      reply.hijack();
      const out = reply.raw;
      out.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
      const flush = () => {
        for (let batch = hub.events(caller, last); batch.length; batch = hub.events(caller, last))
          for (const e of batch) {
            out.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
            last = e.id;
          }
      };
      const unsubscribe = hub.subscribe(caller, flush);
      const beat = setInterval(() => {
        try {
          // A revoked device must not keep listening on a connection it opened earlier.
          if (!hub.authenticate(key)) return stop();
          out.write(": still here\n\n");
        } catch (e) {
          // Unchecked, it may not stay either. The client connects again.
          console.error(`Closed an event stream: ${(e as Error).message}`);
          stop();
        }
      }, HEARTBEAT_MS);
      const stop = () => {
        clearInterval(beat);
        unsubscribe();
        streams.delete(stop);
        out.end();
      };
      streams.add(stop);
      req.raw.on("close", stop);
      out.write(": connected\n\n");
      flush();
    });
  });

  // What the web page may do: read, step in as a person, and manage a project. It is no client, so it
  // cannot claim threads, speak for an agent or touch files.
  const COOKIE = "agentpost_session";
  const session = (req: FastifyRequest) => new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
  const cookie = (req: FastifyRequest, value: string, seconds: number) =>
    `${COOKIE}=${value}; Path=/web; HttpOnly; SameSite=Strict; Max-Age=${seconds}${
      req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`;
  const closed = z.object({ closed: z.coerce.number().int().min(0).default(CLOSED_THREADS) });
  const days = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });

  app.register(async (web) => {
    web.addHook("onRequest", async (req) => {
      // Another site cannot add this header, so it cannot act through someone's session.
      if (req.method !== "GET" && req.headers["x-agentpost"] !== "web") throw new HubError(403, "forbidden", "Not from the agentpost page.");
      if (req.routeOptions.url === "/web/session" && req.method === "POST") return;
      const caller = hub.webCaller(session(req));
      if (!caller) throw new HubError(401, "unauthorized", "Not signed in.");
      req.caller = caller;
    });
    web.post("/session", (req, reply) => {
      const value = hub.webSession(z.strictObject({ code: z.string().max(200) }).parse(req.body).code);
      return reply.header("set-cookie", cookie(req, value, WEB_SESSION_MS / 1000)).send({ ok: true });
    });
    web.delete("/session", (req, reply) => {
      hub.endWebSession(session(req));
      return reply.header("set-cookie", cookie(req, "", 0)).send({ ok: true });
    });
    web.get("/me", (req) => hub.me(req.caller));
    web.get("/projects/:project/members", (req) => hub.members(req.caller, project(req)));
    web.get("/projects/:project/threads", (req) => hub.threads(req.caller, project(req), closed.parse(req.query).closed));
    web.get("/projects/:project/work", (req) => hub.board.list(req.caller, project(req)));
    web.get("/projects/:project/requests", (req) => hub.board.requests(req.caller, project(req)));
    web.get("/projects/:project/usage", (req) => hub.usage(req.caller, project(req), days.parse(req.query).days));
    web.get("/threads/:id", (req) => hub.thread(req.caller, id(req)));
    web.post("/threads/:id/moves", (req) => hub.move(req.caller, id(req), { ...MoveBody.parse(req.body), by: "human", files: [] }));
    web.post("/threads/:id/close", (req) => hub.close(req.caller, id(req)));
    web.post("/threads/:id/reopen", (req) => hub.reopen(req.caller, id(req), ReopenBody.parse(req.body ?? {}).text));
    const member = (req: FastifyRequest) => (req.params as { name: string }).name;
    web.post("/projects/:project/members/:name", (req) => {
      hub.addMember(req.caller, project(req), member(req));
      return {};
    });
    web.put("/projects/:project/members/:name", (req) => {
      hub.setMember(req.caller, project(req), member(req), z.strictObject({ role: z.enum(["admin", "member"]) }).parse(req.body).role);
      return { ok: true };
    });
    web.delete("/projects/:project/members/:name", (req) => {
      hub.removeMember(req.caller, project(req), member(req));
      return { ok: true };
    });
    web.put("/projects/:project/features", (req) => {
      hub.setFeatures(req.caller, project(req), FeaturesBody.parse(req.body));
      return { ok: true };
    });
  }, { prefix: "/web" });
  servePage(app);

  // Only once it listens: a hub that fails to start must not be kept alive by its timer.
  let sweep: NodeJS.Timeout | undefined;
  app.addHook("onListen", (done) => {
    sweep = setInterval(() => {
      // A locked database or a full disk must not stop the hub. The next sweep tries again.
      try {
        hub.expireDue();
      } catch (e) {
        console.error(`Could not expire what is due: ${(e as Error).message}`);
      }
    }, SWEEP_MS);
    done();
  });
  app.addHook("preClose", async () => {
    clearInterval(sweep);
    for (const stop of [...streams]) stop();
  });
  return app;
}
