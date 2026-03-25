/**
 * Import parser service
 *
 * Parses bank statements from PDF, CSV, and QFX/OFX formats into a normalised
 * list of raw transaction rows. Parsing is best-effort: rows that cannot be
 * parsed are skipped rather than failing the whole import.
 *
 * All amounts are returned as signed integer cents:
 *   negative = debit/withdrawal, positive = credit/deposit.
 */

import pdfParse = require("pdf-parse");
import { parse as csvParse } from "csv-parse/sync";
import { parse as ofxParse } from "ofx-js";

export interface ParsedTransaction {
  merchant: string;
  amount:   number; // signed cents
  date:     number; // Unix timestamp (seconds)
}

// ── PDF ───────────────────────────────────────────────────────────────────────

/**
 * Extracts transactions from a PDF bank statement.
 *
 * Routes to a format-specific sub-parser when the statement is recognised
 * (currently: Discover), otherwise falls back to the generic line scanner.
 */
export async function parsePdf(buffer: Buffer): Promise<ParsedTransaction[]> {
  const data = await pdfParse(buffer);
  const lines = data.text.split("\n");
  if (/DISCOVER\s*(IT\s*)?CARD/i.test(data.text)) {
    return parseDiscoverLines(lines, inferStatementYear(lines));
  }
  return parseTextLines(lines);
}

// ── Discover PDF parser ───────────────────────────────────────────────────────

/**
 * Parses Discover credit-card statement PDFs.
 *
 * Discover's PDF format differs from generic statements in three ways:
 *   1. Dates are MM/DD with no year  (e.g. "01/28")
 *   2. The date is immediately concatenated with the merchant, no space
 *   3. The amount is separated by "$" rather than whitespace
 *      (e.g. "01/28PAYPAL *NINTENDOAME 888-221-1161 CAMerchandise$4.24")
 *
 * Additionally, ~20 % of transactions span two or three lines (long merchant
 * names / phone numbers wrap), with the amount appearing on a later line:
 *   01/23ABC*20308-CRUNCH FITNESS
 *   617-731-4177 MA
 *   Travel/Entertainment$21.99
 *
 * The algorithm uses a simple state machine: when a line starting with MM/DD
 * contains no inline amount, we remember the date + merchant and keep scanning
 * until a continuation line supplies the amount.
 */
function parseDiscoverLines(lines: string[], year: number): ParsedTransaction[] {
  // Matches "MM/DD" at line start, but NOT "MM/DD/YYYY" (negative lookahead on "/")
  const DATE_RE   = /^(\d{2}\/\d{2})(?!\/)(.*)/;
  const AMOUNT_RE = /([-+]?\$[\d,]+\.\d{2})\s*$/;

  const results: ParsedTransaction[] = [];
  let pendingDate: number | null = null;
  let pendingMerchant = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const dateMatch = line.match(DATE_RE);

    if (dateMatch) {
      const [, mmdd, rest] = dateMatch;
      const date = parseMonthDay(mmdd, year);
      if (!date) continue;

      const amountMatch = rest.match(AMOUNT_RE);
      if (amountMatch) {
        // Complete single-line transaction
        const rawAmt = parseCents(amountMatch[1]);
        if (rawAmt === null) continue;
        const merchant = cleanDiscoverMerchant(rest.slice(0, rest.lastIndexOf(amountMatch[1])));
        if (!merchant) continue;
        results.push({ merchant, amount: -rawAmt, date });
        pendingDate = null;
      } else {
        // Amount is on a later continuation line
        pendingDate     = date;
        pendingMerchant = rest.trim();
      }
    } else if (pendingDate !== null) {
      const amountMatch = line.match(AMOUNT_RE);
      if (amountMatch) {
        const rawAmt = parseCents(amountMatch[1]);
        if (rawAmt !== null && pendingMerchant) {
          results.push({
            merchant: cleanDiscoverMerchant(pendingMerchant),
            amount: -rawAmt,
            date: pendingDate,
          });
        }
        pendingDate     = null;
        pendingMerchant = "";
      }
      // Continuation line with no amount yet — keep waiting
    }
  }

  return results;
}

// Discover merchant category strings that appear concatenated at end of merchant.
const DISCOVER_CATEGORIES = [
  "Medical Services", "Home Improvement", "Travel/Entertainment",
  "Supermarkets", "Merchandise", "Restaurants", "Gasoline",
  "Services", "Groceries", "Entertainment",
];

function cleanDiscoverMerchant(raw: string): string {
  let s = raw;
  for (const cat of DISCOVER_CATEGORIES) {
    if (s.endsWith(cat)) {
      s = s.slice(0, -cat.length);
      break;
    }
  }
  return s.replace(/\s{2,}/g, " ").trim();
}

