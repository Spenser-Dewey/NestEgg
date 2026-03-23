import "../types";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { settings } from "../db/schema";
import { userId } from "../utils/helpers";

export async function settingsRoutes(app: FastifyInstance) {
  /**
   * GET /settings
   * Returns the current user's settings row.
   */
  app.get("/settings", async (request, reply) => {
    const uid = userId(request);

    const [row] = await db
      .select()
      .from(settings)
      .where(eq(settings.userId, uid))
      .limit(1);

    if (!row) return reply.code(404).send({ error: "Settings not found." });

    return reply.send(row);
  });

  /**
   * PUT /settings
   * Partial update of user settings. All fields are optional.
   */
  app.put<{
    Body: Partial<{
      monthlyIncome:        number;
      currentPortfolio:     number;
      fireTargetOverride:   number | null;
      fireMultiplier:       number;
      burnRateWindowMonths: number;
      currency:             string;
    }>;
  }>("/settings", {
    schema: {
      body: {
        type: "object",
        properties: {
          monthlyIncome:        { type: "integer", minimum: 0 },
          currentPortfolio:     { type: "integer", minimum: 0 },
          fireTargetOverride:   { type: ["integer", "null"], minimum: 0 },
          fireMultiplier:       { type: "integer", minimum: 1 },
          burnRateWindowMonths: { type: "integer", minimum: 1, maximum: 24 },
          currency:             { type: "string", minLength: 3, maxLength: 3 },
        },
      },
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const { monthlyIncome, currentPortfolio, fireTargetOverride,
            fireMultiplier, burnRateWindowMonths, currency } = request.body;

    const [existing] = await db
      .select({ id: settings.id })
      .from(settings)
      .where(eq(settings.userId, uid))
      .limit(1);

    if (!existing) return reply.code(404).send({ error: "Settings not found." });

    const [updated] = await db
      .update(settings)
      .set({
        ...(monthlyIncome        !== undefined && { monthlyIncome }),
        ...(currentPortfolio     !== undefined && { currentPortfolio }),
        ...(fireTargetOverride   !== undefined && { fireTargetOverride }),
        ...(fireMultiplier       !== undefined && { fireMultiplier }),
        ...(burnRateWindowMonths !== undefined && { burnRateWindowMonths }),
        ...(currency             !== undefined && { currency }),
      })
      .where(eq(settings.userId, uid))
      .returning();

    return reply.send(updated);
  });
}
