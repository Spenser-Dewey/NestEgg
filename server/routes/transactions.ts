import "../types";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "../db/client";
import { buckets, transactions } from "../db/schema";
import { resolvePeriodId } from "../services/periods";
import { userId, nowTs } from "../utils/helpers";

/**
 * Fetches a bucket and verifies it belongs to the given user.
 * Returns null if not found or not owned by the user.
 */
async function getOwnedBucket(bucketId: number, uid: number) {
  const [bucket] = await db
    .select({ id: buckets.id, type: buckets.type, isArchived: buckets.isArchived })
    .from(buckets)
    .where(and(eq(buckets.id, bucketId), eq(buckets.userId, uid)))
    .limit(1);
  return bucket ?? null;
}

// ── Routes ────────────────────────────────────────────────────────────────────

export async function transactionRoutes(app: FastifyInstance) {
  /**
   * GET /transactions
   * Paginated list of all transactions for the current user.
   *
   * Query params:
   *   bucket_id   — filter to a specific bucket (use "unassigned" for null bucket_id)
   *   start_date  — Unix timestamp; only transactions on or after this date
   *   end_date    — Unix timestamp; only transactions on or before this date
   *   source      — "manual" | "import"
   *   limit       — default 20, max 100
   *   offset      — default 0
   */
  app.get<{
    Querystring: {
      bucket_id?:  string;
      start_date?: string;
      end_date?:   string;
      source?:     string;
      limit?:      string;
      offset?:     string;
    };
  }>("/transactions", async (request, reply) => {
    const uid    = userId(request);
    const limit  = Math.min(Number(request.query.limit  ?? 20), 100);
    const offset = Math.max(Number(request.query.offset ?? 0),  0);

    const conditions = [eq(transactions.userId, uid)];

    if (request.query.bucket_id === "unassigned") {
      conditions.push(sql`${transactions.bucketId} IS NULL`);
    } else if (request.query.bucket_id) {
      conditions.push(eq(transactions.bucketId, Number(request.query.bucket_id)));
    }

    if (request.query.start_date) {
      conditions.push(gte(transactions.date, Number(request.query.start_date)));
    }
    if (request.query.end_date) {
      conditions.push(lte(transactions.date, Number(request.query.end_date)));
    }
    if (request.query.source) {
      conditions.push(eq(transactions.source, request.query.source));
    }

    const filter = and(...conditions);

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

  /**
   * POST /transactions
   * Manually create a transaction.
   *
   * - amount: signed cents (negative = debit/expense, positive = credit/income)
   * - date:   Unix timestamp of when the transaction occurred
   * - If bucket_id is provided for a spending bucket, bucket_period_id is
   *   resolved from the transaction's date — not today's date — so backdated
   *   entries land in the correct period.
   */
  app.post<{
    Body: {
      merchant:  string;
      amount:    number;
      date:      number;
      bucketId?: number;
      notes?:    string;
    };
  }>("/transactions", {
    schema: {
      body: {
        type: "object",
        required: ["merchant", "amount", "date"],
        properties: {
          merchant: { type: "string", minLength: 1, maxLength: 200 },
          amount:   { type: "integer" },
          date:     { type: "integer" },
          bucketId: { type: "integer" },
          notes:    { type: "string", maxLength: 1000 },
        },
      },
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const { merchant, amount, date, bucketId, notes } = request.body;

    let bucketPeriodId: number | null = null;

    if (bucketId !== undefined) {
      const bucket = await getOwnedBucket(bucketId, uid);
      if (!bucket) {
        return reply.code(400).send({ error: "Bucket not found." });
      }
      if (bucket.isArchived) {
        return reply.code(400).send({ error: "Cannot assign transactions to an archived bucket." });
      }
      bucketPeriodId = await resolvePeriodId(bucketId, bucket.type, date);
    }

    const [txn] = await db
      .insert(transactions)
      .values({
        userId:         uid,
        bucketId:       bucketId ?? null,
        bucketPeriodId,
        merchant,
        amount,
        date,
        source:         "manual",
        notes:          notes ?? null,
        createdAt:      nowTs(),
      })
      .returning();

    return reply.code(201).send(txn);
  });

  /**
   * PUT /transactions/:id
   * Edit a transaction. All fields are optional.
   *
   * Reassignment rules:
   * - Setting bucketId to a new value re-resolves bucket_period_id from the
   *   (possibly updated) date.
   * - Setting bucketId to null clears bucket_period_id too.
   * - Changing only the date while keeping the same spending bucket also
   *   re-resolves bucket_period_id, since the transaction may have moved
   *   into a different period.
   */
  app.put<{
    Params: { id: string };
    Body: Partial<{
      merchant:  string;
      amount:    number;
      date:      number;
      bucketId:  number | null;
      notes:     string;
    }>;
  }>("/transactions/:id", {
    schema: {
      body: {
        type: "object",
        properties: {
          merchant: { type: "string", minLength: 1, maxLength: 200 },
          amount:   { type: "integer" },
          date:     { type: "integer" },
          // null is valid — means unassign from bucket
          bucketId: { type: ["integer", "null"] },
          notes:    { type: "string", maxLength: 1000 },
        },
      },
    },
  }, async (request, reply) => {
    const uid  = userId(request);
    const txId = Number(request.params.id);

    const [existing] = await db
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, txId), eq(transactions.userId, uid)))
      .limit(1);

    if (!existing) return reply.code(404).send({ error: "Transaction not found." });

    const { merchant, amount, date, bucketId, notes } = request.body;

    // Determine the effective bucket and date after this edit.
    const effectiveBucketId = bucketId !== undefined ? bucketId : existing.bucketId;
    const effectiveDate     = date     !== undefined ? date     : existing.date;

    // Re-resolve bucket_period_id whenever bucket or date changes on a
    // spending bucket. If the bucket is being cleared, so is the period.
    let bucketPeriodId = existing.bucketPeriodId;
    const bucketChanged = bucketId !== undefined && bucketId !== existing.bucketId;
    const dateChanged   = date     !== undefined && date     !== existing.date;

    if (effectiveBucketId === null) {
      bucketPeriodId = null;
    } else if (bucketChanged || dateChanged) {
      const bucket = await getOwnedBucket(effectiveBucketId, uid);
      if (!bucket) {
        return reply.code(400).send({ error: "Bucket not found." });
      }
      if (bucket.isArchived) {
        return reply.code(400).send({ error: "Cannot assign transactions to an archived bucket." });
      }
      bucketPeriodId = await resolvePeriodId(effectiveBucketId, bucket.type, effectiveDate);
    }

    const [updated] = await db
      .update(transactions)
      .set({
        ...(merchant  !== undefined && { merchant }),
        ...(amount    !== undefined && { amount }),
        ...(date      !== undefined && { date }),
        ...(bucketId  !== undefined && { bucketId }),
        ...(notes     !== undefined && { notes }),
        bucketPeriodId,
      })
      .where(and(eq(transactions.id, txId), eq(transactions.userId, uid)))
      .returning();

    return reply.send(updated);
  });

  /**
   * DELETE /transactions/:id
   * Permanently removes a transaction. There is no soft-delete here — a
   * deleted transaction is gone. If it was part of an import, the import's
   * unassigned_count is not retroactively adjusted.
   */
  app.delete<{ Params: { id: string } }>("/transactions/:id", async (request, reply) => {
    const uid  = userId(request);
    const txId = Number(request.params.id);

    const [existing] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.id, txId), eq(transactions.userId, uid)))
      .limit(1);

    if (!existing) return reply.code(404).send({ error: "Transaction not found." });

    await db
      .delete(transactions)
      .where(and(eq(transactions.id, txId), eq(transactions.userId, uid)));

    return reply.code(204).send();
  });

  /**
   * POST /transactions/bulk-assign
   * Bulk-assign unassigned transactions to buckets.
   * Works across transactions from any import (or manually created).
   *
   * Body: { assignments: [{ transactionId, bucketId }] }
   */
  app.post<{
    Body: { assignments: { transactionId: number; bucketId: number }[] };
  }>("/transactions/bulk-assign", {
    schema: {
      body: {
        type: "object",
        required: ["assignments"],
        properties: {
          assignments: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["transactionId", "bucketId"],
              properties: {
                transactionId: { type: "integer" },
                bucketId:      { type: "integer" },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const { assignments } = request.body;

    for (const { transactionId, bucketId } of assignments) {
      const [txn] = await db
        .select()
        .from(transactions)
        .where(and(eq(transactions.id, transactionId), eq(transactions.userId, uid)))
        .limit(1);
      if (!txn) continue;

      const bucket = await getOwnedBucket(bucketId, uid);
      if (!bucket || bucket.isArchived) continue;

      const bucketPeriodId = await resolvePeriodId(bucketId, bucket.type, txn.date);

      await db
        .update(transactions)
        .set({ bucketId, bucketPeriodId })
        .where(eq(transactions.id, transactionId));
    }

    const [{ remaining }] = await db
      .select({ remaining: sql<number>`COUNT(*)` })
      .from(transactions)
      .where(and(eq(transactions.userId, uid), sql`${transactions.bucketId} IS NULL`));

    return reply.send({ ok: true, assigned: assignments.length, remainingUnassigned: Number(remaining) });
  });
}
