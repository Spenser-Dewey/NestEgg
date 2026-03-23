import "../types";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { bucketPeriods, buckets, transactions } from "../db/schema";
import { ensureCurrentPeriods } from "../services/periods";
import { userId, nowTs } from "../utils/helpers";

/**
 * For a spending bucket, returns the current bucket_periods row (the one
 * whose window contains `now`), or undefined if none exists yet.
 */
async function currentPeriod(bucketId: number, now: number) {
  const [period] = await db
    .select()
    .from(bucketPeriods)
    .where(
      and(
        eq(bucketPeriods.bucketId, bucketId),
        sql`${bucketPeriods.periodStart} <= ${now}`,
        sql`${bucketPeriods.periodEnd}   >= ${now}`,
      ),
    )
    .limit(1);
  return period;
}

/**
 * Sum of all debits (negative amounts → returned as a positive integer)
 * for a given bucket_period_id.
 */
async function spentInPeriod(periodId: number): Promise<number> {
  const [row] = await db
    .select({
      spent: sql<number>`COALESCE(SUM(CASE WHEN ${transactions.amount} < 0 THEN ABS(${transactions.amount}) ELSE 0 END), 0)`,
    })
    .from(transactions)
    .where(eq(transactions.bucketPeriodId, periodId));
  return Number(row?.spent ?? 0);
}

/**
 * Net balance (sum of all signed amounts) for a savings bucket across all time.
 */
async function savedTotal(bucketId: number): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`COALESCE(SUM(${transactions.amount}), 0)` })
    .from(transactions)
    .where(eq(transactions.bucketId, bucketId));
  return Number(row?.total ?? 0);
}

/** Builds the computed summary fields for a single bucket row. */
async function buildBucketSummary(bucket: typeof buckets.$inferSelect, now: number) {
  if (bucket.type === "spending") {
    const period = await currentPeriod(bucket.id, now);
    const allocated = period?.allocatedAmount ?? bucket.monthlyLimit ?? 0;
    const spent = period ? await spentInPeriod(period.id) : 0;
    const remaining = allocated - spent;

    return {
      period: period
        ? { id: period.id, start: period.periodStart, end: period.periodEnd, allocatedAmount: period.allocatedAmount }
        : null,
      spent,
      remaining,
      percentUsed: allocated > 0 ? Math.round((spent / allocated) * 1000) / 10 : 0,
      timeRemaining: period ? Math.max(0, period.periodEnd - now) : null,
    };
  } else {
    // savings
    const saved = await savedTotal(bucket.id);
    const target = bucket.targetAmount ?? 0;
    const daysToDeadline = bucket.deadline
      ? Math.max(0, Math.ceil((bucket.deadline - now) / 86400))
      : null;

    return {
      saved,
      remainingToGoal: target > 0 ? Math.max(0, target - saved) : null,
      percentComplete: target > 0 ? Math.round((saved / target) * 1000) / 10 : null,
      daysToDeadline,
    };
  }
}

// ── Route schemas ─────────────────────────────────────────────────────────────

