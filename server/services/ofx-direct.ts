/**
 * OFX Direct Connect service
 *
 * Implements the OFX Direct Connect protocol: builds an SGML request envelope,
 * POSTs it to the institution's OFX server over HTTPS, then parses the response
 * using ofx-js (already used by import-parser.ts for file uploads).
 *
 * No additional npm dependencies — uses Node.js built-in `https` and `crypto`.
 */

import https from "https";
import { parse as ofxParse } from "ofx-js";
import type { ParsedTransaction } from "./import-parser";

// ── Institution registry ───────────────────────────────────────────────────────

export interface OFXInstitution {
  key:      string;
  name:     string;
  url:      string;
  fiOrg:    string;
  fiId:     string;
  /** Default account type for this institution. User can override. */
  acctType: "CHECKING" | "SAVINGS" | "CREDITLINE";
}

/** Built-in institutions with known OFX Direct Connect endpoints. */
export const INSTITUTIONS: OFXInstitution[] = [
  {
    key:      "discover_bank",
    name:     "Discover Bank",
    url:      "https://ofx.discover.com/",
    fiOrg:    "Discover",
    fiId:     "7101",
    acctType: "CHECKING",
  },
  {
    key:      "discover_card",
    name:     "Discover Card",
    url:      "https://ofx.discovercard.com/cgi-bin/OFX.ofx",
    fiOrg:    "Discover",
    fiId:     "7101",
    acctType: "CREDITLINE",
  },
  // ESL FCU and other credit unions typically need the "custom" path —
  // add their OFX URL from your bank's online banking settings page.
];

// ── SGML escaping ─────────────────────────────────────────────────────────────

/**
 * Escapes the five XML/SGML special characters so user-supplied values
 * (credentials, account IDs, institution names) cannot break the envelope.
 */
