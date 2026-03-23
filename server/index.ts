import "dotenv/config";
import cron from "node-cron";
import { buildApp } from "./app";
import { migrate } from "./db/client";
import { ensureAllUserPeriods } from "./services/periods";

const PORT = Number(process.env.PORT) || 3000;

async function start() {
  migrate();

  // Seed bucket_periods rows for the current period on every startup.
  // This is idempotent — rows that already exist are silently skipped.
  await ensureAllUserPeriods();

  const app = await buildApp();

  // Daily midnight check: creates new period rows for any spending bucket
  // whose reset_day falls on today. Running daily (rather than only on the 1st)
  // handles buckets with custom reset days (e.g. reset_day=15).
  cron.schedule("0 0 * * *", async () => {
    app.log.info("cron: ensuring bucket periods for new day");
    await ensureAllUserPeriods();
  });

  try {
    await app.listen({ port: PORT, host: "127.0.0.1" });
    console.log(`Nest Egg running at http://127.0.0.1:${PORT}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();