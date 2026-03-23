# Nest Egg — Project Summary

A personal budget tracker built around the **bucketing method**: income is pre-allocated into named spending envelopes (buckets), each with its own limit and reset cycle. Spending is tracked against those buckets in real time.

---

## Tech Stack

| Layer | Choice |
|---|---|
| Markup | Plain HTML5 |
| Styling | Tailwind CSS v3 (CDN, with `forms` + `container-queries` plugins) |
| Icons | Material Symbols Outlined (Google Fonts) |
| Typography | Manrope (Google Fonts) |
| JS | None (static mockups) |

---

## Design System

- **Primary:** Deep Purple `#4b0082`
- **Secondary:** Dark Purple `#2e0052`
- **Background:** Warm off-yellow `#fcfae4`
- **Error / Over-budget accent:** Red `#ff3b30`
- **Analysis accent:** Vibrant yellow-green `#e0ff4f`
- **Font:** Manrope across all weight variants (headline, body, label roles)
- **Dark mode:** Supported via Tailwind `darkMode: "class"` (slate palette)
- **Border radius:** Heavily rounded — 2xl/3xl cards, full-pill buttons

---

## Screens

### 1. [Dashboard.html](Dashboard.html)
The home screen and primary entry point.

- **Hero summary:** Total balance, monthly spend, savings rate
- **Weekly Flow chart:** Abstract bar visualization of spending pulse
- **Upcoming outflow card:** Next planned bill with days-until countdown
- **Budget Buckets grid:** At-a-glance status for each bucket (amount left, progress bar, over-budget state in red)
  - Example buckets: Groceries (`$150 left of $600`), Entertainment (`-$12 over budget`), Dining Out, Transport
- **Recent Activity:** Timestamped transaction list with merchant, category, and bucket assignment
- **FAB:** `+` button for adding a transaction

---

### 2. [Buckets.html](Buckets.html)
Detailed drill-down view for a single bucket (Entertainment shown as example).

- **Bucket header:** Icon + name + description
- **Available balance card:** Remaining funds in the bucket this period
- **Time remaining card:** Days/hours until period resets, with elapsed % progress bar
- **Recent Activity:** Transactions charged to this bucket (Netflix, AMC, PlayStation Store)
- **Actions:** Adjust Budget Limit, View Spending Trends

---

### 3. [ImportSync.html](ImportSync.html)
Data intake screen for loading transactions into the ledger.

- **File upload area:** Drag-and-drop for PDF, CSV, and QFX bank statement formats
- **Pending review notice:** Alerts user when imported transactions need manual categorization (e.g., 12 uncategorized)
- **Direct Sync panel:** Connected bank accounts with last-sync timestamp (Chase Sapphire shown); option to add institutions
- **Recent imports list:** History of past imports with filename, transaction count, date processed, and success/error status

---

### 4. [AnalysisScreen.html](AnalysisScreen.html)
Deep financial analysis and long-term goal tracking.

- **Money Flow visualization:** SVG Sankey-style diagram mapping monthly inflow ($8,450) to spending categories
- **Category Breakdown:** Housing & Utilities (37.8%), Savings & Investments (24.8%), Food & Dining (10.2%) with MoM deltas
- **Financial Health sidebar:** Efficiency score (92%), monthly budget used (74%), optimization tips CTA
- **Active Savings Buckets:** Goal-based buckets with progress (Japan Trip 80%, New SUV 35%, Work Setup 100%)
- **FIRE Progress tracker:** Financial Independence target ($1.25M), current portfolio ($625K / 50%), estimated time to FIRE (8 years 4 months)

---

## Navigation

Four-tab bottom nav bar, persistent across all screens:

| Tab | Icon | Screen |
|---|---|---|
| Dashboard | `dashboard` | Dashboard.html |
| Analysis | `insights` | AnalysisScreen.html |
| Import | `publish` | ImportSync.html |
| Buckets | `inventory_2` | Buckets.html |

Active tab is highlighted with the primary purple pill background.

---

## Bucketing Method — How It Works in the App

1. **Define buckets** — each bucket has a name, category, spending limit, and reset frequency (e.g., monthly on the 1st)
2. **Import or log transactions** — via file upload, bank sync, or manual FAB entry
3. **Transactions are assigned to buckets** — either automatically or via pending review
4. **Track in real time** — Dashboard shows remaining balance per bucket; progress bar turns red when over-budget
5. **Analyse and adjust** — Analysis screen surfaces trends; bucket detail screen lets you tune the limit

---

## Files

| File | Role |
|---|---|
| [Dashboard.html](Dashboard.html) | Home / overview screen |
| [Buckets.html](Buckets.html) | Single bucket detail |
| [ImportSync.html](ImportSync.html) | Import & sync transactions |
| [AnalysisScreen.html](AnalysisScreen.html) | Spending analysis & FIRE tracking |
| [PROJECT_SUMMARY.md](PROJECT_SUMMARY.md) | This file |