const bucketBodySchema = {
  type: "object",
  properties: {
    name:         { type: "string", minLength: 1, maxLength: 100 },
    icon:         { type: "string", maxLength: 64 },
    color:        { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
    description:  { type: "string", maxLength: 500 },
    type:         { type: "string", enum: ["spending", "savings"] },
    monthlyLimit: { type: "integer", minimum: 1 },
    targetAmount: { type: "integer", minimum: 1 },
    deadline:     { type: "integer", minimum: 0 },
    // resetDay clamped to 1–28 so every month has that day
    resetDay:     { type: "integer", minimum: 1, maximum: 28 },
    sortOrder:    { type: "integer", minimum: 0 },
  },
} as const;

// ── Routes ────────────────────────────────────────────────────────────────────

export async function bucketRoutes(app: FastifyInstance) {
  /**
   * GET /buckets
   * All non-archived buckets for the current user, sorted by sort_order.
   * Each row includes computed balance/progress fields.
   */
  app.get("/buckets", async (request, reply) => {
    const uid = userId(request);
    const now = nowTs();

    // Make sure spending buckets have a current period row before we query.
    await ensureCurrentPeriods(uid);

    const rows = await db
      .select()
      .from(buckets)
      .where(and(eq(buckets.userId, uid), eq(buckets.isArchived, 0)))
      .orderBy(asc(buckets.sortOrder), asc(buckets.id));

    const result = await Promise.all(
      rows.map(async (b) => ({ ...b, ...(await buildBucketSummary(b, now)) })),
    );

    return reply.send(result);
  });

  /**
   * POST /buckets
   * Create a new spending or savings bucket.
   */
  app.post<{
    Body: {
      name: string;
      type: "spending" | "savings";
      icon?: string;
      color?: string;
      description?: string;
      monthlyLimit?: number;
      targetAmount?: number;
      deadline?: number;
      resetDay?: number;
      sortOrder?: number;
    };
  }>("/buckets", {
    schema: {
      body: {
        ...bucketBodySchema,
        required: ["name", "type"],
      },
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const { name, type, icon, color, description, monthlyLimit, targetAmount, deadline, resetDay, sortOrder } = request.body;

    if (type === "spending" && !monthlyLimit) {
      return reply.code(400).send({ error: "monthly_limit is required for spending buckets." });
    }
    if (type === "savings" && !targetAmount) {
      return reply.code(400).send({ error: "target_amount is required for savings buckets." });
    }

    const [bucket] = await db
      .insert(buckets)
      .values({
        userId:       uid,
        name,
        type,
        icon:         icon ?? null,
        color:        color ?? null,
        description:  description ?? null,
        monthlyLimit: monthlyLimit ?? null,
        targetAmount: targetAmount ?? null,
        deadline:     deadline ?? null,
        resetDay:     resetDay ?? 1,
        sortOrder:    sortOrder ?? 0,
        createdAt:    nowTs(),
      })
      .returning();

    // If spending, immediately create the current period row.
    if (bucket.type === "spending") {
      await ensureCurrentPeriods(uid);
    }

    return reply.code(201).send(bucket);
  });

  /**
   * GET /buckets/:id
   * Full bucket detail: computed fields + last 10 transactions.
   */
  app.get<{ Params: { id: string } }>("/buckets/:id", async (request, reply) => {
    const uid = userId(request);
    const bucketId = Number(request.params.id);
    const now = nowTs();

    const [bucket] = await db
      .select()
      .from(buckets)
      .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
      .limit(1);

    if (!bucket) return reply.code(404).send({ error: "Bucket not found." });

    if (bucket.type === "spending") {
      await ensureCurrentPeriods(uid);
    }

    const summary = await buildBucketSummary(bucket, now);

    // Recent transactions (last 10)
    const recentTxns = await db
      .select()
      .from(transactions)
      .where(eq(transactions.bucketId, bucketId))
      .orderBy(desc(transactions.date), desc(transactions.id))
      .limit(10);

    return reply.send({ ...bucket, ...summary, recentTransactions: recentTxns });
  });

  /**
   * PUT /buckets/:id
   * Update any bucket fields. If monthlyLimit changes on a spending bucket,
   * the *next* period will snapshot the new value; the current period is
   * left unchanged (its allocatedAmount was snapshotted at creation).
   */
  app.put<{
    Params: { id: string };
    Body: Partial<{
      name: string;
      icon: string;
      color: string;
      description: string;
      monthlyLimit: number;
      targetAmount: number;
      deadline: number;
      resetDay: number;
      sortOrder: number;
      isArchived: number;
    }>;
  }>("/buckets/:id", {
    schema: {
      body: bucketBodySchema,
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const bucketId = Number(request.params.id);

    const [existing] = await db
      .select()
      .from(buckets)
      .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
      .limit(1);

    if (!existing) return reply.code(404).send({ error: "Bucket not found." });

    const { name, icon, color, description, monthlyLimit, targetAmount, deadline, resetDay, sortOrder, isArchived } = request.body;

    const [updated] = await db
      .update(buckets)
      .set({
        ...(name         !== undefined && { name }),
        ...(icon         !== undefined && { icon }),
        ...(color        !== undefined && { color }),
        ...(description  !== undefined && { description }),
        ...(monthlyLimit !== undefined && { monthlyLimit }),
        ...(targetAmount !== undefined && { targetAmount }),
        ...(deadline     !== undefined && { deadline }),
        ...(resetDay     !== undefined && { resetDay }),
        ...(sortOrder    !== undefined && { sortOrder }),
        ...(isArchived   !== undefined && { isArchived }),
      })
      .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
      .returning();

    return reply.send(updated);
  });

  /**
   * DELETE /buckets/:id
   * Soft-archives the bucket (is_archived = 1). Transactions remain linked by
   * default so the historical record is preserved.
   *
   * Query param:
   *   ?unassign=true — also nulls out bucket_id and bucket_period_id on every
   *                    linked transaction, returning them to the unassigned queue.
   *                    Use this only when you want a full wipe, not a tidy archive.
   */
  app.delete<{
    Params: { id: string };
    Querystring: { unassign?: string };
  }>("/buckets/:id", async (request, reply) => {
    const uid = userId(request);
    const bucketId = Number(request.params.id);
    const shouldUnassign = request.query.unassign === "true";

    const [existing] = await db
      .select({ id: buckets.id })
      .from(buckets)
      .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
      .limit(1);

    if (!existing) return reply.code(404).send({ error: "Bucket not found." });

    if (shouldUnassign) {
      await db
        .update(transactions)
        .set({ bucketId: null, bucketPeriodId: null })
        .where(eq(transactions.bucketId, bucketId));
    }

    await db
      .update(buckets)
      .set({ isArchived: 1 })
      .where(eq(buckets.id, bucketId));

    return reply.code(204).send();
  });

  /**
   * GET /buckets/:id/transactions
   * Paginated transactions for a bucket.
   * - Spending: defaults to the current period; pass ?all=true for all time.
   * - Savings: always returns all time (no period concept).
   *
   * Query params: limit (default 20, max 100), offset (default 0), all (boolean)
   */
  app.get<{
    Params: { id: string };
    Querystring: { limit?: string; offset?: string; all?: string };
  }>("/buckets/:id/transactions", async (request, reply) => {
    const uid = userId(request);
    const bucketId = Number(request.params.id);
    const now = nowTs();

    const limit  = Math.min(Number(request.query.limit  ?? 20), 100);
    const offset = Math.max(Number(request.query.offset ?? 0),  0);
    const allTime = request.query.all === "true";

    const [bucket] = await db
      .select()
      .from(buckets)
      .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
      .limit(1);

    if (!bucket) return reply.code(404).send({ error: "Bucket not found." });

    // For spending buckets, scope to current period unless ?all=true
    let periodId: number | null = null;
    if (bucket.type === "spending" && !allTime) {
      await ensureCurrentPeriods(uid);
      const period = await currentPeriod(bucketId, now);
      periodId = period?.id ?? null;
    }

    const filter =
      bucket.type === "spending" && !allTime && periodId !== null
        ? and(eq(transactions.bucketId, bucketId), eq(transactions.bucketPeriodId, periodId))
        : eq(transactions.bucketId, bucketId);

    const [rows, [{ total }]] = await Promise.all([
      db
        .select()
        .from(transactions)
        .where(filter)
        .orderBy(desc(transactions.date), desc(transactions.id))
        .limit(limit)
        .offset(offset),
      db
        .select({ total: sql<number>`COUNT(*)` })
        .from(transactions)
        .where(filter),
    ]);

    return reply.send({ data: rows, total: Number(total), limit, offset });
  });
}
