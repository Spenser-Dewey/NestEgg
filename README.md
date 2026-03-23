# Nest Egg

A personal budget tracker built around the **bucketing method**: income is allocated into named spending/savings buckets, and transactions are assigned to buckets to track balances. Local-first, single-user, no cloud dependency.

## Getting started

```bash
npm install

# Create .env with a 64-character hex SESSION_SECRET (32 bytes):
# SESSION_SECRET=<openssl rand -hex 32>
# PORT=3000  (optional, default 3000)

npm run dev       # tsx watch — live reload
npm run build     # tsc → dist/
npm start         # run compiled output
```

Open `http://localhost:3000` — you will be redirected to the login page to register your account on first run.

---

## Stack

| Layer | Choice | Notes |
|---|---|---|
| Runtime | Node.js + TypeScript | |
| Framework | Fastify | Schema-first, plugin-based |
| ORM | Drizzle | Type-safe, SQLite-friendly |
| Database | SQLite (better-sqlite3) | File-based, zero-config |
| Auth | `@fastify/secure-session` | Encrypted cookie sessions (libsodium); no server state |
| File parsing | pdf-parse, csv-parse, ofx-js | PDF statements, CSV exports, QFX/OFX bank feeds |
| Scheduler | node-cron | Daily bucket period resets |
| Validation | Fastify JSON Schema | Built-in request body validation |

---

## Architecture

### Bucket types

| Type | Behaviour |
|---|---|
| `spending` | Has a `monthly_limit` and a `reset_day`. A `bucket_periods` row is created for each calendar period. Spending is tracked against the period's `allocated_amount`. |
| `savings` | Has a `target_amount` and an optional `deadline`. No periods — balance is the cumulative sum of all assigned transactions. Excluded from FIRE calculations. |

### Bucket periods

`bucket_periods` is created idempotently on every server start and by a daily cron (`0 0 * * *`). The insert uses `ON CONFLICT DO NOTHING` on `(bucket_id, period_start)`, so calling it multiple times is safe.

Period bounds respect each bucket's `reset_day` (clamped to 1–28). A bucket resetting on day 28 in a short month resets on the last valid day of that month.

### Amounts

All monetary values are stored as **signed integer cents** throughout — no floats. Positive = credit/deposit, negative = debit/withdrawal. The frontend divides by 100 for display.

### Auth

Single-user: registration is disabled after the first account is created. Sessions are encrypted cookies (`@fastify/secure-session`). The auth guard returns a 401 JSON response for API/fetch calls and a redirect to `/login.html` for browser navigations (detected via the `Accept: text/html` header).

### FIRE calculations

Dynamic target = `avg_monthly_spend × 12 × fire_multiplier` (default 25×).
`avg_monthly_spend` is averaged over the last `burn_rate_window_months` complete calendar months.
`fire_target_override` in settings takes precedence over the dynamic computation when set.
Only `current_portfolio` (manually entered) contributes to FIRE progress — savings bucket balances are short-term goals and are excluded.

### Import pipeline

Upload accepts PDF, CSV, and QFX/OFX. Parsing is **best-effort**: lines/rows that can't be matched are skipped rather than failing the whole import. All parsed transactions land as unassigned (`bucket_id = null`). Use `PUT /import/:id/complete` to bulk-assign them to buckets.

---

## Data model

### `users`
| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| email | text UNIQUE NOT NULL | |
| password_hash | text NOT NULL | bcrypt, 12 rounds |
| created_at | integer | Unix timestamp |

### `settings`
| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| user_id | integer FK → users UNIQUE | One row per user, created at registration |
| monthly_income | integer | Cents |
| current_portfolio | integer | Cents; manually-entered FIRE-eligible net worth |
| fire_target_override | integer | Cents; null = use dynamic computation |
| fire_multiplier | integer | Default 25 (25× rule) |
| burn_rate_window_months | integer | Default 3 |
| currency | text | Default `USD` |

### `buckets`
| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| user_id | integer FK → users | |
| name | text NOT NULL | |
| icon | text | Material Symbol name |
| color | text | Hex string, e.g. `#4b0082` |
| description | text | |
| type | text | `spending` \| `savings` |
| monthly_limit | integer | Cents; spending buckets only |
| target_amount | integer | Cents; savings buckets only |
| deadline | integer | Unix timestamp; savings buckets optional |
| reset_day | integer | 1–28; spending buckets only; default 1 |
| sort_order | integer | UI ordering |
| is_archived | integer | 0/1 soft-delete |
| created_at | integer | |

### `bucket_periods`
One row per spending bucket per calendar period. Unique on `(bucket_id, period_start)`.

| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| bucket_id | integer FK → buckets | |
| period_start | integer | Unix timestamp; midnight on reset_day |
| period_end | integer | Unix timestamp; 1 second before next period_start |
| allocated_amount | integer | Snapshot of monthly_limit at period creation |
| created_at | integer | |

### `transactions`
| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| user_id | integer FK → users | |
| bucket_id | integer FK → buckets, nullable | null = unassigned |
| bucket_period_id | integer FK → bucket_periods, nullable | Set only for spending-bucket transactions |
| merchant | text NOT NULL | |
| amount | integer NOT NULL | Signed cents |
| date | integer NOT NULL | Unix timestamp |
| source | text | `manual` \| `import` |
| import_id | integer FK → imports, nullable | |
| notes | text | |
| created_at | integer | |

### `imports`
| Column | Type | Notes |
|---|---|---|
| id | integer PK | |
| user_id | integer FK → users | |
| filename | text | |
| format | text | `pdf` \| `csv` \| `qfx` |
| status | text | `pending` \| `processing` \| `complete` \| `error` |
| transaction_count | integer | |
| unassigned_count | integer | Transactions not yet assigned |
| error_message | text | Populated on parse failure |
| created_at | integer | |

---

## API

### Auth — `/auth`
| Method | Path | Description |
|---|---|---|
| GET | `/auth/status` | `{ registered: bool }` — login page uses this to show Register vs Sign In |
| POST | `/auth/register` | Create account; 409 if one already exists |
| POST | `/auth/login` | Validate credentials; set session cookie |
| POST | `/auth/logout` | Clear session cookie |

### Buckets — `/buckets`
| Method | Path | Description |
|---|---|---|
| GET | `/buckets` | All non-archived buckets with computed balance/progress fields |
| POST | `/buckets` | Create a bucket |
| GET | `/buckets/:id` | Full detail + last 10 transactions |
| PUT | `/buckets/:id` | Partial update; limit changes apply from the next period |
| DELETE | `/buckets/:id` | Soft-archive; `?unassign=true` also unlinks all transactions |
| GET | `/buckets/:id/transactions` | Paginated; spending defaults to current period, `?all=true` for all time |

### Transactions — `/transactions`
| Method | Path | Description |
|---|---|---|
| GET | `/transactions` | Paginated list; filters: `bucket_id`, `start_date`, `end_date`, `source` |
| POST | `/transactions` | Manual entry; `bucket_period_id` resolved from transaction date |
| PUT | `/transactions/:id` | Partial edit; re-resolves period when bucket or date changes |
| DELETE | `/transactions/:id` | Hard delete |

### Dashboard — `/dashboard`
| Method | Path | Description |
|---|---|---|
| GET | `/dashboard` | Total balance, monthly spend, savings rate, 8-week flow, top 4 buckets, 10 recent transactions, unassigned count |

### Analysis — `/analysis`
| Method | Path | Description |
|---|---|---|
| GET | `/analysis?month=YYYY-MM` | Monthly inflow/outflow, efficiency score, category breakdown, savings progress, FIRE metrics |

### Import — `/import`
| Method | Path | Description |
|---|---|---|
| POST | `/import/upload` | Multipart; detect format from extension; insert parsed rows as unassigned |
| GET | `/import/history` | All past imports, most recent first |
| GET | `/import/pending` | Unassigned import transactions, paginated |
| PUT | `/import/:id/complete` | Bulk assign `{ transactionId, bucketId }[]`; resolves `bucket_period_id` |

### Settings — `/settings`
| Method | Path | Description |
|---|---|---|
| GET | `/settings` | Fetch current settings row |
| PUT | `/settings` | Partial update; all fields optional |

---

## File structure

```
server/
├── index.ts                # Entry point: migrate, seed periods, start cron
├── app.ts                  # Fastify factory: plugins, auth guard, routes
├── types.ts                # Session type augmentation
├── db/
│   ├── schema.ts           # Drizzle table definitions
│   └── client.ts           # DB singleton + migrate()
├── routes/
│   ├── auth.ts
│   ├── buckets.ts
│   ├── transactions.ts
│   ├── dashboard.ts
│   ├── analysis.ts
│   ├── import.ts
│   └── settings.ts
├── services/
│   ├── periods.ts          # ensureCurrentPeriods, ensureAllUserPeriods, resolvePeriodId
│   └── import-parser.ts    # parsePdf, parseCsv, parseOfx
├── middleware/
│   └── requireAuth.ts      # Session preHandler (401 JSON vs HTML redirect)
├── utils/
│   └── helpers.ts          # userId(), nowTs(), monthBounds()
└── types/
    └── ofx-js.d.ts         # Local type declaration for ofx-js
js/
└── api.js                  # Frontend: apiFetch, formatCents, formatDate, showToast, esc
```