/** Parses an MM/DD string into a Unix timestamp using the given year. */
function parseMonthDay(mmdd: string, year: number): number | null {
  const [mm, dd] = mmdd.split("/").map(Number);
  if (!mm || !dd) return null;
  return utcMidnight(year, mm - 1, dd);
}

/** Reads the statement year from the "OPEN TO CLOSE DATE: MM/DD/YYYY" header. */
function inferStatementYear(lines: string[]): number {
  for (const line of lines) {
    const m = line.match(/(\d{1,2})\/\d{1,2}\/(\d{4})/);
    if (m) return Number(m[2]);
  }
  return new Date().getFullYear();
}

// Regex: optional date, then anything, then a signed dollar amount at end of line.
// Accepts "MM/DD/YYYY", "MM/DD/YY", "YYYY-MM-DD" dates.
const LINE_RE =
  /^\s*(?:(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})\s+)?(.+?)\s+([-+]?\$?\d{1,3}(?:,\d{3})*(?:\.\d{2})?)\s*$/;

function parseTextLines(lines: string[]): ParsedTransaction[] {
  const results: ParsedTransaction[] = [];
  // Keep track of the last seen date so single-date-per-line formats work.
  let lastDate: number = Math.floor(Date.now() / 1000);

  for (const line of lines) {
    const m = line.match(LINE_RE);
    if (!m) continue;

    const [, rawDate, rawMerchant, rawAmount] = m;

    if (rawDate) {
      const ts = parseDate(rawDate);
      if (ts) lastDate = ts;
    }

    const amount = parseCents(rawAmount);
    if (amount === null) continue;

    const merchant = rawMerchant.replace(/\s{2,}/g, " ").trim();
    if (!merchant) continue;

    results.push({ merchant, amount, date: lastDate });
  }

  return results;
}

// ── CSV ───────────────────────────────────────────────────────────────────────

/**
 * Parses a CSV file with auto-detected column mapping.
 *
 * Column detection (case-insensitive header matching):
 *   date    — "date", "transaction date", "posted date", "trans date"
 *   merchant — "description", "merchant", "payee", "memo", "name"
 *   amount  — "amount", "debit", "credit", "transaction amount"
 *
 * If separate debit/credit columns are found, debits are negated.
 */
export function parseCsv(buffer: Buffer): ParsedTransaction[] {
  let records: Record<string, string>[];
  try {
    records = csvParse(buffer, {
      columns:          true,
      skip_empty_lines: true,
      trim:             true,
    }) as Record<string, string>[];
  } catch {
    return [];
  }

  if (!records.length) return [];

  const headers = Object.keys(records[0]).map(h => h.toLowerCase());

  const dateCol     = findCol(headers, ["date", "transaction date", "posted date", "trans date", "post date"]);
  const merchantCol = findCol(headers, ["description", "merchant", "payee", "memo", "name", "transaction description"]);
  const amountCol   = findCol(headers, ["amount", "transaction amount"]);
  const debitCol    = findCol(headers, ["debit", "debit amount", "withdrawals"]);
  const creditCol   = findCol(headers, ["credit", "credit amount", "deposits"]);

  if (!dateCol || !merchantCol) return []; // can't map without date + merchant

  const results: ParsedTransaction[] = [];
  const origHeaders = Object.keys(records[0]);

  // Resolve original-case column keys once, before the loop.
  const dateKey     = origHeaders[headers.indexOf(dateCol)];
  const merchantKey = origHeaders[headers.indexOf(merchantCol)];
  const amountKey   = amountCol  ? origHeaders[headers.indexOf(amountCol)]  : null;
  const debitKey    = debitCol   ? origHeaders[headers.indexOf(debitCol)]   : null;
  const creditKey   = creditCol  ? origHeaders[headers.indexOf(creditCol)]  : null;

  for (const row of records) {
    const rawDate     = row[dateKey]     ?? "";
    const rawMerchant = row[merchantKey] ?? "";

    const ts = parseDate(rawDate);
    if (!ts || !rawMerchant.trim()) continue;

    let amount: number | null = null;
    if (amountKey) {
      amount = parseCents(row[amountKey] ?? "");
    } else if (debitKey || creditKey) {
      let cents = 0;
      if (debitKey) {
        const d = parseCents(row[debitKey] ?? "");
        if (d !== null) cents -= Math.abs(d); // debits are negative
      }
      if (creditKey) {
        const c = parseCents(row[creditKey] ?? "");
        if (c !== null) cents += Math.abs(c); // credits are positive
      }
      if (cents !== 0) amount = cents;
    }

    if (amount === null) continue;

    results.push({ merchant: rawMerchant.trim(), amount, date: ts });
  }

  return results;
}

