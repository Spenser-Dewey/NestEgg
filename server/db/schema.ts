import { sqliteTable, integer, text, unique } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id:           integer("id").primaryKey({ autoIncrement: true }),
  email:        text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt:    integer("created_at").notNull(),
});

// One row per user — stores global financial settings and FIRE parameters.
export const settings = sqliteTable("settings", {
  id:                    integer("id").primaryKey({ autoIncrement: true }),
  userId:                integer("user_id").notNull().unique().references(() => users.id),
  monthlyIncome:         integer("monthly_income").notNull().default(0),
  // Manually-entered net worth (FIRE-eligible investable assets, in cents).
  currentPortfolio:      integer("current_portfolio").notNull().default(0),
  // If set, overrides the computed FIRE target. Null = use dynamic computation.
  fireTargetOverride:    integer("fire_target_override"),
  // Number of annual expenses needed to FIRE (classic 25x / 4% rule).
  fireMultiplier:        integer("fire_multiplier").notNull().default(25),
  // How many months of transaction history to average for burn rate computation.
  burnRateWindowMonths:  integer("burn_rate_window_months").notNull().default(3),
  currency:              text("currency").notNull().default("USD"),
});

// Buckets are named envelopes for money — either recurring spending budgets or
// short-term savings goals. Goal buckets are excluded from FIRE calculations.
export const buckets = sqliteTable("buckets", {
  id:           integer("id").primaryKey({ autoIncrement: true }),
  userId:       integer("user_id").notNull().references(() => users.id),
  name:         text("name").notNull(),
  icon:         text("icon"),                  // Material Symbol name
  color:        text("color"),                 // Hex string, e.g. "#4b0082"
  description:  text("description"),
  // "spending" = monthly budget that resets; "savings" = accumulates toward a goal.
  type:         text("type").notNull(),
  // Spending buckets: monthly allocation in cents. Null for savings buckets.
  monthlyLimit: integer("monthly_limit"),
  // Savings buckets: target total in cents. Null for spending buckets.
  targetAmount: integer("target_amount"),
  // Savings buckets: optional goal deadline (unix timestamp).
  deadline:     integer("deadline"),
  // Day of month the spending period resets (1–28). Only meaningful for spending buckets.
  resetDay:     integer("reset_day").notNull().default(1),
  sortOrder:    integer("sort_order").notNull().default(0),
  // Soft-delete: completed or abandoned goals are archived, not deleted.
  isArchived:   integer("is_archived").notNull().default(0),
  createdAt:    integer("created_at").notNull(),
});

// One row per spending bucket per calendar period. Created idempotently.
// Only created for buckets with type='spending'; savings buckets have no periods.
export const bucketPeriods = sqliteTable("bucket_periods", {
  id:              integer("id").primaryKey({ autoIncrement: true }),
  bucketId:        integer("bucket_id").notNull().references(() => buckets.id),
  periodStart:     integer("period_start").notNull(), // Unix timestamp, midnight on reset_day
  periodEnd:       integer("period_end").notNull(),   // Unix timestamp, day before next reset
  // Snapshot of monthly_limit at period creation — preserves history if limit changes.
  allocatedAmount: integer("allocated_amount").notNull(),
  createdAt:       integer("created_at").notNull(),
}, (t) => [
  unique("bucket_periods_bucket_id_period_start_unique").on(t.bucketId, t.periodStart),
]);

// Every financial event (debit or credit) linked to a user.
// Transactions may be unassigned (bucket_id null) or assigned to any bucket type.
// bucket_period_id is only populated for spending-bucket transactions.
export const transactions = sqliteTable("transactions", {
  id:             integer("id").primaryKey({ autoIncrement: true }),
  userId:         integer("user_id").notNull().references(() => users.id),
  // Null = unassigned; set when categorized into a bucket.
  bucketId:       integer("bucket_id").references(() => buckets.id),
  // Null for savings-bucket transactions and unassigned transactions.
  // Set only when assigned to a spending bucket, links to the active period.
  bucketPeriodId: integer("bucket_period_id").references(() => bucketPeriods.id),
  merchant:       text("merchant").notNull(),
  // Signed cents: positive = credit/deposit, negative = debit/withdrawal.
  amount:         integer("amount").notNull(),
  date:           integer("date").notNull(),   // Unix timestamp of the transaction date
  source:         text("source").notNull(),    // "manual" | "import"
  importId:       integer("import_id").references(() => imports.id),
  // OFX Financial Institution Transaction ID — used to deduplicate Direct Connect syncs.
  fitId:          text("fit_id"),
  notes:          text("notes"),
  createdAt:      integer("created_at").notNull(),
});

// Saved OFX Direct Connect bank connections. Credentials stored AES-256-GCM encrypted.
export const bankConnections = sqliteTable("bank_connections", {
  id:                integer("id").primaryKey({ autoIncrement: true }),
  userId:            integer("user_id").notNull().references(() => users.id),
  institutionName:   text("institution_name").notNull(),
  ofxUrl:            text("ofx_url").notNull(),
  fiOrg:             text("fi_org").notNull(),
  fiId:              text("fi_id").notNull(),
  encryptedUsername: text("encrypted_username").notNull(),
  encryptedPassword: text("encrypted_password").notNull(),
  // Account number / ID as used in OFX requests.
  accountId:         text("account_id").notNull(),
  // "CHECKING" | "SAVINGS" | "CREDITLINE"
  accountType:       text("account_type").notNull(),
  nickname:          text("nickname").notNull(),
  lastSyncAt:        integer("last_sync_at"),             // Unix timestamp of most recent successful sync
  status:            text("status").notNull().default("pending"), // "pending" | "active" | "error"
  errorMessage:      text("error_message"),
  createdAt:         integer("created_at").notNull(),
});

// Tracks file-based import jobs (PDF, CSV, QFX).
export const imports = sqliteTable("imports", {
  id:               integer("id").primaryKey({ autoIncrement: true }),
  userId:           integer("user_id").notNull().references(() => users.id),
  filename:         text("filename").notNull(),
  format:           text("format").notNull(),           // "pdf" | "csv" | "qfx"
  status:           text("status").notNull(),           // "pending" | "processing" | "complete" | "error"
  transactionCount: integer("transaction_count"),
  unassignedCount:  integer("unassigned_count"),
  errorMessage:     text("error_message"),
  createdAt:        integer("created_at").notNull(),
});
