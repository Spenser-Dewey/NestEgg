import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { bucketPeriods, buckets, users } from "../db/schema";

/**
 * Computes the start and end Unix timestamps (seconds) for the current period
 * of a spending bucket whose period resets on `resetDay` each month.
 *
 * Rules:
 *  - If today >= resetDay this month  → period started on resetDay this month.
 *  - If today <  resetDay this month  → period started on resetDay last month.
 *  - resetDay is clamped to the last valid day of the target month
 *    (e.g. resetDay=31 in February → 28/29).
 *  - period_end is one second before the following period_start.
 */
function computePeriodBounds(
  resetDay: number,
  now: Date,
): { start: number; end: number } {
  function daysInMonth(year: number, month: number /* 0-indexed */): number {
    return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  }

  function clamp(day: number, year: number, month: number): number {
    return Math.min(day, daysInMonth(year, month));
  }

  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0-indexed
  const d = now.getUTCDate();

  // Has the reset day for the current month already occurred (or is it today)?
  const resetThisMonth = clamp(resetDay, y, m);
  const [startYear, startMonth] =
    d >= resetThisMonth ? [y, m] : m === 0 ? [y - 1, 11] : [y, m - 1];

  const startDay = clamp(resetDay, startYear, startMonth);
  const periodStart = Date.UTC(startYear, startMonth, startDay) / 1000;

  // Next period starts on resetDay of the month after startMonth.
  const nextMonth = (startMonth + 1) % 12;
  const nextYear = startMonth === 11 ? startYear + 1 : startYear;
  const nextStartDay = clamp(resetDay, nextYear, nextMonth);
  const periodEnd = Date.UTC(nextYear, nextMonth, nextStartDay) / 1000 - 1;

  return { start: periodStart, end: periodEnd };
}

/**
 * For a given bucket, returns the id of the bucket_periods row whose window
 * contains `txDate`, or null for savings buckets or when no period matches.
 */
export async function resolvePeriodId(
  bucketId: number,
  bucketType: string,
  txDate: number,
): Promise<number | null> {
  if (bucketType !== "spending") return null;

  const [period] = await db
    .select({ id: bucketPeriods.id })
    .from(bucketPeriods)
    .where(
      and(
        eq(bucketPeriods.bucketId, bucketId),
        sql`${bucketPeriods.periodStart} <= ${txDate}`,
        sql`${bucketPeriods.periodEnd}   >= ${txDate}`,
      ),
    )
    .limit(1);

  return period?.id ?? null;
}

/**
 * Ensures a `bucket_periods` row exists for every active spending bucket
 * belonging to `userId` for the period that covers `now`.
 *
 * Safe to call repeatedly — the UNIQUE(bucket_id, period_start) constraint
 * makes each upsert a no-op if the row already exists.
 */
export async function ensureCurrentPeriods(
  userId: number,
  now: Date = new Date(),
): Promise<void> {
  const nowTs = Math.floor(now.getTime() / 1000);

  const spendingBuckets = await db
    .select()
    .from(buckets)
    .where(
      and(
        eq(buckets.userId, userId),
        eq(buckets.type, "spending"),
        eq(buckets.isArchived, 0),
      ),
    );

  // Batch all period inserts into one round-trip instead of N sequential ones.
  const periodValues = spendingBuckets
    .filter((b) => b.monthlyLimit !== null)
    .map((b) => {
      const { start, end } = computePeriodBounds(b.resetDay, now);
      return {
        bucketId:        b.id,
        periodStart:     start,
        periodEnd:       end,
        allocatedAmount: b.monthlyLimit!,
        createdAt:       nowTs,
      };
    });

  if (periodValues.length > 0) {
    await db.insert(bucketPeriods).values(periodValues).onConflictDoNothing();
  }
}

/**
 * Runs `ensureCurrentPeriods` for every user in the database.
 * Called on server startup and by the daily cron job.
 */
export async function ensureAllUserPeriods(now: Date = new Date()): Promise<void> {
  const allUsers = await db.select({ id: users.id }).from(users);
  for (const user of allUsers) {
    await ensureCurrentPeriods(user.id, now);
  }
}
