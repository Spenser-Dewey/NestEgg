import Fastify from "fastify";
import secureSession from "@fastify/secure-session";
import staticFiles from "@fastify/static";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import path from "path";

import { authRoutes } from "./routes/auth";
import { bucketRoutes } from "./routes/buckets";
import { transactionRoutes } from "./routes/transactions";
import { dashboardRoutes } from "./routes/dashboard";
import { analysisRoutes } from "./routes/analysis";
import { settingsRoutes } from "./routes/settings";
import { importRoutes } from "./routes/import";
import { syncRoutes } from "./routes/sync";
import { requireAuth } from "./middleware/requireAuth";

// Routes that never require authentication
const PUBLIC_PATHS = new Set([
  "/login.html",
  "/auth/login",
  "/auth/register",
  "/auth/status",
]);

export async function buildApp() {
  const app = Fastify({ logger: true });

  // ── Plugins ────────────────────────────────────────────────────────────────

  await app.register(formbody);

  await app.register(multipart, {
    limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB max upload
  });

  await app.register(cors, {
    origin: false, // same-origin only; adjust if frontend is on a separate port
  });

  // Global rate limit — generous ceiling to catch runaway client loops.
  // /auth/login overrides this with a much tighter window (see routes/auth.ts).
  await app.register(rateLimit, {
    max:        300,
    timeWindow: "1 minute",
  });

  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 64) {
    throw new Error(
      "SESSION_SECRET must be set in .env and be at least 64 hex characters (32 bytes)."
    );
  }

  await app.register(secureSession, {
    secret: Buffer.from(secret, "hex"),
    salt:   Buffer.alloc(16, 0), // salt is baked into the key derivation; safe with a random 32-byte secret
    cookie: {
      path:     "/",
      httpOnly: true,             // not accessible from JavaScript
      sameSite: "strict",         // blocks CSRF
      secure:   process.env.NODE_ENV === "production", // HTTPS only in prod
      maxAge:   60 * 60 * 24 * 7, // 7 days
    },
  });

  // Serve all HTML files from the project root as static assets
  await app.register(staticFiles, {
    root:   path.join(process.cwd()),
    prefix: "/",
    // Only serve files we explicitly expose; everything else hits route handlers
    serve:  true,
    index:  false, // no automatic index.html
  });

  // ── Consistent error responses ─────────────────────────────────────────────
  // Fastify's default validation error format is verbose; flatten it to { error }.
  app.setErrorHandler((err: import("fastify").FastifyError, _request, reply) => {
    const status = err.statusCode ?? 500;
    if (status === 400 && err.validation) {
      const msg = err.validation
        .map((v: { message?: string }) => v.message ?? String(v))
        .join("; ");
      return reply.code(400).send({ error: `Validation error: ${msg}` });
    }
    reply.code(status).send({ error: err.message ?? "Internal server error" });
  });

  // ── Auth guard ─────────────────────────────────────────────────────────────

  app.addHook("onRequest", async (request, reply) => {
    // Let explicitly public paths through without a session check.
    // Note: PUBLIC_PATHS covers all auth endpoints; the startsWith guard is
    // intentionally removed to avoid accidentally whitelisting future /auth/* paths.
    if (PUBLIC_PATHS.has(request.url)) {
      return;
    }
    await requireAuth(request, reply);
  });

  // ── Routes ─────────────────────────────────────────────────────────────────

  await app.register(authRoutes);
  await app.register(bucketRoutes);
  await app.register(transactionRoutes);
  await app.register(dashboardRoutes);
  await app.register(analysisRoutes);
  await app.register(settingsRoutes);
  await app.register(importRoutes);
  await app.register(syncRoutes);

  // Redirect bare "/" to dashboard (requireAuth will bounce to login if needed)
  app.get("/", async (_req, reply) => {
    return reply.redirect("/Dashboard.html");
  });

  return app;
}