// ── QFX / OFX ─────────────────────────────────────────────────────────────────

/**
 * Parses a QFX or OFX file using ofx-js.
 *
 * Maps STMTTRN elements:
 *   DTPOSTED → date  (YYYYMMDD or YYYYMMDDHHMMSS)
 *   NAME or MEMO → merchant
 *   TRNAMT → amount (dollars, converted to cents)
 */
export async function parseOfx(buffer: Buffer): Promise<ParsedTransaction[]> {
  let parsed: Record<string, unknown>;
  try {
    parsed = await ofxParse(buffer.toString("utf-8"));
  } catch {
    return [];
  }

  // Navigate to transaction list regardless of account type
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ofx = (parsed as any)?.OFX;
  const stmtrs =
    ofx?.BANKMSGSRSV1?.STMTTRNRS?.STMTRS ??
    ofx?.CREDITCARDMSGSRSV1?.CCSTMTTRNRS?.CCSTMTRS;

  if (!stmtrs) return [];

  const tranList = (stmtrs as Record<string, unknown>).BANKTRANLIST;
  if (!tranList) return [];

  const rawTxns = (tranList as Record<string, unknown>).STMTTRN;
  const txnArray = Array.isArray(rawTxns) ? rawTxns : [rawTxns];

  const results: ParsedTransaction[] = [];

  for (const t of txnArray) {
    if (!t || typeof t !== "object") continue;
    const txn = t as Record<string, string>;

    const rawDate = txn.DTPOSTED ?? "";
    const ts = parseOfxDate(rawDate);
    if (!ts) continue;

    const merchant = (txn.NAME ?? txn.MEMO ?? "").trim();
    if (!merchant) continue;

    const rawAmt = txn.TRNAMT ?? "";
    const amount = parseCents(rawAmt);
    if (amount === null) continue;

    results.push({ merchant, amount, date: ts });
  }

  return results;
}

// ── Shared helpers ────────────────────────────────────────────────────────────

/** Finds the first matching column key from a list of candidates (case-insensitive). */
function findCol(headers: string[], candidates: string[]): string | null {
  for (const c of candidates) {
    const found = headers.find(h => h === c || h.includes(c));
    if (found) return found;
  }
  return null;
}

/**
 * Parses a dollar amount string to signed integer cents.
 * Accepts: "-12.50", "+$1,234.56", "1234", "(42.00)" (parentheses = negative).
 * Returns null if unparseable.
 */
function parseCents(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[$,\s]/g, "");
  const negative = cleaned.startsWith("-") || (cleaned.startsWith("(") && cleaned.endsWith(")"));
  const numeric = cleaned.replace(/[()+-]/g, "");
  if (!numeric) return null;
  const dollars = parseFloat(numeric);
  if (isNaN(dollars)) return null;
  const cents = Math.round(dollars * 100);
  return negative ? -Math.abs(cents) : cents;
}

/**
 * Parses common date formats to a Unix timestamp (seconds, UTC midnight).
 * Accepts: "MM/DD/YYYY", "MM/DD/YY", "YYYY-MM-DD", "MM-DD-YYYY".
 */
function parseDate(raw: string): number | null {
  if (!raw) return null;
  raw = raw.trim();

  // YYYY-MM-DD
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    return utcMidnight(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
  }

  // MM/DD/YYYY or MM/DD/YY
  const usMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (usMatch) {
    let year = Number(usMatch[3]);
    if (year < 100) year += year >= 50 ? 1900 : 2000;
    return utcMidnight(year, Number(usMatch[1]) - 1, Number(usMatch[2]));
  }

  // MM-DD-YYYY
  const dashMatch = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (dashMatch) {
    return utcMidnight(Number(dashMatch[3]), Number(dashMatch[1]) - 1, Number(dashMatch[2]));
  }

  return null;
}

/** Parses OFX date strings: "YYYYMMDD" or "YYYYMMDDHHMMSS[.000][-TZ]". */
function parseOfxDate(raw: string): number | null {
  if (!raw || raw.length < 8) return null;
  const year  = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6)) - 1;
  const day   = Number(raw.slice(6, 8));
  if (isNaN(year) || isNaN(month) || isNaN(day)) return null;
  return utcMidnight(year, month, day);
}

function utcMidnight(year: number, month: number, day: number): number | null {
  const ts = Date.UTC(year, month, day);
  if (isNaN(ts)) return null;
  return ts / 1000;
}