function sgml(s: string): string {
  return s
    .replace(/&/g,  "&amp;")
    .replace(/</g,  "&lt;")
    .replace(/>/g,  "&gt;")
    .replace(/"/g,  "&quot;")
    .replace(/'/g,  "&apos;");
}

// ── OFX request builder ────────────────────────────────────────────────────────

interface OFXRequestOptions {
  username:  string;
  password:  string;
  fiOrg:     string;
  fiId:      string;
  accountId: string;
  acctType:  string;
  dtStart:   string; // YYYYMMDD
}

/**
 * Builds an OFX 1.6 SGML request envelope.
 * Uses APPID=QWIN/2700 (Quicken) which is accepted by virtually all institutions.
 */
function buildOfxRequest(opts: OFXRequestOptions): string {
  const dtClient = new Date()
    .toISOString()
    .replace(/[-:T]/g, "")
    .slice(0, 14); // YYYYMMDDHHmmss
  const trnUid = Date.now().toString();

  const isCreditCard = opts.acctType === "CREDITLINE";

  const acctBlock = isCreditCard
    ? `<CCACCTFROM><ACCTID>${sgml(opts.accountId)}</ACCTID></CCACCTFROM>`
    : `<BANKACCTFROM><ACCTID>${sgml(opts.accountId)}</ACCTID><ACCTTYPE>${sgml(opts.acctType)}</ACCTTYPE></BANKACCTFROM>`;

  const inctran = `<INCTRAN><DTSTART>${opts.dtStart}</DTSTART><INCLUDE>Y</INCLUDE></INCTRAN>`;

  const stmtBlock = isCreditCard
    ? `<CREDITCARDMSGSRQV1><CCSTMTTRNRQ><TRNUID>${trnUid}</TRNUID><CLTCOOKIE>1</CLTCOOKIE>` +
      `<CCSTMTRQ>${acctBlock}${inctran}</CCSTMTRQ></CCSTMTTRNRQ></CREDITCARDMSGSRQV1>`
    : `<BANKMSGSRQV1><STMTTRNRQ><TRNUID>${trnUid}</TRNUID><CLTCOOKIE>1</CLTCOOKIE>` +
      `<STMTRQ>${acctBlock}${inctran}</STMTRQ></STMTTRNRQ></BANKMSGSRQV1>`;

  const signon =
    `<SIGNONMSGSRQV1><SONRQ>` +
    `<DTCLIENT>${dtClient}</DTCLIENT>` +
    `<USERID>${sgml(opts.username)}</USERID>` +
    `<USERPASS>${sgml(opts.password)}</USERPASS>` +
    `<LANGUAGE>ENG</LANGUAGE>` +
    `<FI><ORG>${sgml(opts.fiOrg)}</ORG><FID>${sgml(opts.fiId)}</FID></FI>` +
    `<APPID>QWIN</APPID><APPVER>2700</APPVER>` +
    `</SONRQ></SIGNONMSGSRQV1>`;

  const header = [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:160",
    "SECURITY:NONE",
    "ENCODING:USASCII",
    "CHARSET:1252",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
  ].join("\r\n");

  return header + `<OFX>${signon}${stmtBlock}</OFX>`;
}

// ── HTTPS transport ────────────────────────────────────────────────────────────

function postOfx(url: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const urlObj   = new URL(url);
    const postData = Buffer.from(body, "ascii");

    const req = https.request(
      {
        hostname: urlObj.hostname,
        port:     urlObj.port || 443,
        path:     urlObj.pathname + urlObj.search,
        method:   "POST",
        headers:  {
          "Content-Type":   "application/x-ofx",
          "Content-Length": postData.length,
          "Accept":         "application/x-ofx",
          "User-Agent":     "QWIN/2700",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end",  () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(postData);
    req.end();
  });
}

// ── Response parser ────────────────────────────────────────────────────────────

export interface SyncedTransaction extends ParsedTransaction {
  /** OFX FITID — used for deduplication on subsequent syncs. Null if absent. */
  fitId: string | null;
}

async function parseOfxResponse(ofxText: string): Promise<SyncedTransaction[]> {
  let parsed: Record<string, unknown>;
  try {
    parsed = await ofxParse(ofxText);
  } catch {
    return [];
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ofx = (parsed as any)?.OFX;

  // Check signon status — some banks return a valid HTTP 200 but an OFX error code
  const signonStatus =
    ofx?.SIGNONMSGSRSV1?.SONRS?.STATUS?.CODE ??
    ofx?.SIGNONMSGSRSV1?.SONRS?.STATUS?.code;
  if (signonStatus && signonStatus !== "0") {
    const severity = ofx?.SIGNONMSGSRSV1?.SONRS?.STATUS?.SEVERITY ?? "ERROR";
    const message  = ofx?.SIGNONMSGSRSV1?.SONRS?.STATUS?.MESSAGE ?? "Sign-on failed";
    throw new Error(`OFX sign-on ${severity}: ${message} (code ${signonStatus})`);
  }

  const stmtrs =
    ofx?.BANKMSGSRSV1?.STMTTRNRS?.STMTRS ??
    ofx?.CREDITCARDMSGSRSV1?.CCSTMTTRNRS?.CCSTMTRS;

  if (!stmtrs) return [];

  const tranList = (stmtrs as Record<string, unknown>).BANKTRANLIST;
  if (!tranList) return [];

  const rawTxns = (tranList as Record<string, unknown>).STMTTRN;
  const txnArray = Array.isArray(rawTxns) ? rawTxns : [rawTxns];

  const results: SyncedTransaction[] = [];

  for (const t of txnArray) {
    if (!t || typeof t !== "object") continue;
    const txn = t as Record<string, string>;

    const ts = parseOfxDate(txn.DTPOSTED ?? "");
    if (!ts) continue;

    const merchant = (txn.NAME ?? txn.MEMO ?? "").trim();
    if (!merchant) continue;

    const amount = parseCents(txn.TRNAMT ?? "");
    if (amount === null) continue;

    results.push({
      merchant,
      amount,
      date:  ts,
      fitId: txn.FITID?.trim() ?? null,
    });
  }

  return results;
}

// ── Public API ─────────────────────────────────────────────────────────────────

export interface FetchOFXOptions {
  url:       string;
  fiOrg:     string;
  fiId:      string;
  username:  string;
  password:  string;
  accountId: string;
  acctType:  string;
  /** Start date as YYYYMMDD string. */
  dtStart:   string;
}

/**
 * Fetches and parses transactions from an OFX Direct Connect institution.
 * Throws on network error or OFX sign-on failure.
 */
export async function fetchOFXTransactions(
  opts: FetchOFXOptions,
): Promise<SyncedTransaction[]> {
  const body         = buildOfxRequest(opts);
  const responseText = await postOfx(opts.url, body);
  return parseOfxResponse(responseText);
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function parseOfxDate(raw: string): number | null {
  if (!raw || raw.length < 8) return null;
  const year  = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6)) - 1;
  const day   = Number(raw.slice(6, 8));
  const ts    = Date.UTC(year, month, day);
  return isNaN(ts) ? null : ts / 1000;
}

function parseCents(raw: string): number | null {
  if (!raw) return null;
  const cleaned  = raw.replace(/[$,\s]/g, "");
  const negative = cleaned.startsWith("-") || (cleaned.startsWith("(") && cleaned.endsWith(")"));
  const numeric  = cleaned.replace(/[()+-]/g, "");
  if (!numeric) return null;
  const dollars = parseFloat(numeric);
  if (isNaN(dollars)) return null;
  return negative ? -Math.abs(Math.round(dollars * 100)) : Math.round(dollars * 100);
}
