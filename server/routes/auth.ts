import "../types";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcrypt";
import { db } from "../db/client";
import { users, settings } from "../db/schema";
import { eq, count } from "drizzle-orm";
import { nowTs } from "../utils/helpers";

const BCRYPT_ROUNDS = 12;

export async function authRoutes(app: FastifyInstance) {
  /**
   * GET /auth/status
   * Returns whether any user account exists (used by the login page to decide
   * whether to show Register vs Login).
   */
  app.get("/auth/status", async (_req, reply) => {
    const [{ value }] = await db
      .select({ value: count() })
      .from(users);
    return reply.send({ registered: value > 0 });
  });

  /**
   * POST /auth/register
   * Creates the one and only user account.
   * Returns 409 if an account already exists.
   */
  app.post<{
    Body: { email: string; password: string };
  }>("/auth/register", {
    schema: {
      body: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email:    { type: "string", format: "email" },
          password: { type: "string", minLength: 8 },
        },
      },
    },
  }, async (request, reply) => {
    const [{ value: existingCount }] = await db
      .select({ value: count() })
      .from(users);

    if (existingCount > 0) {
      return reply.code(409).send({ error: "An account already exists." });
    }

    const { email, password } = request.body;
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const [user] = await db
      .insert(users)
      .values({ email, passwordHash, createdAt: nowTs() })
      .returning({ id: users.id });

    // Create default settings row for the new user
    await db.insert(settings).values({ userId: user.id });

    request.session.set("userId", user.id);
    return reply.code(201).send({ ok: true });
  });

  /**
   * POST /auth/login
   * Validates credentials and creates a session.
   */
  app.post<{
    Body: { email: string; password: string };
  }>("/auth/login", {
    config: {
      rateLimit: { max: 10, timeWindow: "15 minutes" },
    },
    schema: {
      body: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email:    { type: "string" },
          password: { type: "string" },
        },
      },
    },
  }, async (request, reply) => {
    const { email, password } = request.body;

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (!user) {
      // Perform a dummy hash comparison to prevent timing attacks that reveal
      // whether an email address is registered.
      await bcrypt.compare(password, "$2b$12$invalidhashpadding000000000000000000000000000000000000000");
      return reply.code(401).send({ error: "Invalid email or password." });
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return reply.code(401).send({ error: "Invalid email or password." });
    }

    request.session.set("userId", user.id);
    return reply.send({ ok: true });
  });

  /**
   * POST /auth/logout
   * Destroys the session.
   */
  app.post("/auth/logout", async (request, reply) => {
    request.session.delete();
    return reply.send({ ok: true });
  });
}