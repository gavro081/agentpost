// Serves the built web page. The few files are read once at start.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";

const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function servePage(app: FastifyInstance) {
  // The same place seen from src/hub and dist/hub.
  const root = fileURLToPath(new URL("../../dist/web/", import.meta.url));
  if (!existsSync(`${root}index.html`)) {
    app.get("/", (_req, reply) => reply.type("text/plain").send("agentpost hub. The web page is not built; run: npm run build"));
    return;
  }
  const secure = (reply: FastifyReply) =>
    reply.header("content-security-policy", POLICY).header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer");
  const index = readFileSync(`${root}index.html`);
  app.get("/", (_req, reply) => secure(reply).header("cache-control", "no-cache").type("text/html; charset=utf-8").send(index));
  for (const file of readdirSync(`${root}assets`)) {
    const content = readFileSync(`${root}assets/${file}`);
    app.get(`/assets/${file}`, (_req, reply) =>
      secure(reply).header("cache-control", "public, max-age=31536000, immutable").type(TYPES[extname(file)] ?? "application/octet-stream").send(content));
  }
}
