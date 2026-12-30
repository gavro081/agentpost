import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ActivityBody, AvailabilityBody, FileRequestBody, FileUpdateBody, LoginBody, MoveBody, ProfileBody, SendBody, SharedNamesBody, UploadQuery,
} from "../shared/api.ts";
import { RuleError } from "../shared/rules.ts";
import { Admin, HubError } from "./admin.ts";
import { Hub, type Caller } from "./service.ts";
import type { Store } from "./store.ts";

const HEARTBEAT_MS = 20_000;
const SWEEP_MS = 60_000;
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
      if (!caller) throw new HubError(401, "unauthorized", "Not signed in. Run `agentpost login`.");
      req.caller = caller;
    });

    api.get("/me", (req) => hub.me(req.caller));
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
      hub.threads(req.caller, project(req), (req.query as { all?: string }).all === undefined));
    api.post("/projects/:project/search", (req) =>
      hub.search(req.caller, project(req), z.strictObject({ text: z.string().max(8000) }).parse(req.body).text));
    api.post("/projects/:project/threads", (req) => hub.send(req.caller, project(req), SendBody.parse(req.body)));
    api.get("/threads/:id", (req) => hub.thread(req.caller, id(req)));
    api.post("/threads/:id/moves", (req) => hub.move(req.caller, id(req), MoveBody.parse(req.body)));
    api.post("/threads/:id/close", (req) => hub.close(req.caller, id(req)));
    api.post("/threads/:id/reopen", (req) => hub.reopen(req.caller, id(req)));
    api.post("/threads/:id/claim", (req) => ({ claimed: hub.claim(req.caller, id(req)) }));
    api.put("/threads/:id/activity", (req) => {
      hub.setActivity(req.caller, id(req), ActivityBody.parse(req.body).activity);
      return { ok: true };
    });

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
        // A revoked device must not keep listening on a connection it opened earlier.
        if (!hub.authenticate(key)) return stop();
        out.write(": still here\n\n");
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

  const sweep = setInterval(() => hub.expireDue(), SWEEP_MS);
  app.addHook("preClose", async () => {
    clearInterval(sweep);
    for (const stop of [...streams]) stop();
  });
  return app;
}
