import "../types";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db } from "../db/client";
import { buckets, bucketPeriods, settings, transactions } from "../db/schema";
import { ensureCurrentPeriods } from "../services/periods";
import { userId, nowTs, monthBounds } from "../utils/helpers";

/**
 * Returns the Unix timestamp (seconds) for the Monday 00:00 UTC that is
 * `weeksBack` complete weeks before the start of the current week.
 * weeksBack=0 → start of the current week (this Monday).
 * weeksBack=7 → start of the week 7 weeks ago (8th bar in an 8-week chart).
 */
function weekStartTs(weeksBack: number): number {
  const now = new Date();
  const dow = now.getUTCDay(); // 0=Sun
  const daysToMonday = (dow + 6) % 7;
  const thisMondayMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysToMonday,
  );
  return thisMondayMs / 1000 - weeksBack * 7 * 86400;
}

// ── Top spending buckets helper ───────────────────────────────────────────────

async function topSpendingBuckets(uid: number, now: number, limit: number) {
  const rows = await db
    .select()
    .from(buckets)
    .where(
      and(
        eq(buckets.userId, uid),
        eq(buckets.isArchived, 0),
        eq(buckets.type, "spending"),
      ),
    );

  if (rows.length === 0) return [];

  const withUsage = await Promise.all(
    rows.map(async (b) => {
      const [period] = await db
        .select()
        .from(bucketPeriods)
        .where(
          and(
            eq(bucketPeriods.bucketId, b.id),
            sql`${bucketPeriods.periodStart} <= ${now}`,
            sql`${bucketPeriods.periodEnd}   >= ${now}`,
          ),
        )
        .limit(1);

      if (!period) {
        return { id: b.id, name: b.name, icon: b.icon, color: b.color,
                 spent: 0, allocated: b.monthlyLimit ?? 0, remaining: b.monthlyLimit ?? 0, percentUsed: 0 };
      }

      const [{ spent }] = await db
        .select({
          spent: sql<number>`COALESCE(SUM(CASE WHEN ${transactions.amount} < 0 THEN ABS(${transactions.amount}) ELSE 0 END), 0)`,
        })
        .from(transactions)
        .where(eq(transactions.bucketPeriodId, period.id));

      const allocated  = period.allocatedAmount;
      const spentNum   = Number(spent);
      const percentUsed = allocated > 0 ? Math.round((spentNum / allocated) * 1000) / 10 : 0;

      return {
        id: b.id,
        name: b.name,
        icon: b.icon,
        color: b.color,
        spent: spentNum,
        allocated,
        remaining: Math.max(0, allocated - spentNum),
        percentUsed,
      };
    }),
  );

  return withUsage
    .sort((a, b) => b.percentUsed - a.percentUsed)
    .slice(0, limit);
}

// ── Route ─────────────────────────────────────────────────────────────────────

export async function dashboardRoutes(app: FastifyInstance) {
  /**
   * GET /dashboard
   * Single aggregated call returning all data needed by the dashboard screen.
   *
   * Response shape:
   * {
   *   totalBalance:        number   — signed cents, sum of all transactions
   *   monthlySpend:        number   — cents spent this calendar month (debits only, excl. savings buckets)
   *   savingsRate:         number | null — % of income not spent; null if income is 0
   *   weeklyFlow:          { weekStart: number; spend: number }[8]
   *   topBuckets:          { id, name, icon, color, spent, allocated, remaining, percentUsed }[]
   *   recentTransactions:  Transaction[10]
   *   unassignedCount:     number
   * }
   */
  app.get("/dashboard", async (request, reply) => {
    const uid = userId(request);
    const nowDate = new Date();
    const now = Math.floor(nowDate.getTime() / 1000);
    const [monthStart, monthEnd] = monthBounds(nowDate.getUTCFullYear(), nowDate.getUTCMonth());

    // Ensure spending buckets have a current period before we query.
    await ensureCurrentPeriods(uid);

    // Week boundary timestamps for last 8 weeks (oldest first)
    const weekStarts = Array.from({ length: 8 }, (_, i) => weekStartTs(7 - i));
    const oldestWeekStart = weekStarts[0];

    const [
      balanceResult,
      monthlySpendResult,
      userSettings,
      weeklyTxns,
      recentTxns,
      unassignedResult,
      topBuckets,
    ] = await Promise.all([
      // 1. Total balance: sum of all signed amounts
      db
        .select({ total: sql<number>`COALESCE(SUM(${transactions.amount}), 0)` })
        .from(transactions)
        .where(eq(transactions.userId, uid)),

      // 2. Monthly spend: debits in current calendar month, excluding savings-bucket transactions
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

      // 3. Settings (for monthly income)
      db
        .select()
        .from(settings)
        .where(eq(settings.userId, uid))
        .limit(1),

      // 4. Raw debits for last 8 weeks (to bucket into weekly slots in JS)
      db
        .select({ date: transactions.date, amount: transactions.amount })
        .from(transactions)
        .leftJoin(buckets, eq(transactions.bucketId, buckets.id))
        .where(
          and(
            eq(transactions.userId, uid),
            sql`${transactions.amount} < 0`,
            gte(transactions.date, oldestWeekStart),
            sql`(${buckets.type} IS NULL OR ${buckets.type} != 'savings')`,
          ),
        ),

      // 5. 10 most recent transactions
      db
        .select()
        .from(transactions)
        .where(eq(transactions.userId, uid))
        .orderBy(desc(transactions.date), desc(transactions.id))
        .limit(10),

      // 6. Count of unassigned transactions
      db
        .select({ count: sql<number>`COUNT(*)` })
        .from(transactions)
        .where(and(eq(transactions.userId, uid), sql`${transactions.bucketId} IS NULL`)),

      // 7. Top 4 spending buckets by usage %
      topSpendingBuckets(uid, now, 4),
    ]);

    // Derived scalars
    const totalBalance = Number(balanceResult[0].total);
    const monthlySpend = Number(monthlySpendResult[0].total);
    const income       = userSettings[0]?.monthlyIncome ?? 0;
    const savingsRate  = income > 0
      ? Math.round(((income - monthlySpend) / income) * 1000) / 10
      : null;

    // Build 8-slot weekly flow by assigning each transaction to the most-recent
    // week slot whose Monday start is <= the transaction date.
    const weekSpend = new Array<number>(8).fill(0);
    for (const txn of weeklyTxns) {
      // Find the latest week slot whose start is <= txn.date
      for (let i = 7; i >= 0; i--) {
        if (txn.date >= weekStarts[i]) {
          weekSpend[i] += Math.abs(Number(txn.amount));
          break;
        }
      }
    }
    const weeklyFlow = weekStarts.map((weekStart, i) => ({ weekStart, spend: weekSpend[i] }));

    return reply.send({
      totalBalance,
      monthlySpend,
      savingsRate,
      weeklyFlow,
      topBuckets,
      recentTransactions: recentTxns,
      unassignedCount: Number(unassignedResult[0].count),
    });
  });
}
