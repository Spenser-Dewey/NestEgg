import "../types";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { bankConnections, imports, transactions } from "../db/schema";
import { encrypt, decrypt } from "../utils/crypto";
import { fetchOFXTransactions, INSTITUTIONS } from "../services/ofx-direct";
import { userId, nowTs } from "../utils/helpers";

export async function syncRoutes(app: FastifyInstance) {
  /**
   * GET /sync/institutions
   * Returns the built-in list of supported OFX institutions (no credentials).
   */
  app.get("/sync/institutions", async (_req, reply) => {
    return reply.send(
      INSTITUTIONS.map(({ key, name, acctType }) => ({ key, name, acctType })),
    );
  });

  /**
   * GET /sync/connections
   * Returns all saved bank connections for the current user.
   * Credentials are never included in the response.
   */
  app.get("/sync/connections", async (request, reply) => {
    const uid  = userId(request);
    const rows = await db
      .select({
        id:              bankConnections.id,
        institutionName: bankConnections.institutionName,
        nickname:        bankConnections.nickname,
        accountId:       bankConnections.accountId,
        accountType:     bankConnections.accountType,
        lastSyncAt:      bankConnections.lastSyncAt,
        status:          bankConnections.status,
        errorMessage:    bankConnections.errorMessage,
        createdAt:       bankConnections.createdAt,
      })
      .from(bankConnections)
      .where(eq(bankConnections.userId, uid))
      .orderBy(bankConnections.createdAt);

    return reply.send(rows);
  });

  /**
   * POST /sync/connections
   * Saves a new bank connection. Credentials are encrypted before storage.
   *
   * Body for a built-in institution:
   *   { institutionKey, username, password, accountId, accountType, nickname }
   *
   * Body for a custom institution (institutionKey = "custom"):
   *   { institutionKey: "custom", institutionName, ofxUrl, fiOrg, fiId,
   *     username, password, accountId, accountType, nickname }
   */
  app.post<{
    Body: {
      institutionKey:  string;
      institutionName?: string;
      ofxUrl?:          string;
      fiOrg?:           string;
      fiId?:            string;
      username:         string;
      password:         string;
      accountId:        string;
      accountType:      string;
      nickname:         string;
    };
  }>("/sync/connections", {
    schema: {
      body: {
        type:     "object",
        required: ["institutionKey", "username", "password", "accountId", "accountType", "nickname"],
        properties: {
          institutionKey:  { type: "string" },
          institutionName: { type: "string" },
          ofxUrl:          { type: "string" },
          fiOrg:           { type: "string" },
          fiId:            { type: "string" },
          username:        { type: "string" },
          password:        { type: "string" },
          accountId:       { type: "string" },
          accountType:     { type: "string" },
          nickname:        { type: "string" },
        },
      },
    },
  }, async (request, reply) => {
    const uid = userId(request);
    const { institutionKey, username, password, accountId, accountType, nickname } = request.body;

    let institutionName: string;
    let ofxUrl: string;
    let fiOrg: string;
    let fiId: string;

    if (institutionKey === "custom") {
      const { institutionName: n, ofxUrl: u, fiOrg: o, fiId: i } = request.body;
      if (!n || !u || !o || !i) {
        return reply.code(400).send({
          error: "Custom institutions require institutionName, ofxUrl, fiOrg, and fiId.",
        });
      }
      institutionName = n;
      ofxUrl          = u;
      fiOrg           = o;
      fiId            = i;
    } else {
      const inst = INSTITUTIONS.find(x => x.key === institutionKey);
      if (!inst) {
        return reply.code(400).send({ error: "Unknown institution key." });
      }
      institutionName = inst.name;
      ofxUrl          = inst.url;
      fiOrg           = inst.fiOrg;
      fiId            = inst.fiId;
    }

    // Encrypt credentials — throws (with helpful message) if ENCRYPTION_KEY is not set
    let encUser: string;
    let encPass: string;
    try {
      encUser = encrypt(username);
      encPass = encrypt(password);
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message });
    }

    const [row] = await db
      .insert(bankConnections)
      .values({
        userId:            uid,
        institutionName,
        ofxUrl,
        fiOrg,
        fiId,
        encryptedUsername: encUser,
        encryptedPassword: encPass,
        accountId,
        accountType,
        nickname,
        status:            "pending",
        createdAt:         nowTs(),
      })
      .returning({ id: bankConnections.id });

    return reply.code(201).send({ id: row.id });
  });

  /**
   * DELETE /sync/connections/:id
   * Removes a bank connection and purges the stored (encrypted) credentials.
   */
  app.delete<{ Params: { id: string } }>("/sync/connections/:id", async (request, reply) => {
    const uid    = userId(request);
    const connId = Number(request.params.id);

    const deleted = await db
      .delete(bankConnections)
      .where(and(eq(bankConnections.id, connId), eq(bankConnections.userId, uid)))
      .returning({ id: bankConnections.id });

    if (!deleted.length) {
      return reply.code(404).send({ error: "Connection not found." });
    }
    return reply.send({ ok: true });
  });

  /**
   * POST /sync/connections/:id/sync
   * Triggers a manual OFX sync for the given connection.
   *
   * - Fetches transactions since the last sync (or 90 days back on first sync)
   * - Deduplicates using OFX FITID to avoid inserting the same transaction twice
   * - Inserts new transactions as unassigned (same flow as file imports)
   * - Updates the connection's lastSyncAt and status
   *
   * Response: { newTransactions: number, importId?: number }
   */
  app.post<{ Params: { id: string } }>("/sync/connections/:id/sync", async (request, reply) => {
    const uid    = userId(request);
    const connId = Number(request.params.id);

    const [conn] = await db
      .select()
      .from(bankConnections)
      .where(and(eq(bankConnections.id, connId), eq(bankConnections.userId, uid)))
      .limit(1);

    if (!conn) {
      return reply.code(404).send({ error: "Connection not found." });
    }

    // Date range: 1-day overlap with last sync to catch late-posted transactions,
    // or 90 days back on the very first sync.
    const dtStartTs = conn.lastSyncAt
      ? conn.lastSyncAt - 60 * 60 * 24
      : nowTs() - 90 * 24 * 60 * 60;
    const dtStart = new Date(dtStartTs * 1000)
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, ""); // YYYYMMDD

    // Decrypt credentials
    let username: string;
    let password: string;
    try {
      username = decrypt(conn.encryptedUsername);
      password = decrypt(conn.encryptedPassword);
    } catch (err) {
      await db
        .update(bankConnections)
        .set({ status: "error", errorMessage: "Credential decryption failed." })
        .where(eq(bankConnections.id, connId));
      return reply.code(500).send({ error: "Credential decryption failed." });
    }

    // Fetch from the institution
    let fetched: Awaited<ReturnType<typeof fetchOFXTransactions>>;
    try {
      fetched = await fetchOFXTransactions({
        url:       conn.ofxUrl,
        fiOrg:     conn.fiOrg,
        fiId:      conn.fiId,
        username,
        password,
        accountId: conn.accountId,
        acctType:  conn.accountType,
        dtStart,
      });
    } catch (err) {
      const msg = (err as Error).message ?? "OFX request failed";
      await db
        .update(bankConnections)
        .set({ status: "error", errorMessage: msg })
        .where(eq(bankConnections.id, connId));
      return reply.code(502).send({ error: msg });
    }

    if (!fetched.length) {
      await db
        .update(bankConnections)
        .set({ status: "active", errorMessage: null, lastSyncAt: nowTs() })
        .where(eq(bankConnections.id, connId));
      return reply.send({ newTransactions: 0 });
    }

    // Deduplicate by FITID — skip transactions we've already stored
    const fitIds = fetched
      .map(t => t.fitId)
      .filter((f): f is string => f !== null);

    let existingFitIds = new Set<string>();
    if (fitIds.length) {
      const existingRows = await db
        .select({ fitId: transactions.fitId })
        .from(transactions)
        .where(
          and(
            eq(transactions.userId, uid),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            inArray(transactions.fitId as any, fitIds),
          ),
        );
      existingFitIds = new Set(
        existingRows.map(r => r.fitId).filter((f): f is string => f !== null),
      );
    }

    const newTxns = fetched.filter(t => !t.fitId || !existingFitIds.has(t.fitId));

    if (!newTxns.length) {
      await db
        .update(bankConnections)
        .set({ status: "active", errorMessage: null, lastSyncAt: nowTs() })
        .where(eq(bankConnections.id, connId));
      return reply.send({ newTransactions: 0 });
    }

    // Create an import record for this sync batch (reuses the existing import pipeline)
    const [importRow] = await db
      .insert(imports)
      .values({
        userId:           uid,
        filename:         `sync:${conn.nickname}`,
        format:           "qfx",
        status:           "complete",
        transactionCount: newTxns.length,
        unassignedCount:  newTxns.length,
        createdAt:        nowTs(),
      })
      .returning();

    const now = nowTs();
    await db.insert(transactions).values(
      newTxns.map(t => ({
        userId:         uid,
        bucketId:       null,
        bucketPeriodId: null,
        merchant:       t.merchant,
        amount:         t.amount,
        date:           t.date,
        source:         "import" as const,
        importId:       importRow.id,
        fitId:          t.fitId,
        notes:          null,
        createdAt:      now,
      })),
    );

    await db
      .update(bankConnections)
      .set({ status: "active", errorMessage: null, lastSyncAt: nowTs() })
      .where(eq(bankConnections.id, connId));

    return reply.send({ newTransactions: newTxns.length, importId: importRow.id });
  });
}
