import "../types";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { buckets as bucketsTable, imports, transactions } from "../db/schema";
import { parsePdf, parseCsv, parseOfx } from "../services/import-parser";
import { resolvePeriodId } from "../services/periods";
import { userId, nowTs } from "../utils/helpers";

type ImportFormat = "pdf" | "csv" | "qfx";

function detectFormat(filename: string): ImportFormat | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf"))             return "pdf";
  if (lower.endsWith(".csv"))             return "csv";
  if (lower.endsWith(".qfx") || lower.endsWith(".ofx")) return "qfx";
  return null;
}

export async function importRoutes(app: FastifyInstance) {
  /**
   * POST /import/upload
   * Multipart file upload. Accepts PDF, CSV, QFX/OFX.
   * Parses transactions and stores them as unassigned (bucket_id = null).
   *
   * Response: { importId: number, transactionCount: number, unassignedCount: number }
   */
  app.post("/import/upload", async (request, reply) => {
    const uid = userId(request);

    const data = await request.file();
    if (!data) {
      return reply.code(400).send({ error: "No file uploaded." });
    }

    const filename = data.filename ?? "unknown";
    const format   = detectFormat(filename);
    if (!format) {
      return reply.code(400).send({ error: "Unsupported file type. Upload a PDF, CSV, or QFX/OFX file." });
    }

    // Create an import record in "processing" state
    const [importRow] = await db
      .insert(imports)
      .values({
        userId:   uid,
        filename,
        format,
        status:   "processing",
        createdAt: nowTs(),
      })
      .returning();

    // Read the full file into memory (statements are typically < 10 MB)
    const chunks: Buffer[] = [];
    for await (const chunk of data.file) {
      chunks.push(chunk as Buffer);
    }
    const buffer = Buffer.concat(chunks);

    let parsed: { merchant: string; amount: number; date: number }[] = [];
    let errorMessage: string | null = null;

    try {
      if (format === "pdf") {
        parsed = await parsePdf(buffer);
      } else if (format === "csv") {
        parsed = parseCsv(buffer);
      } else {
        parsed = await parseOfx(buffer);
      }
    } catch (err) {
      errorMessage = (err as Error).message ?? "Parse error";
    }

    if (errorMessage || !parsed.length) {
      await db
        .update(imports)
        .set({
          status:       "error",
          errorMessage: errorMessage ?? "No transactions could be parsed from this file.",
        })
        .where(eq(imports.id, importRow.id));

      return reply.code(422).send({
        error: errorMessage ?? "No transactions could be parsed from this file.",
      });
    }

    // Insert all parsed transactions as unassigned
    const now = nowTs();
    await db.insert(transactions).values(
      parsed.map((t) => ({
        userId:         uid,
        bucketId:       null,
        bucketPeriodId: null,
        merchant:       t.merchant,
        amount:         t.amount,
        date:           t.date,
        source:         "import" as const,
        importId:       importRow.id,
        notes:          null,
        createdAt:      now,
      })),
    );

    // Mark import complete
    const [updated] = await db
      .update(imports)
      .set({
        status:           "complete",
        transactionCount: parsed.length,
        unassignedCount:  parsed.length,
      })
      .where(eq(imports.id, importRow.id))
      .returning();

    return reply.code(201).send({
      importId:         updated.id,
      transactionCount: parsed.length,
      unassignedCount:  parsed.length,
    });
  });

  /**
   * GET /import/history
   * Lists all past imports for the current user, most recent first.
   */
  app.get("/import/history", async (request, reply) => {
    const uid = userId(request);

    const rows = await db
      .select()
      .from(imports)
      .where(eq(imports.userId, uid))
      .orderBy(desc(imports.createdAt));

    return reply.send(rows);
  });

  /**
   * GET /import/pending
   * Returns unassigned transactions that came from imports, paginated.
   *
   * Query params: limit (default 50, max 200), offset (default 0)
   */
  app.get<{
    Querystring: { limit?: string; offset?: string };
  }>("/import/pending", async (request, reply) => {
    const uid    = userId(request);
    const limit  = Math.min(Number(request.query.limit  ?? 50), 200);
    const offset = Math.max(Number(request.query.offset ?? 0), 0);

    const filter = and(
      eq(transactions.userId, uid),
      sql`${transactions.bucketId} IS NULL`,
      eq(transactions.source, "import"),
    );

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
   * PUT /import/:id/complete
   * Bulk-assigns transactions from this import to buckets.
   *
   * Body: { assignments: { transactionId: number; bucketId: number }[] }
   *
   * Each transaction is re-resolved to the correct bucket_period_id.
   * After processing, sets the import's unassigned_count to 0 and status to "complete".
   */
  app.put<{
    Params: { id: string };
    Body: { assignments: { transactionId: number; bucketId: number }[] };
  }>("/import/:id/complete", {
    schema: {
      body: {
        type: "object",
        required: ["assignments"],
        properties: {
          assignments: {
            type: "array",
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
    const uid      = userId(request);
    const importId = Number(request.params.id);

    // Verify import belongs to user
    const [importRow] = await db
      .select()
      .from(imports)
      .where(and(eq(imports.id, importId), eq(imports.userId, uid)))
      .limit(1);

    if (!importRow) return reply.code(404).send({ error: "Import not found." });

    const { assignments } = request.body;

    // Apply each assignment — we re-use the transactions PUT logic inline
    for (const { transactionId, bucketId } of assignments) {
      const [txn] = await db
        .select()
        .from(transactions)
        .where(and(eq(transactions.id, transactionId), eq(transactions.userId, uid)))
        .limit(1);

      if (!txn || txn.importId !== importId) continue; // skip if not ours

      // Resolve bucket_period_id for spending buckets
      const [bucket] = await db
        .select({ type: bucketsTable.type, isArchived: bucketsTable.isArchived })
        .from(bucketsTable)
        .where(and(eq(bucketsTable.id, bucketId), eq(bucketsTable.userId, uid)))
        .limit(1);

      if (!bucket || bucket.isArchived) continue;

      const bucketPeriodId = await resolvePeriodId(bucketId, bucket.type, txn.date);

      await db
        .update(transactions)
        .set({ bucketId, bucketPeriodId })
        .where(eq(transactions.id, transactionId));
    }

    // Count remaining unassigned transactions for this import
    const [{ remaining }] = await db
      .select({ remaining: sql<number>`COUNT(*)` })
      .from(transactions)
      .where(
        and(
          eq(transactions.importId, importId),
          sql`${transactions.bucketId} IS NULL`,
        ),
      );

    await db
      .update(imports)
      .set({ unassignedCount: Number(remaining), status: "complete" })
      .where(eq(imports.id, importId));

    return reply.send({ ok: true, remainingUnassigned: Number(remaining) });
  });
}
