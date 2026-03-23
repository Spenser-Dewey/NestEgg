import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema";
import path from "path";

const DB_PATH = path.join(process.cwd(), "data", "nest-egg.db");

// Ensure the data directory exists
import fs from "fs";
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const sqlite = new Database(DB_PATH);

// Enable WAL mode for better concurrent read performance
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

export const db = drizzle(sqlite, { schema });

export function migrate() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id                 INTEGER NOT NULL UNIQUE REFERENCES users(id),
      monthly_income          INTEGER NOT NULL DEFAULT 0,
      current_portfolio       INTEGER NOT NULL DEFAULT 0,
      fire_target_override    INTEGER,
      fire_multiplier         INTEGER NOT NULL DEFAULT 25,
      burn_rate_window_months INTEGER NOT NULL DEFAULT 3,
      currency                TEXT NOT NULL DEFAULT 'USD'
    );

    CREATE TABLE IF NOT EXISTS buckets (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      name          TEXT NOT NULL,
      icon          TEXT,
      color         TEXT,
      description   TEXT,
      type          TEXT NOT NULL,
      monthly_limit INTEGER,
      target_amount INTEGER,
      deadline      INTEGER,
      reset_day     INTEGER NOT NULL DEFAULT 1,
      sort_order    INTEGER NOT NULL DEFAULT 0,
      is_archived   INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bucket_periods (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      bucket_id        INTEGER NOT NULL REFERENCES buckets(id),
      period_start     INTEGER NOT NULL,
      period_end       INTEGER NOT NULL,
      allocated_amount INTEGER NOT NULL,
      created_at       INTEGER NOT NULL,
      UNIQUE (bucket_id, period_start)
    );

    CREATE TABLE IF NOT EXISTS imports (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id           INTEGER NOT NULL REFERENCES users(id),
      filename          TEXT NOT NULL,
      format            TEXT NOT NULL,
      status            TEXT NOT NULL,
      transaction_count INTEGER,
      unassigned_count  INTEGER,
      error_message     TEXT,
      created_at        INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id          INTEGER NOT NULL REFERENCES users(id),
      bucket_id        INTEGER REFERENCES buckets(id),
      bucket_period_id INTEGER REFERENCES bucket_periods(id),
      merchant         TEXT NOT NULL,
      amount           INTEGER NOT NULL,
      date             INTEGER NOT NULL,
      source           TEXT NOT NULL,
      import_id        INTEGER REFERENCES imports(id),
      fit_id           TEXT,
      notes            TEXT,
      created_at       INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_connections (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id            INTEGER NOT NULL REFERENCES users(id),
      institution_name   TEXT NOT NULL,
      ofx_url            TEXT NOT NULL,
      fi_org             TEXT NOT NULL,
      fi_id              TEXT NOT NULL,
      encrypted_username TEXT NOT NULL,
      encrypted_password TEXT NOT NULL,
      account_id         TEXT NOT NULL,
      account_type       TEXT NOT NULL,
      nickname           TEXT NOT NULL,
      last_sync_at       INTEGER,
      status             TEXT NOT NULL DEFAULT 'pending',
      error_message      TEXT,
      created_at         INTEGER NOT NULL
    );
  `);

  // Non-destructive column additions for databases created before the schema
  // was updated (old settings table had fire_target instead of the new columns).
  const settingsCols = (sqlite.pragma("table_info(settings)") as { name: string }[]).map(r => r.name);
  if (!settingsCols.includes("fire_target_override")) {
    sqlite.exec("ALTER TABLE settings ADD COLUMN fire_target_override INTEGER;");
  }
  if (!settingsCols.includes("fire_multiplier")) {
    sqlite.exec("ALTER TABLE settings ADD COLUMN fire_multiplier INTEGER NOT NULL DEFAULT 25;");
  }
  if (!settingsCols.includes("burn_rate_window_months")) {
    sqlite.exec("ALTER TABLE settings ADD COLUMN burn_rate_window_months INTEGER NOT NULL DEFAULT 3;");
  }

  // Add fit_id column to existing transactions tables that predate OFX Direct Connect.
  const txnCols = (sqlite.pragma("table_info(transactions)") as { name: string }[]).map(r => r.name);
  if (!txnCols.includes("fit_id")) {
    sqlite.exec("ALTER TABLE transactions ADD COLUMN fit_id TEXT;");
  }
}