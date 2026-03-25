import "../types";
import type { FastifyInstance } from "fastify";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { db } from "../db/client";
import { buckets, settings, transactions } from "../db/schema";
import { userId, nowTs, monthBounds } from "../utils/helpers";

// ── Route ─────────────────────────────────────────────────────────────────────

export async function analysisRoutes(app: FastifyInstance) {
  /**
   * GET /analysis
   * Financial analysis for a given month.
   *
   * Query params:
   *   month — "YYYY-MM" (default: current month)
   *
   * Response shape:
   * {
   *   month:              string        — "YYYY-MM" label for the analysed month
   *   inflow:             number        — cents; sum of credits in the month
   *   outflow:            number        — cents; sum of debits (positive) in the month
   *   efficiencyScore:    number | null — % of income not spent; null when income = 0
   *   categoryBreakdown:  { bucketId, name, icon, color, spent, percentOfTotal }[]
   *   savingsBuckets:     { id, name, icon, color, saved, target, percentComplete, daysToDeadline }[]
   *   fire: {
   *     currentPortfolio:   number
   *     effectiveTarget:    number
   *     percentComplete:    number
   *     avgMonthlySpend:    number
   *     avgMonthlySavings:  number
   *     monthsToFire:       number | null  — null when savings rate ≤ 0
   *   }
   * }
   */
  app.get<{
    Querystring: { month?: string };
  }>("/analysis", async (request, reply) => {
    const uid = userId(request);

    // ── Parse month param ─────────────────────────────────────────────────────
    let analysisYear: number, analysisMonth: number;
    if (request.query.month && /^\d{4}-\d{2}$/.test(request.query.month)) {
      const [y, m] = request.query.month.split("-").map(Number);
      analysisYear  = y;
      analysisMonth = m - 1; // convert to 0-indexed
    } else {
      const now = new Date();
      analysisYear  = now.getUTCFullYear();
      analysisMonth = now.getUTCMonth();
    }

    const [monthStart, monthEnd] = monthBounds(analysisYear, analysisMonth);
    const monthLabel = `${analysisYear}-${String(analysisMonth + 1).padStart(2, "0")}`;

    const now = nowTs();

    // ── Step 1: All base queries in parallel ──────────────────────────────────
    const [userSettingsRows, inflowRows, outflowRows, spendingBuckets, savingsBucketRows] =
      await Promise.all([
        db
          .select()
          .from(settings)
          .where(eq(settings.userId, uid))
          .limit(1),
        db
          .select({ total: sql<number>`COALESCE(SUM(${transactions.amount}), 0)` })
          .from(transactions)
          .where(
            and(
              eq(transactions.userId, uid),
              sql`${transactions.amount} > 0`,
              gte(transactions.date, monthStart),
              sql`${transactions.date} <= ${monthEnd}`,
            ),
          ),
        db
          .select({ total: sql<number>`COALESCE(SUM(ABS(${transactions.amount})), 0)` })
          .from(transactions)
          .leftJoin(buckets, eq(transactions.bucketId, buckets.id))
          .where(
            and(
              eq(transactions.userId, uid),
              sql`${transactions.amount} < 0`,
              gte(transactions.date, monthStart),
              sql`${transactions.date} <= ${monthEnd}`,
              sql`(${buckets.type} IS NULL OR ${buckets.type} != 'savings')`,
            ),
          ),
        db
          .select()
          .from(buckets)
          .where(
            and(eq(buckets.userId, uid), eq(buckets.isArchived, 0), eq(buckets.type, "spending")),
          )
          .orderBy(asc(buckets.sortOrder), asc(buckets.id)),
        db
          .select()
          .from(buckets)
          .where(
            and(eq(buckets.userId, uid), eq(buckets.isArchived, 0), eq(buckets.type, "savings")),
          )
          .orderBy(asc(buckets.sortOrder), asc(buckets.id)),
      ]);

    const [userSettings] = userSettingsRows;
    const income               = userSettings?.monthlyIncome          ?? 0;
    const currentPortfolio     = userSettings?.currentPortfolio        ?? 0;
    const fireMultiplier       = userSettings?.fireMultiplier          ?? 25;
    const burnRateWindowMonths = userSettings?.burnRateWindowMonths    ?? 3;
    const fireTargetOverride   = userSettings?.fireTargetOverride      ?? null;

    const inflow  = Number(inflowRows[0].total);
    const outflow = Number(outflowRows[0].total);

    // avg_monthly_spend window: burnRateWindowMonths complete calendar months
    // before the analysis month (depends on settings, so computed here).
    const windowStart = Date.UTC(analysisYear, analysisMonth - burnRateWindowMonths, 1) / 1000;
    const windowEnd   = monthStart - 1;

    // ── Step 2: Per-bucket queries + window spend in parallel ─────────────────
    const [categorySpendRaw, savingsBuckets, [windowSpendResult]] = await Promise.all([
      // Per-spending-bucket debit sums for the selected month
      Promise.all(
        spendingBuckets.map(async (b) => {
          const [{ spent }] = await db
            .select({ spent: sql<number>`COALESCE(SUM(ABS(${transactions.amount})), 0)` })
            .from(transactions)
            .where(
              and(
                eq(transactions.bucketId, b.id),
                sql`${transactions.amount} < 0`,
                gte(transactions.date, monthStart),
                sql`${transactions.date} <= ${monthEnd}`,
              ),
            );
          return { bucketId: b.id, name: b.name, icon: b.icon, color: b.color, spent: Number(spent) };
        }),
      ),
      // Per-savings-bucket cumulative balance
      Promise.all(
        savingsBucketRows.map(async (b) => {
          const [{ total }] = await db
            .select({ total: sql<number>`COALESCE(SUM(${transactions.amount}), 0)` })
            .from(transactions)
            .where(eq(transactions.bucketId, b.id));
          const saved  = Number(total);
          const target = b.targetAmount ?? 0;
          const daysToDeadline = b.deadline
            ? Math.max(0, Math.ceil((b.deadline - now) / 86400))
            : null;
          return {
            id: b.id, name: b.name, icon: b.icon, color: b.color,
            saved, target,
            percentComplete: target > 0 ? Math.round((saved / target) * 1000) / 10 : null,
            daysToDeadline,
          };
        }),
      ),
      // Burn-rate window spend (for FIRE target computation)
      db
        .select({ total: sql<number>`COALESCE(SUM(ABS(${transactions.amount})), 0)` })
        .from(transactions)
        .leftJoin(buckets, eq(transactions.bucketId, buckets.id))
        .where(
          and(
            eq(transactions.userId, uid),
            sql`${transactions.amount} < 0`,
            gte(transactions.date, windowStart),
            sql`${transactions.date} <= ${windowEnd}`,
            sql`(${buckets.type} IS NULL OR ${buckets.type} != 'savings')`,
          ),
        ),
    ]);

    const efficiencyScore = income > 0
      ? Math.round(((income - outflow) / income) * 1000) / 10
      : null;

    const totalCategorySpend = categorySpendRaw.reduce((s, r) => s + r.spent, 0);
    const categoryBreakdown = categorySpendRaw
      .filter((r) => r.spent > 0)
      .map((r) => ({
        ...r,
        percentOfTotal: totalCategorySpend > 0
          ? Math.round((r.spent / totalCategorySpend) * 1000) / 10
          : 0,
      }))
      .sort((a, b) => b.spent - a.spent);

    // ── FIRE calculations ─────────────────────────────────────────────────────
    const avgMonthlySpend   = Number(windowSpendResult.total) / burnRateWindowMonths;
    const dynamicTarget     = Math.round(avgMonthlySpend * 12 * fireMultiplier);
    const effectiveTarget   = fireTargetOverride ?? dynamicTarget;
    const avgMonthlySavings = Math.max(0, income - avgMonthlySpend);

    const monthsToFire = avgMonthlySavings > 0 && effectiveTarget > currentPortfolio
      ? Math.ceil((effectiveTarget - currentPortfolio) / avgMonthlySavings)
      : avgMonthlySavings > 0 && currentPortfolio >= effectiveTarget
        ? 0
        : null;

    const firePercentComplete = effectiveTarget > 0
      ? Math.round((currentPortfolio / effectiveTarget) * 1000) / 10
      : 0;

    return reply.send({
      month: monthLabel,
      inflow,
      outflow,
      efficiencyScore,
      categoryBreakdown,
      savingsBuckets,
      fire: {
        currentPortfolio,
        effectiveTarget,
        percentComplete: firePercentComplete,
        avgMonthlySpend: Math.round(avgMonthlySpend),
        avgMonthlySavings: Math.round(avgMonthlySavings),
        monthsToFire,
      },
    });
  });

  /**
   * GET /analysis/history
   * Month-by-month inflow + outflow aggregates for the last N calendar months.
   *
   * Query params:
   *   months — how many months to look back (default 6, max 24)
   *
   * Response: { months: [{ month: "YYYY-MM", inflow: number, outflow: number }] }
   */
  app.get<{
    Querystring: { months?: string };
  }>("/analysis/history", async (request, reply) => {
    const uid = userId(request);
    const lookback = Math.min(Math.max(Number(request.query.months ?? 6), 1), 24);

    const now = new Date();
    // Start of the month `lookback` months ago
    const windowStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - lookback, 1) / 1000;

    const rows = await db
      .select({
        month:   sql<string>`strftime('%Y-%m', datetime(${transactions.date}, 'unixepoch'))`,
        inflow:  sql<number>`COALESCE(SUM(CASE WHEN ${transactions.amount} > 0 THEN ${transactions.amount} ELSE 0 END), 0)`,
        outflow: sql<number>`COALESCE(SUM(CASE WHEN ${transactions.amount} < 0 AND (${buckets.type} IS NULL OR ${buckets.type} != 'savings') THEN ABS(${transactions.amount}) ELSE 0 END), 0)`,
      })
      .from(transactions)
      .leftJoin(buckets, eq(transactions.bucketId, buckets.id))
      .where(and(
        eq(transactions.userId, uid),
        gte(transactions.date, windowStart),
      ))
      .groupBy(sql`strftime('%Y-%m', datetime(${transactions.date}, 'unixepoch'))`)
      .orderBy(sql`strftime('%Y-%m', datetime(${transactions.date}, 'unixepoch'))`);

    return reply.send({
      months: rows.map(r => ({
        month:   r.month,
        inflow:  Number(r.inflow),
        outflow: Number(r.outflow),
      })),
    });
  });
}
